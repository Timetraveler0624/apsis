# -*- coding: utf-8 -*-
; Only shell folders supplied by the uninstaller are used. Never read DSH_HOME, custom
; userData, a workspace location or a target supplied on the command line.
!define APSIS_UPDATE_CACHE "@apsis-aidesktop-updater"
!if "${APP_INSTALLER_STORE_FILE}" != "${APSIS_UPDATE_CACHE}\installer.exe"
  !error "Review the updater cache allowlist for the new package name"
!endif

!macro ApsisRemoveUserData Profile Roaming Local
  Push "${Profile}"
  Push ".apsis"
  Call un.ApsisRemoveRoot
  Push "${Roaming}"
  Push "Apsis"
  Call un.ApsisRemoveRoot
  Push "${Local}"
  Push "${APSIS_UPDATE_CACHE}"
  Call un.ApsisRemoveRoot
!macroend

Function un.ApsisRemoveRoot
  Pop $1
  Pop $0
  ; Fail closed on empty, relative, drive-root, redirected and non-canonical bases.
  StrLen $2 $0
  IntCmp $2 3 done done
  StrCpy $2 $0 2 1
  StrCmp $2 ":\" 0 done
  GetFullPathName $2 "$0\."
  StrCmp $2 $0 0 done
  GetFullPathName $3 "$0\$1"
  StrCmp $3 "$0\$1" 0 done
  StrCmp $3 $INSTDIR done
  Push $3
  Call un.ApsisCheckDirectory
  Pop $4
  StrCmp $4 1 0 done
  Push $3
  Call un.ApsisRemoveTree
  done:
FunctionEnd

; Only existing, local, canonical paths with no reparse points in their ancestry.
; Reused for user data and the separate application file inventory.
Function un.ApsisCheckDirectory
  Pop $2
  StrLen $4 $2
  IntCmp $4 3 unsafe unsafe
  StrCpy $4 $2 2 1
  StrCmp $4 ":\" 0 unsafe
  GetFullPathName $4 "$2\."
  StrCmp $4 $2 0 unsafe
  ${Do}
    System::Call 'kernel32::GetFileAttributesW(w r2)i.r4'
    IntOp $4 $4 & 0x410
    IntCmp $4 0x10 0 unsafe unsafe
    ${GetFileName} "$2" $5
    StrCmp $5 ".apsis-dev" unsafe
    StrCmp $5 ".dsh" unsafe
    StrCmp $5 ".agents" unsafe
    StrCmp $5 "Apsis-Dev" unsafe
    ${GetParent} "$2" $2
    StrLen $4 $2
  ${LoopWhile} $4 > 3
  Push 1
  Return
  unsafe:
    Push 0
FunctionEnd

; Never use recursive RMDir. Pin each directory without FILE_SHARE_DELETE while
; enumerating it. OPEN_REPARSE_POINT and the handle check also cover replacements
; between listing a child and opening its directory.
Function un.ApsisRemoveTree
  Exch $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  System::Call 'kernel32::CreateFileW(w r0, i 0x80, i 3, p 0, i 3, i 0x02200000, p 0)p.r1'
  StrCmp $1 -1 done
  System::Alloc 8
  Pop $2
  System::Call 'kernel32::GetFileInformationByHandleEx(p r1, i 9, p r2, i 8)i.r3'
  System::Call '*$2(i.r4, i)'
  System::Free $2
  StrCmp $3 0 close
  IntOp $4 $4 & 0x410
  IntCmp $4 0x10 0 close close

  ; Preserve project roots, including the built-in quick chat workspace.
  IfFileExists "$0\.git" close
  IfFileExists "$0\.hg" close
  IfFileExists "$0\.svn" close
  IfFileExists "$0\*.code-workspace" close
  FindFirst $3 $4 "$0\*"
  next:
    StrCmp $4 "" finished
    StrCmp $4 "." skip
    StrCmp $4 ".." skip
    StrCmp $4 ".apsis-dev" skip
    StrCmp $4 ".dsh" skip
    StrCmp $4 ".agents" skip
    StrCmp $4 "Apsis-Dev" skip
    StrCmp $4 "workspaces" skip
    StrCmp $4 "projects" skip
    StrLen $5 $0
    StrLen $6 $4
    IntOp $5 $5 + $6
    IntOp $5 $5 + 2
    IntCmp $5 ${NSIS_MAX_STRLEN} skip 0 skip
    StrCpy $5 "$0\$4"
    System::Call 'kernel32::GetFileAttributesW(w r5)i.r6'
    IntOp $2 $6 & 0x400
    IntCmp $2 0 0 skip skip
    IntOp $2 $6 & 0x10
    ${If} $2 == 0
      ; Only an ordinary file inside the pinned directory can have read-only cleared.
      IntOp $2 $6 & 0x1
      ${If} $2 != 0
        System::Call 'kernel32::SetFileAttributesW(w r5, i 0x80)'
      ${EndIf}
      System::Call 'kernel32::DeleteFileW(w r5)'
    ${Else}
      Push $5
      Call un.ApsisRemoveTree
    ${EndIf}
  skip:
    FindNext $3 $4
    Goto next
  finished:
    FindClose $3
    System::Call 'kernel32::CloseHandle(p r1)'
    System::Call 'kernel32::RemoveDirectoryW(w r0)'
    Goto done
  close:
    System::Call 'kernel32::CloseHandle(p r1)'
  done:
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd
