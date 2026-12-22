#!/usr/bin/env bash
# macOS half of .github/workflows/packaged-smoke.yml, run from the repository root after the build.
# Records the DMG and its codesign/Gatekeeper state, mounts it, copies the app into a temporary Applications folder as
# a drag-and-drop install would, smoke tests the copy, and detaches. Every outcome is written as a checklist item
# (scripts/packaged-smoke.mjs item); this script never fails the job itself, the report step does. CHAT_TIMEOUT and the
# channel list reach the driver through the environment. The copied app, its folder and the mount are removed on exit.
set -u
root="${SMOKE_ROOT:-smoke-out}"
label=macos-dmg
install_title='DMG mounts and the app copies into an Applications folder'

item() { # id title status detail [--soft]
  local id=$1 title=$2 status=$3 detail=$4
  shift 4
  node scripts/packaged-smoke.mjs item --root "$root" --label "$label" --id "$id" --title "$title" --status "$status" --detail "$detail" "$@"
}
oneline() { tr '\n' ' ' | sed 's/  */ /g' | cut -c1-"${1:-900}"; }

# A directory of our own, so cleanup never touches anything else in the runner temp directory.
work=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/kt-packaged-smoke.XXXXXX") || { echo "cannot create a temporary directory"; exit 1; }
work=$(cd "$work" && pwd -P) # the physical path, as `mount` prints it
mount="$work/dmg"
apps="$work/Applications"
# shellcheck disable=SC2329 # invoked through the EXIT trap
cleanup() {
  pkill -f "$apps/" 2>/dev/null || true
  if mount | grep -qF " on $mount "; then
    hdiutil detach "$mount" >/dev/null 2>&1 || hdiutil detach "$mount" -force >/dev/null 2>&1 || true
  fi
  # Never delete through a mount that is still attached.
  if mount | grep -qF " on $mount "; then
    echo "warning: $mount is still mounted; leaving $work in place"
  else
    rm -rf "$work"
  fi
}
trap cleanup EXIT

dmg=$(find dist -maxdepth 1 -name '*.dmg' | head -n 1)
if [ -z "$dmg" ]; then
  item install "$install_title" fail 'no .dmg in dist/'
  exit 0
fi
node scripts/packaged-smoke.mjs item --root "$root" --label macos-build --id artifacts --title 'Artifacts produced' --status pass \
  --detail "$(basename "$dmg") ($(stat -f %z "$dmg") bytes, sha256 $(shasum -a 256 "$dmg" | cut -c1-16))"
node scripts/packaged-smoke.mjs item --root "$root" --label macos-build --id dmg-signing --title 'DMG container signature (recorded, not enforced)' --status info \
  --detail "$(codesign -dv --verbose=2 "$dmg" 2>&1 | oneline 400)"

mkdir -p "$mount" "$apps"
if ! attach=$(hdiutil attach -nobrowse -readonly -noverify -noautoopen -mountpoint "$mount" "$dmg" 2>&1); then
  item install "$install_title" fail "hdiutil attach failed: $(echo "$attach" | oneline 400)"
  exit 0
fi
app_src=$(find "$mount" -maxdepth 1 -name '*.app' | head -n 1)
if [ -z "$app_src" ]; then
  item install "$install_title" fail "no .app at the DMG root: $(find "$mount" -maxdepth 1 | oneline 300)"
  exit 0
fi
app="$apps/$(basename "$app_src")"
if ! copy_out=$(ditto "$app_src" "$app" 2>&1); then
  item install "$install_title" fail "ditto failed: $(echo "$copy_out" | oneline 400)"
  exit 0
fi
if ! detach_out=$(hdiutil detach "$mount" 2>&1 || hdiutil detach "$mount" -force 2>&1); then
  item install "$install_title" fail "hdiutil detach failed: $(echo "$detach_out" | oneline 400)"
  exit 0
fi
bundle_exe=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$app/Contents/Info.plist" 2>/dev/null)
exe="$app/Contents/MacOS/$bundle_exe"
version=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app/Contents/Info.plist" 2>/dev/null)
if [ -n "$bundle_exe" ] && [ -f "$exe" ] && [ -x "$exe" ]; then
  item install "$install_title" pass "$(basename "$app") $version copied to a temporary Applications folder; executable $bundle_exe; archs: $(lipo -archs "$exe" 2>&1 | oneline 60); DMG detached"
else
  item install "$install_title" fail "executable missing: $exe"
  exit 0
fi

# Signing state is recorded only. An unsigned or ad-hoc app is expected to be rejected by Gatekeeper.
item codesign 'codesign state of the installed app (recorded, not enforced)' info \
  "$(codesign -dv --verbose=2 "$app" 2>&1 | oneline 700) || verify: $(codesign --verify --deep --strict --verbose=2 "$app" 2>&1 | oneline 300)"
spctl_out=$(spctl -a -vv "$app" 2>&1)
spctl_rc=$?
item gatekeeper 'spctl Gatekeeper assessment of the installed app (recorded, not enforced; rejected is expected while unsigned)' info \
  "$(printf '%s' "$spctl_out" | oneline 400) (exit $spctl_rc)"

node scripts/packaged-smoke.mjs run --root "$root" --label "$label" --exe "$exe" --launcher electron
rc=$?
if [ "$rc" -ne 0 ]; then
  item smoke-exit 'Smoke script exited cleanly' fail "exit code $rc"
fi
exit 0
