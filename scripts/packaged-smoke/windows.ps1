# Windows half of .github/workflows/packaged-smoke.yml, run from the repository root after the build.
# Records the artifacts and their Authenticode state, installs the NSIS setup silently (/S), smoke tests the installed
# exe, runs the silent uninstaller (also after a failed or partial install), then smoke tests the portable exe. Every
# outcome is written as a checklist item (scripts/packaged-smoke.mjs item); this script never fails the job itself, the
# report step does. CHAT_TIMEOUT and the channel list reach the driver through the environment.
$ErrorActionPreference = 'Continue'
$root = $env:SMOKE_ROOT
if (-not $root) { $root = 'smoke-out' }
$uninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall'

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
  $argv = @('scripts/packaged-smoke.mjs', 'run', '--root', $root, '--label', $Label, '--exe', $Exe, '--launcher', $Launcher)
  & node @argv
  if ($LASTEXITCODE -ne 0) { Add-Item $Label 'smoke-exit' 'Smoke script exited cleanly' 'fail' "exit code $LASTEXITCODE" }
}

function Stop-Stray {
  # Anything still running from a smoke or from the installer's own post-install launch.
  Get-Process -Name 'kicktalk' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
}

function Get-UninstallEntries {
  @(Get-ChildItem $uninstallKey -ErrorAction SilentlyContinue | Where-Object { (Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue).DisplayName -like 'kicktalk*' })
}

# What an install leaves behind: the exe, the uninstall registry entry and the two shortcuts.
function Get-InstallState {
  param([string]$InstallDir)
  [pscustomobject]@{
    Exe       = Test-Path (Join-Path $InstallDir 'kicktalk.exe')
    Entry     = @(Get-UninstallEntries).Count -gt 0
    Desktop   = Test-Path (Join-Path ([Environment]::GetFolderPath('Desktop')) 'kicktalk.lnk')
    StartMenu = Test-Path (Join-Path ([Environment]::GetFolderPath('Programs')) 'kicktalk.lnk')
  }
}

# Runs from a finally block around the install attempt, so it also covers a setup that exited nonzero or left files
# behind. The silent uninstaller is used when it exists; anything this attempt created that is still there afterwards is
# reported and then removed by hand so the runner is left clean.
function Remove-NsisInstall {
  param([string]$InstallDir, $Before)
  $title = 'Silent uninstall removes the installed exe, uninstall entry and shortcuts created by the install'
  Stop-Stray
  $uninstaller = Join-Path $InstallDir 'Uninstall kicktalk.exe'
  $hadUninstaller = Test-Path $uninstaller
  $now = Get-InstallState $InstallDir
  $touched = $hadUninstaller -or $now.Exe -or ($now.Entry -and -not $Before.Entry) -or ($now.Desktop -and -not $Before.Desktop) -or ($now.StartMenu -and -not $Before.StartMenu) -or (Test-Path $InstallDir)
  if (-not $touched) {
    Add-Item 'windows-nsis' 'uninstall' $title 'untested' 'the install attempt left nothing to uninstall'
    return
  }

  $ran = 'uninstaller not found'
  $exitOk = $false
  if ($hadUninstaller) {
    # _?= keeps the uninstaller from copying itself to %TEMP% and returning early.
    $remove = Start-Process -FilePath $uninstaller -ArgumentList '/S', "_?=$InstallDir" -PassThru
    if ($remove.WaitForExit(120000)) {
      $ran = "uninstaller exit code $($remove.ExitCode)"
      $exitOk = ($remove.ExitCode -eq 0)
    } else {
      Stop-Process -Id $remove.Id -Force -ErrorAction SilentlyContinue
      $ran = 'uninstaller timed out after 120 s'
    }
  }

  $after = Get-InstallState $InstallDir
  $left = @()
  if ($after.Exe) { $left += 'kicktalk.exe' }
  if ($after.Entry -and -not $Before.Entry) { $left += 'uninstall registry entry' }
  if ($after.Desktop -and -not $Before.Desktop) { $left += 'desktop shortcut' }
  if ($after.StartMenu -and -not $Before.StartMenu) { $left += 'Start Menu shortcut' }

  # Clean up by hand: the NSIS uninstaller started with _?= leaves its own exe and the directory behind.
  if (Test-Path $InstallDir) { Remove-Item -Path $InstallDir -Recurse -Force -ErrorAction SilentlyContinue }
  if (-not $Before.Desktop) { Remove-Item -Path (Join-Path ([Environment]::GetFolderPath('Desktop')) 'kicktalk.lnk') -Force -ErrorAction SilentlyContinue }
  if (-not $Before.StartMenu) { Remove-Item -Path (Join-Path ([Environment]::GetFolderPath('Programs')) 'kicktalk.lnk') -Force -ErrorAction SilentlyContinue }
  if (-not $Before.Entry) { Get-UninstallEntries | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue }

  $detail = "$ran; left behind by the uninstaller: $(if ($left.Count) { $left -join ', ' } else { 'nothing' }); install directory removed: $(-not (Test-Path $InstallDir))"
  Add-Item 'windows-nsis' 'uninstall' $title $(if ($hadUninstaller -and $exitOk -and $left.Count -eq 0) { 'pass' } else { 'fail' }) $detail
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

  # ---- NSIS: silent install, launch the installed exe, silent uninstall (always attempted) ------------------------
  if ($setup) {
    $installDir = Join-Path $env:LOCALAPPDATA 'Programs\kicktalk'
    $before = Get-InstallState $installDir
    try {
      $install = Start-Process -FilePath $setup.FullName -ArgumentList '/S' -PassThru
      $finished = $install.WaitForExit(300000)
      if (-not $finished) { Stop-Process -Id $install.Id -Force -ErrorAction SilentlyContinue }
      $exitCode = if ($finished) { $install.ExitCode } else { 'timeout after 300 s' }

      $exe = Join-Path $installDir 'kicktalk.exe'
      if (-not (Test-Path $exe)) {
        $found = Get-ChildItem -Path (Join-Path $env:LOCALAPPDATA 'Programs') -Recurse -Filter 'kicktalk.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($found) { $exe = $found.FullName; $installDir = $found.DirectoryName }
      }
      $state = Get-InstallState $installDir
      $installed = ($exitCode -eq 0) -and (Test-Path $exe)
      Add-Item 'windows-nsis' 'install' 'NSIS silent install (/S) puts kicktalk.exe in the per-user install directory' $(if ($installed) { 'pass' } else { 'fail' }) `
        "exit code: $exitCode; exe: $exe (exists: $(Test-Path $exe)); uninstall registry entry: $($state.Entry); desktop shortcut: $($state.Desktop); Start Menu shortcut: $($state.StartMenu)"

      if ($installed) {
        Add-Item 'windows-nsis' 'signing' 'Authenticode signing state of the installed exe (recorded, not enforced)' 'info' (Get-Signature $exe)
        $auto = @(Get-Process -Name 'kicktalk' -ErrorAction SilentlyContinue).Count
        Add-Item 'windows-nsis' 'post-install-launch' 'Processes running right after the silent install (the installer may launch the app)' 'info' "kicktalk processes: $auto"
        Stop-Stray
        Invoke-Smoke 'windows-nsis' $exe 'electron'
      }
    } finally {
      Remove-NsisInstall -InstallDir $installDir -Before $before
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
