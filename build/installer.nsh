# Privacy policy and network options for the assisted Windows installer.
# Interactive installs show PRIVACY.md, then two options. The choices are written to
# $INSTDIR\install-preferences.json and applied once by the app (src/main/utils/installerPreferences.js).
# Silent installs and auto-updates skip both pages and write nothing, so existing settings stay unchanged.

!include nsDialogs.nsh

# Keep the existing per-user installation model; no per-machine choice page.
!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend

!ifndef BUILD_UNINSTALLER
  Var ktAutoUpdate
  Var ktTelemetry
  Var ktPrivacyChosen
  Var ktAutoUpdateBox
  Var ktTelemetryBox

  !macro customInit
    StrCpy $ktAutoUpdate ${BST_CHECKED}
    StrCpy $ktTelemetry ${BST_UNCHECKED}
    StrCpy $ktPrivacyChosen "0"
  !macroend

  !macro customWelcomePage
    !insertmacro skipPageIfUpdated
    !define MUI_PAGE_HEADER_TEXT "Privacy policy"
    !define MUI_PAGE_HEADER_SUBTEXT "Review what KickTalk sends over the network."
    !define MUI_LICENSEPAGE_TEXT_TOP "Scroll to read the full policy."
    !define MUI_LICENSEPAGE_TEXT_BOTTOM "The next page lets you turn automatic updates and telemetry on or off. You can change both later in Settings."
    !define MUI_LICENSEPAGE_BUTTON "$(^NextBtn)"
    !insertmacro MUI_PAGE_LICENSE "${PROJECT_DIR}/PRIVACY.md"
  !macroend

  !macro customPageAfterChangeDir
    Page custom ktPrivacyOptionsShow ktPrivacyOptionsLeave

    Function ktPrivacyOptionsShow
      ${if} ${isUpdated}
        Abort
      ${endif}
      !insertmacro MUI_HEADER_TEXT "Privacy options" "Choose what KickTalk may send. Both can be changed later in Settings."
      nsDialogs::Create 1018
      Pop $0
      ${If} $0 == error
        Abort
      ${EndIf}

      ${NSD_CreateCheckbox} 0u 0u 100% 12u "Automatically check GitHub for updates and download them"
      Pop $ktAutoUpdateBox
      ${NSD_SetState} $ktAutoUpdateBox $ktAutoUpdate
      ${NSD_CreateLabel} 12u 14u -12u 20u "Sends your IP address and the app version to GitHub at startup."
      Pop $0

      ${NSD_CreateCheckbox} 0u 44u 100% 12u "Send diagnostic telemetry to the KickTalk maintainer"
      Pop $ktTelemetryBox
      ${NSD_SetState} $ktTelemetryBox $ktTelemetry
      ${NSD_CreateLabel} 12u 58u -12u 30u "Errors and performance data, such as which channel a problem happened in. Never your name, account, message text or passwords. Off by default."
      Pop $0

      nsDialogs::Show
    FunctionEnd

    Function ktPrivacyOptionsLeave
      ${NSD_GetState} $ktAutoUpdateBox $ktAutoUpdate
      ${NSD_GetState} $ktTelemetryBox $ktTelemetry
      StrCpy $ktPrivacyChosen "1"
    FunctionEnd
  !macroend

  !macro customInstall
    ${if} $ktPrivacyChosen == "1"
      System::Call 'ole32::CoCreateGuid(g .s)'
      Pop $0
      StrCpy $1 "false"
      ${if} $ktAutoUpdate == ${BST_CHECKED}
        StrCpy $1 "true"
      ${endif}
      StrCpy $2 "false"
      ${if} $ktTelemetry == ${BST_CHECKED}
        StrCpy $2 "true"
      ${endif}
      FileOpen $3 "$INSTDIR\install-preferences.json" w
      FileWrite $3 '{"id":"$0","autoUpdate":$1,"telemetry":$2}'
      FileClose $3
    ${endif}
  !macroend
!endif
