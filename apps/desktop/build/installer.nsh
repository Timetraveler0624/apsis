# -*- coding: utf-8 -*-
!include "LogicLib.nsh"
!include "FileFunc.nsh"
!include "nsDialogs.nsh"

ManifestDPIAware true

!macro customHeader
  !include "${BUILD_RESOURCES_DIR}\payload.nsh"
  SetFont /LANG=${LANG_ENGLISH} "Segoe UI" 9
  SetFont /LANG=${LANG_SIMPCHINESE} "Microsoft YaHei UI" 9
  !ifdef BUILD_UNINSTALLER
    LangString ApsisRemoveData ${LANG_SIMPCHINESE} "同时删除 Apsis 用户数据（记忆、对话与设置，不可恢复）"
    LangString ApsisRemoveData ${LANG_ENGLISH} "Also remove Apsis user data (memories, conversations, and settings — cannot be undone)"
  !else
    ; Keep builder's own installer script. Shadow only extractAppPackage.nsh.
    !addincludedir "${__FILEDIR__}"
    !cd "${BUILD_RESOURCES_DIR}\nsis"
  !endif
!macroend

; The stock template separately honors this switch, even with deleteAppDataOnUninstall=false.
; Reject it on both sides, including before an old uninstaller could be launched.
!macro ApsisRejectDeleteSwitch
  ClearErrors
  ${GetParameters} $R0
  ${GetOptions} $R0 "--delete-app-data" $R1
  ${IfNot} ${Errors}
    SetErrorLevel 2
    Quit
  ${EndIf}
  ClearErrors
!macroend

!ifndef BUILD_UNINSTALLER
  !macro customInstall
    !ifndef APSIS_STAGED_EXTRACTION
      !error "Builder no longer uses the verified Apsis extraction hook"
    !endif
  !macroend

  ; The directory page may accept a drive root because the install step always adds the leaf.
  AllowRootDirInstall true

  !macro customInit
    !insertmacro ApsisRejectDeleteSwitch
    ${If} ${Silent}
      Call ApsisInstallDirectory
    ${EndIf}
  !macroend

  !macro customPageAfterChangeDir
    ; Runs after both typing and browsing. The MUI leave hook sees the old $INSTDIR.
    !define /redef MUI_PAGE_CUSTOMFUNCTION_PRE ApsisInstallDirectory
    Function ApsisInstallDirectory
      ${If} ${isUpdated}
        Return
      ${EndIf}
      StrLen $0 $INSTDIR
      IntOp $0 $0 + 7
      ${If} $INSTDIR == ""
      ${OrIf} $0 >= ${NSIS_MAX_STRLEN}
        SetErrorLevel 2
        Quit
      ${EndIf}
      ; NSIS GetFullPathName can fail for folders that do not exist yet.
      ; $INSTDIR drops trailing separators, so resolve "X:" as the root, not a drive-relative cwd.
      System::Call 'kernel32::GetFullPathNameW(w "$INSTDIR\.", i ${NSIS_MAX_STRLEN}, w .r0, p 0)i.r1'
      ${If} $1 == 0
      ${OrIf} $1 >= ${NSIS_MAX_STRLEN}
        SetErrorLevel 2
        Quit
      ${EndIf}
      StrCpy $INSTDIR $0
      ${If} ${FileExists} "$INSTDIR\Apsis.exe"
        Return
      ${EndIf}
      ; Trim trailing separators, including the one on a drive root, before appending.
      ${Do}
        StrCpy $0 $INSTDIR 1 -1
        ${If} $0 != "\"
          ${ExitDo}
        ${EndIf}
        StrCpy $INSTDIR $INSTDIR -1
      ${Loop}
      ; The native browse dialog can supply the default leaf even when it was already selected.
      StrCpy $0 $INSTDIR 12 -12
      ${If} $0 == "\Apsis\Apsis"
        StrCpy $INSTDIR $INSTDIR -6
      ${EndIf}
      StrCpy $0 $INSTDIR 6 -6
      StrCmp $0 "\Apsis" done
      ; Builder only tests for a substring, e.g. it skips D:\Apsis-tools\apps.
      Call instFilesPre
      StrCpy $0 $INSTDIR 6 -6
      ${If} $0 != "\Apsis"
        StrCpy $INSTDIR "$INSTDIR\Apsis"
      ${EndIf}
      done:
    FunctionEnd
  !macroend
!else
  Var ApsisDeleteCheckbox
  Var ApsisDeleteRequested

  !macro customUnInit
    StrCpy $ApsisDeleteRequested 0
    !insertmacro ApsisRejectDeleteSwitch
  !macroend

  !macro customUnWelcomePage
    !define MUI_PAGE_CUSTOMFUNCTION_SHOW un.ApsisShowDeleteOption
    !insertmacro MUI_UNPAGE_WELCOME

    Function un.ApsisShowDeleteOption
      StrCpy $ApsisDeleteRequested 0
      ${If} ${Silent}
      ${OrIf} ${isUpdated}
        Return
      ${EndIf}
      ; Leave the stock welcome label above the checkbox at every system DPI.
      System::Alloc 16
      Pop $0
      System::Call 'user32::GetClientRect(p $mui.WelcomePage.Text, p r0)'
      System::Call '*$0(i, i, i.r1, i.r2)'
      System::Free $0
      IntOp $2 $2 * 3
      IntOp $2 $2 / 5
      System::Call 'user32::SetWindowPos(p $mui.WelcomePage.Text, p 0, i 0, i 0, i r1, i r2, i 6)'
      ${NSD_CreateCheckbox} 120u 130u 195u 45u "$(ApsisRemoveData)"
      Pop $ApsisDeleteCheckbox
      ${NSD_AddStyle} $ApsisDeleteCheckbox ${BS_MULTILINE}
      SetCtlColors $ApsisDeleteCheckbox "${MUI_TEXTCOLOR}" "${MUI_BGCOLOR}"
      ${NSD_Uncheck} $ApsisDeleteCheckbox
      ${NSD_OnClick} $ApsisDeleteCheckbox un.ApsisDeleteChanged
    FunctionEnd

    Function un.ApsisDeleteChanged
      Pop $0
      ${NSD_GetState} $ApsisDeleteCheckbox $ApsisDeleteRequested
    FunctionEnd
  !macroend

  !include "${__FILEDIR__}\uninstall-data.nsh"

  !macro customUnInstall
    ${IfNot} ${Silent}
    ${AndIfNot} ${isUpdated}
    ${AndIf} $ApsisDeleteRequested == ${BST_CHECKED}
      SetShellVarContext current
      !insertmacro ApsisRemoveUserData "$PROFILE" "$APPDATA" "$LOCALAPPDATA"
      ${If} $installMode == "all"
        SetShellVarContext all
      ${EndIf}
    ${EndIf}
  !macroend
!endif
