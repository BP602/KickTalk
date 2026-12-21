# Windows half of .github/workflows/packaged-smoke.yml, run from the repository root after the build.
# Records the artifacts and their Authenticode state, installs the NSIS setup silently (/S), smoke tests the installed
# exe, runs the silent uninstaller, then smoke tests the portable exe. Every outcome is written as a checklist item
# (scripts/packaged-smoke.mjs item); this script never fails the job itself, the report step does.
$ErrorActionPreference = 'Continue'
$root = $env:SMOKE_ROOT
if (-not $root) { $root = 'smoke-out' }

function Add-Item {
  param([string]$Label, [string]$Id, [string]$Title, [string]$Status, [string]$Detail = '-', [switch]$Soft)
  $argv = @('scripts/packaged-smoke.mjs', 'item', '--root', $root, '--label', $Label, '--id', $Id, '--title', $Title, '--status', $Status, '--detail', $Detail)
  if ($Soft) { $argv += '--soft' }
  & node @argv
}

function Get-Signature {
  param([string]$Path)
  $sig = Get-AuthenticodeSignature -FilePath $Path
  $signer = if ($sig.SignerCertificate) { $sig.SignerCertificate.Subject } else { 'none' }
  "$($sig.Status) ($($sig.StatusMessage)); signer: $signer"
}

function Invoke-Smoke {
  param([string]$Label, [string]$Exe, [string]$Launcher)
  $argv = @('scripts/packaged-smoke.mjs', 'run', '--root', $root, '--label', $Label, '--exe', $Exe, '--launcher', $Launcher, '--chat-timeout', $env:CHAT_TIMEOUT)
  & node @argv
  if ($LASTEXITCODE -ne 0) { Add-Item $Label 'smoke-exit' 'Smoke script exited cleanly' 'fail' "exit code $LASTEXITCODE" }
}

function Stop-Stray {
  # Anything still running from a smoke or from the installer's own post-install launch.
  Get-Process -Name 'kicktalk' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
}

try {
  $setup = Get-ChildItem -Path dist -Filter '*-setup.exe' | Select-Object -First 1
  $portable = Get-ChildItem -Path dist -Filter '*.exe' | Where-Object { $_.Name -notlike '*-setup.exe' -and $_.Name -notlike 'Uninstall*' } | Select-Object -First 1

  $listing = foreach ($file in @($setup, $portable)) {
    if ($file) { '{0} ({1} bytes, sha256 {2})' -f $file.Name, $file.Length, (Get-FileHash -Algorithm SHA256 -Path $file.FullName).Hash.Substring(0, 16) }
  }
  Add-Item 'windows-build' 'artifacts' 'Artifacts produced' $(if ($setup -and $portable) { 'pass' } else { 'fail' }) (($listing -join '; ') + $(if (-not $setup) { ' | NSIS setup missing' } else { '' }) + $(if (-not $portable) { ' | portable exe missing' } else { '' }))

  $signing = @()
  if ($setup) { $signing += "setup: $(Get-Signature $setup.FullName)" }
  if ($portable) { $signing += "portable: $(Get-Signature $portable.FullName)" }
  Add-Item 'windows-build' 'signing' 'Authenticode signing state of the build output (recorded, not enforced; unsigned is expected)' 'info' ($signing -join '; ')

  # ---- NSIS: silent install, launch the installed exe, silent uninstall -------------------------------------------
  if ($setup) {
    $install = Start-Process -FilePath $setup.FullName -ArgumentList '/S' -PassThru
    $finished = $install.WaitForExit(300000)
    if (-not $finished) { Stop-Process -Id $install.Id -Force -ErrorAction SilentlyContinue }
    $exitCode = if ($finished) { $install.ExitCode } else { 'timeout after 300 s' }

    $installDir = Join-Path $env:LOCALAPPDATA 'Programs\kicktalk'
    $exe = Join-Path $installDir 'kicktalk.exe'
    $entry = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like 'kicktalk*' } | Select-Object -First 1
    if (-not (Test-Path $exe)) {
      $found = Get-ChildItem -Path (Join-Path $env:LOCALAPPDATA 'Programs') -Recurse -Filter 'kicktalk.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($found) { $exe = $found.FullName; $installDir = $found.DirectoryName }
    }
    $desktopLink = Test-Path (Join-Path ([Environment]::GetFolderPath('Desktop')) 'kicktalk.lnk')
    $startLink = Test-Path (Join-Path ([Environment]::GetFolderPath('Programs')) 'kicktalk.lnk')
    $installed = ($exitCode -eq 0) -and (Test-Path $exe)
    Add-Item 'windows-nsis' 'install' 'NSIS silent install (/S) puts kicktalk.exe in the per-user install directory' $(if ($installed) { 'pass' } else { 'fail' }) `
      "exit code: $exitCode; exe: $exe (exists: $(Test-Path $exe)); uninstall registry entry: $([bool]$entry); desktop shortcut: $desktopLink; Start Menu shortcut: $startLink"

    if ($installed) {
      Add-Item 'windows-nsis' 'signing' 'Authenticode signing state of the installed exe (recorded, not enforced)' 'info' (Get-Signature $exe)
      $auto = @(Get-Process -Name 'kicktalk' -ErrorAction SilentlyContinue).Count
      Add-Item 'windows-nsis' 'post-install-launch' 'Processes running right after the silent install (the installer may launch the app)' 'info' "kicktalk processes: $auto"
      Stop-Stray
      Invoke-Smoke 'windows-nsis' $exe 'electron'
      Stop-Stray

      $uninstaller = Join-Path $installDir 'Uninstall kicktalk.exe'
      if (Test-Path $uninstaller) {
        # _?= keeps the uninstaller from copying itself to %TEMP% and returning early.
        $remove = Start-Process -FilePath $uninstaller -ArgumentList '/S', "_?=$installDir" -PassThru
        $done = $remove.WaitForExit(120000)
        if (-not $done) { Stop-Process -Id $remove.Id -Force -ErrorAction SilentlyContinue }
        $gone = -not (Test-Path $exe)
        Add-Item 'windows-nsis' 'uninstall' 'Silent uninstall removes the installed exe' $(if ($done -and $remove.ExitCode -eq 0 -and $gone) { 'pass' } else { 'fail' }) `
          "exit code: $(if ($done) { $remove.ExitCode } else { 'timeout' }); exe removed: $gone"
      } else {
        Add-Item 'windows-nsis' 'uninstall' 'Silent uninstall removes the installed exe' 'fail' "uninstaller not found at $uninstaller"
      }
    }
  } else {
    Add-Item 'windows-nsis' 'install' 'NSIS silent install (/S) puts kicktalk.exe in the per-user install directory' 'fail' 'no NSIS setup exe in dist/'
  }

  # ---- Portable: launched directly --------------------------------------------------------------------------------
  if ($portable) {
    # The portable launcher unpacks to %TEMP% and starts the real app as a child, so its stdio may not reach Playwright:
    # attach over CDP instead of _electron.launch.
    Invoke-Smoke 'windows-portable' $portable.FullName 'cdp'
    Stop-Stray
  } else {
    Add-Item 'windows-portable' 'launch' 'Portable exe launches' 'fail' 'no portable exe in dist/'
  }
} catch {
  Add-Item 'windows-build' 'script' 'Windows smoke script ran to completion' 'fail' "$($_.Exception.Message)"
} finally {
  Stop-Stray
}
exit 0
