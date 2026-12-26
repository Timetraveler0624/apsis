# -*- coding: utf-8 -*-
!ifndef APSIS_MAX_MEMBER
  !include "${__FILEDIR__}\..\.packaging\win32-x64\windows-payload.nsh"
!endif

!ifndef BUILD_UNINSTALLER
  Var ApsisStage
  Var ApsisMerge
  Var ApsisMissing

  ; Stage on the target volume. Moving the two complete directories avoids a second
  ; full write and a second scan of every binary. No recursive delete of $INSTDIR.
  Function ApsisExtract
    StrCpy $ApsisMerge 0
    ClearErrors
    GetTempFileName $ApsisStage "$INSTDIR"
    IfErrors failed
    Delete "$ApsisStage"
    ; The bundled decoder silently skips files whose expanded path reaches MAX_PATH.
    ; Only take the slower file-by-file route when staging under the target would overflow.
    StrLen $0 $ApsisStage
    IntOp $0 $0 + ${APSIS_MAX_MEMBER}
    ${If} $0 >= 259
      StrCpy $ApsisStage "$PLUGINSDIR\payload"
      StrCpy $ApsisMerge 1
    ${EndIf}
    System::Call 'kernel32::CreateDirectoryW(w "$ApsisStage", p 0)i.r0'
    StrCmp $0 0 failed
    SetOutPath "$ApsisStage"
    IfErrors discard
    Nsis7z::Extract "$PLUGINSDIR\app-64.7z"
    SetOutPath "$INSTDIR"

    ; Nsis7z can silently skip a member. Check the complete inventory before publishing.
    StrCpy $ApsisMissing 0
    !insertmacro ApsisPayloadFiles ApsisVerifyStagedFile
    StrCmp $ApsisMissing 1 discard
    !insertmacro ApsisPayloadRoots ApsisCheckRoot
    ${If} $ApsisMerge == 0
      !insertmacro ApsisPayloadRoots ApsisPublishEntry
    ${Else}
      ; A legacy directory may also contain user files. Merge only our own names.
      !insertmacro ApsisPayloadDirs ApsisEnsureDirectory
      !insertmacro ApsisPayloadFiles ApsisPublishEntry
      !insertmacro ApsisPayloadDirsReverse ApsisRemoveEmptyStageDir
    ${EndIf}
    RMDir "$ApsisStage"
    Return
    discard:
      Call ApsisDiscardStage
    failed:
      SetErrorLevel 2
      Abort "$(decompressionFailed)"
  FunctionEnd

  ; Called only after we created the stage. Entries already moved to the destination
  ; are outside this inventory walk. Never recursively remove an installation path.
  Function ApsisDiscardStage
    StrCmp $ApsisStage "" done
    StrCmp $ApsisStage $INSTDIR done
    System::Call 'kernel32::GetFileAttributesW(w "$ApsisStage")i.r1'
    IntOp $1 $1 & 0x410
    IntCmp $1 0x10 0 done done
    SetOutPath "$TEMP"
    !insertmacro ApsisPayloadFiles ApsisDiscardFile
    !insertmacro ApsisPayloadDirsReverse ApsisRemoveEmptyStageDir
    RMDir "$ApsisStage"
    done:
  FunctionEnd

  Function ApsisVerifyStagedFile
    Pop $0
    IfFileExists "$ApsisStage\$0" +2
      StrCpy $ApsisMissing 1
  FunctionEnd

  Function ApsisDiscardFile
    Pop $0
    System::Call 'kernel32::DeleteFileW(w "$ApsisStage\$0")'
  FunctionEnd

  Function ApsisCheckRoot
    Pop $0
    System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR\$0")i.r1'
    ${If} $1 != -1
      StrCpy $ApsisMerge 1
    ${EndIf}
  FunctionEnd

  Function ApsisEnsureDirectory
    Pop $0
    CreateDirectory "$INSTDIR\$0"
    System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR\$0")i.r1'
    IntOp $1 $1 & 0x410
    IntCmp $1 0x10 safe
    Call ApsisDiscardStage
    SetErrorLevel 2
    Abort "$(appCannotBeClosed)"
    safe:
  FunctionEnd

  Function ApsisPublishEntry
    Pop $0
    ; MOVEFILE_REPLACE_EXISTING replaces a leaf itself. MOVEFILE_COPY_ALLOWED also
    ; supports the short staging fallback when the user's TEMP is on another drive.
    System::Call 'kernel32::MoveFileExW(w "$ApsisStage\$0", w "$INSTDIR\$0", i 3)i.r1'
    ${If} $1 == 0
      Call ApsisDiscardStage
      SetErrorLevel 2
      Abort "$(appCannotBeClosed)"
    ${EndIf}
  FunctionEnd

  Function ApsisRemoveEmptyStageDir
    Pop $0
    RMDir "$ApsisStage\$0"
  FunctionEnd
!else
  Var ApsisParent
  Var ApsisDirOk
  Var ApsisBackup

  ; Never recursively delete a user-selected directory. Remove only the names in
  ; this release, even for old, nonstandard /D= locations with unrelated files.
  !macro customRemoveFiles
    SetOutPath "$TEMP"
    StrCpy $ApsisParent ""
    StrCpy $ApsisBackup 0
    ${If} ${isUpdated}
      CreateDirectory "$PLUGINSDIR\old-install"
      StrCpy $ApsisBackup 1
    ${EndIf}
    !insertmacro ApsisPayloadFiles un.ApsisRemoveInstalledFile
    !ifdef UNINSTALLER_ICON
      Push "uninstallerIcon.ico"
      Call un.ApsisRemoveInstalledFile
    !endif
    Push "${UNINSTALL_FILENAME}"
    Call un.ApsisRemoveInstalledFile
    !insertmacro ApsisPayloadDirsReverse un.ApsisRemoveInstalledDir
    Push ""
    Call un.ApsisRemoveInstalledDir
  !macroend

  Function un.ApsisRemoveInstalledFile
    Pop $0
    StrCpy $1 "$INSTDIR\$0"
    ${GetParent} "$1" $2
    ${If} $ApsisParent != $2
      StrCpy $ApsisParent $2
      Push $2
      Call un.ApsisCheckDirectory
      Pop $ApsisDirOk
    ${EndIf}
    StrCmp $ApsisDirOk 1 0 done
    System::Call 'kernel32::GetFileAttributesW(w r1)i.r4'
    IntOp $4 $4 & 0x410
    IntCmp $4 0 0 done done
    ${If} $ApsisBackup == 1
      ${GetParent} "$PLUGINSDIR\old-install\$0" $2
      CreateDirectory "$2"
      ClearErrors
      Rename "$1" "$PLUGINSDIR\old-install\$0"
      ${If} ${Errors}
      ${AndIf} $0 != "${UNINSTALL_FILENAME}"
        ; Keep the builder rollback contract when an app file is busy.
        Push ""
        Call un.restoreFiles
        Pop $0
        SetErrorLevel 2
        Abort "$(appCannotBeClosed)"
      ${EndIf}
    ${Else}
      System::Call 'kernel32::DeleteFileW(w r1)'
    ${EndIf}
    done:
  FunctionEnd

  Function un.ApsisRemoveInstalledDir
    Pop $0
    StrCpy $1 "$INSTDIR"
    StrCmp $0 "" +2
      StrCpy $1 "$INSTDIR\$0"
    Push $1
    Call un.ApsisCheckDirectory
    Pop $4
    StrCmp $4 1 0 +2
      System::Call 'kernel32::RemoveDirectoryW(w r1)'
  FunctionEnd
!endif
