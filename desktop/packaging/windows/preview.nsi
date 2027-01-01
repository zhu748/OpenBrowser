; Deliberately separate, unsigned per-user migration preview. No legacy
; application discovery, browser payload, runtime download or data migration.
Unicode true
RequestExecutionLevel user
SetCompressor /SOLID lzma
CRCCheck force
Name "OpenBrowser Migration Preview"
Caption "OpenBrowser Migration Preview (unsigned test build)"
BrandingText "Independent migration preview - not a production update"
InstallDir "$LOCALAPPDATA\Programs\OpenBrowser-Migration-Preview"
OutFile "${OUTPUT_FILE}"

!include LogicLib.nsh
!include x64.nsh

!define APP_NAME "OpenBrowser Migration Preview"
!define PREVIEW_DIR "$LOCALAPPDATA\Programs\OpenBrowser-Migration-Preview"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\OpenBrowser-Migration-Preview"
!define MARKER_NAME ".openbrowser-preview-owner"
!define OWNER "OpenBrowser-Migration-Preview-v1:${PREVIEW_SHA256}"

VIProductVersion "0.0.0.0"
VIAddVersionKey /LANG=1033 "ProductName" "${APP_NAME}"
VIAddVersionKey /LANG=1033 "FileDescription" "Unsigned OpenBrowser Migration Preview installer"
VIAddVersionKey /LANG=1033 "FileVersion" "0.0.0.0"
VIAddVersionKey /LANG=1033 "ProductVersion" "0.0.0.0"
VIAddVersionKey /LANG=1033 "LegalCopyright" "OpenBrowser contributors"

; No directory-selection page. Even an explicit /D must match PREVIEW_DIR.
Page instfiles
UninstPage uninstConfirm
UninstPage instfiles

Var Failure
Var RegStarted

Function .onInit
  SetShellVarContext current
  ${IfNot} ${RunningX64}
    StrCpy $Failure "This preview contains a Windows x64 executable."
    Goto rejected
  ${EndIf}
  SetRegView 64
  StrCmp $INSTDIR "${PREVIEW_DIR}" 0 wrong_path

  ; A visible key (even if empty) represents an existing preview install.
  ; KEY_READ | KEY_WOW64_64KEY; only ERROR_FILE_NOT_FOUND is accepted.
  System::Call 'advapi32::RegOpenKeyExW(p 0x80000001, w "${UNINSTALL_KEY}", i 0, i 0x20119, *p .r0)i.r1'
  ${If} $1 == 0
    System::Call 'advapi32::RegCloseKey(p r0)i'
  ${EndIf}
  ${If} $1 != 2
    StrCpy $Failure "The preview registration already exists or cannot be safely inspected. Existing installations are not updated."
    Goto rejected
  ${EndIf}
  Return
wrong_path:
  StrCpy $Failure "Choose the fixed per-user OpenBrowser Migration Preview directory. No existing OpenBrowser path may be used."
rejected:
  MessageBox MB_ICONSTOP|MB_OK "$Failure" /SD IDOK
  SetErrorLevel 2
  Abort
FunctionEnd

Section "Install preview"
  StrCpy $RegStarted "0"
  ; Parent may be absent on a fresh user account. Refuse a non-directory
  ; or reparse-point parent rather than following a redirected Programs path.
  StrCpy $9 "$LOCALAPPDATA\Programs"
  System::Call 'kernel32::GetFileAttributesW(w r9)i.r0 ?e'
  Pop $1
  ${If} $0 == -1
    ${If} $1 != 2
    ${AndIf} $1 != 3
      Goto unsafe_parent
    ${EndIf}
    ClearErrors
    CreateDirectory "$9"
    IfErrors unsafe_parent
    System::Call 'kernel32::GetFileAttributesW(w r9)i.r0'
  ${EndIf}
  IntOp $2 $0 & 0x410 ; FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT
  ${If} $0 == -1
  ${OrIf} $2 != 16
    Goto unsafe_parent
  ${EndIf}

  ; CreateDirectoryW (not a preflight existence check followed by a recursive
  ; create) atomically reserves a NEW leaf. Never overwrite/reuse an existing
  ; directory, even an empty directory or a junction with the same name.
  System::Call 'kernel32::CreateDirectoryW(w "$INSTDIR", p 0)i.r0'
  ${If} $0 == 0
    StrCpy $Failure "The preview installation directory already exists or cannot be created. No existing files were changed."
    Goto failed_no_directory
  ${EndIf}

  ClearErrors
  SetOutPath "$INSTDIR"
  IfErrors failed
  SetOverwrite off
  File /oname=OpenBrowser-preview.exe "${PREVIEW_EXE}"
  IfErrors failed
  ClearErrors
  WriteUninstaller "$INSTDIR\Uninstall-preview.exe"
  IfErrors failed
  FileOpen $3 "$INSTDIR\${MARKER_NAME}" w
  IfErrors failed
  FileWrite $3 "${OWNER}$\r$\n"
  IfErrors marker_failed
  FileClose $3
  IfErrors failed

  ; Unique preview-only Add/Remove Programs entry, never HKLM.
  StrCpy $RegStarted "1"
  ClearErrors
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "${APP_NAME} (unsigned)"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "0.0.0-preview"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "Publisher" "OpenBrowser contributors"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\OpenBrowser-preview.exe"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '$\"$INSTDIR\Uninstall-preview.exe$\"'
  WriteRegStr HKCU "${UNINSTALL_KEY}" "QuietUninstallString" '$\"$INSTDIR\Uninstall-preview.exe$\" /S'
  WriteRegStr HKCU "${UNINSTALL_KEY}" "PreviewPayloadSHA256" "${PREVIEW_SHA256}"
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1
  IfErrors failed
  DetailPrint "Preview installed: $INSTDIR\OpenBrowser-preview.exe"
  SetErrorLevel 0
  Goto done

marker_failed:
  FileClose $3
failed:
  ; This branch is reachable only after reserving a new leaf. Roll back
  ; known package files, never recursively remove unknown contents.
  SetOutPath "$TEMP"
  Delete "$INSTDIR\${MARKER_NAME}"
  Delete "$INSTDIR\Uninstall-preview.exe"
  Delete "$INSTDIR\OpenBrowser-preview.exe"
  ${If} $RegStarted == "1"
    DeleteRegKey HKCU "${UNINSTALL_KEY}"
  ${EndIf}
  RMDir "$INSTDIR"
  StrCpy $Failure "Preview installation failed. Any unknown files and all user data are preserved."
  Goto failed_no_directory
unsafe_parent:
  StrCpy $Failure "The per-user Programs directory is unavailable or redirected."
failed_no_directory:
  MessageBox MB_ICONSTOP|MB_OK "$Failure" /SD IDOK
  SetErrorLevel 3
  Abort
done:
SectionEnd

Function un.onInit
  SetShellVarContext current
  SetRegView 64
  ; Prevent redirected/unrelated _?= targets and refuse missing/mismatched
  ; ownership proof. Do not follow a reparse-point installation or parent.
  StrCmp $INSTDIR "${PREVIEW_DIR}" 0 rejected
  System::Call 'kernel32::GetFileAttributesW(w "$LOCALAPPDATA\Programs")i.r0'
  IntOp $2 $0 & 0x410
  ${If} $0 == -1
  ${OrIf} $2 != 16
    Goto rejected
  ${EndIf}
  System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR")i.r0'
  IntOp $2 $0 & 0x410
  ${If} $0 == -1
  ${OrIf} $2 != 16
    Goto rejected
  ${EndIf}
  ; A retry after registration cleanup may find the key absent. Require
  ; exact ownership marker even then; a present/mismatched key is refused.
  System::Call 'advapi32::RegOpenKeyExW(p 0x80000001, w "${UNINSTALL_KEY}", i 0, i 0x20119, *p .r0)i.r1'
  ${If} $1 == 0
    System::Call 'advapi32::RegCloseKey(p r0)i'
    ReadRegStr $0 HKCU "${UNINSTALL_KEY}" "InstallLocation"
    StrCmp $0 "$INSTDIR" 0 rejected
    ReadRegStr $0 HKCU "${UNINSTALL_KEY}" "PreviewPayloadSHA256"
    StrCmp $0 "${PREVIEW_SHA256}" 0 rejected
  ${ElseIf} $1 != 2
    Goto rejected
  ${EndIf}
  ClearErrors
  FileOpen $3 "$INSTDIR\${MARKER_NAME}" r
  IfErrors rejected
  FileRead $3 $4
  FileClose $3
  StrCmp $4 "${OWNER}$\r$\n" 0 rejected
  Return
rejected:
  MessageBox MB_ICONSTOP|MB_OK "Cannot verify this exact preview installation. Nothing will be removed." /SD IDOK
  SetErrorLevel 2
  Abort
FunctionEnd

Section "Uninstall"
  ; No process termination; a locked executable is a failed uninstall.
  ; Never schedule deletion at reboot, traverse config roots or use RMDir /r.
  SetOutPath "$TEMP"
  ClearErrors
  Delete "$INSTDIR\OpenBrowser-preview.exe"
  IfErrors locked
  ; Keep the marker/uninstaller while removing registration. NSIS normally
  ; runs from a temporary copy. A partial failure can leave package files;
  ; we never try to force removal of an unknown or locked directory.
  System::Call 'advapi32::RegOpenKeyExW(p 0x80000001, w "${UNINSTALL_KEY}", i 0, i 0x20119, *p .r0)i.r1'
  ${If} $1 == 0
    System::Call 'advapi32::RegCloseKey(p r0)i'
    ClearErrors
    DeleteRegKey HKCU "${UNINSTALL_KEY}"
    IfErrors locked
  ${ElseIf} $1 != 2
    Goto locked
  ${EndIf}
  ClearErrors
  Delete "$INSTDIR\Uninstall-preview.exe"
  IfErrors locked
  Delete "$INSTDIR\${MARKER_NAME}"
  IfErrors locked
  ; Nonrecursive: unexpected user files keep this directory intact.
  RMDir "$INSTDIR"
  ClearErrors
  SetErrorLevel 0
  Goto done
locked:
  MessageBox MB_ICONSTOP|MB_OK "Preview uninstall could not remove all package-owned files or registration. Close the preview and retry if the uninstaller remains. User data remains untouched." /SD IDOK
  SetErrorLevel 4
  Abort
done:
SectionEnd
