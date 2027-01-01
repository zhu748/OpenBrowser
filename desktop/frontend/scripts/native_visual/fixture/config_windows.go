//go:build windows

package main

import (
	"fmt"
	"path/filepath"
	"runtime"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

const fixtureFullControl = uint32(windows.STANDARD_RIGHTS_REQUIRED | windows.SYNCHRONIZE | 0x1ff)

func fixtureTrustedSIDs() (map[string]bool, error) {
	u, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil || u == nil || u.User.Sid == nil || !u.User.Sid.IsValid() {
		return nil, fmt.Errorf("cannot obtain current Windows fixture user SID")
	}
	return map[string]bool{u.User.Sid.String(): true, "S-1-5-18": true, "S-1-5-32-544": true}, nil
}

// CreateDirectoryW applies the protected, inheritable DACL at creation and
// fails if the name already exists. Never repair or modify an existing ACL.
// This is deliberately a harness-only operation on a new synthetic config.
func createFixtureConfig(path string) error {
	volume := filepath.VolumeName(path)
	if len(volume) != 2 || volume[1] != ':' {
		return fmt.Errorf("expected a new fixture on a local Windows drive")
	}
	drive, err := windows.UTF16PtrFromString(volume + `\`)
	if err != nil || windows.GetDriveType(drive) != windows.DRIVE_FIXED {
		return fmt.Errorf("expected a new fixture on a local Windows fixed drive")
	}
	trusted, err := fixtureTrustedSIDs()
	if err != nil {
		return err
	}
	var sddl strings.Builder
	sddl.WriteString("D:P")
	for sid := range trusted {
		fmt.Fprintf(&sddl, "(A;OICI;FA;;;%s)", sid)
	}
	if err := createFixtureDirectory(path, sddl.String()); err != nil {
		return err
	}
	return verifyFixtureDirectory(path, trusted, true)
}

func createFixtureDirectory(path, sddl string) error {
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return err
	}
	p, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	sa := windows.SecurityAttributes{Length: uint32(unsafe.Sizeof(windows.SecurityAttributes{})), SecurityDescriptor: sd}
	err = windows.CreateDirectory(p, &sa)
	runtime.KeepAlive(sd)
	return err
}

// Verify the actual newly created ACL, not the requested security descriptor.
// A volume that ignores security attributes, or any inherited third-party
// grant, must fail before synthetic settings are written.
func verifyFixtureDirectory(path string, trusted map[string]bool, protected bool) error {
	p, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	h, err := windows.CreateFile(p, windows.READ_CONTROL|windows.FILE_READ_ATTRIBUTES,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil,
		windows.OPEN_EXISTING, windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(h)
	var info windows.ByHandleFileInformation
	var flags uint32
	if windows.GetFileInformationByHandle(h, &info) != nil || info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 ||
		info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 ||
		windows.GetVolumeInformationByHandle(h, nil, 0, nil, nil, &flags, nil, 0) != nil || flags&windows.FILE_PERSISTENT_ACLS == 0 {
		return fmt.Errorf("fixture config is not a local ACL-capable plain directory")
	}
	sd, err := windows.GetSecurityInfo(h, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil || sd == nil || !sd.IsValid() {
		return fmt.Errorf("cannot verify fixture directory security")
	}
	control, _, err := sd.Control()
	owner, _, ownerErr := sd.Owner()
	acl, _, aclErr := sd.DACL()
	if err != nil || ownerErr != nil || aclErr != nil || owner == nil || !owner.IsValid() || !trusted[owner.String()] ||
		acl == nil || int(acl.AceCount) != len(trusted) || (control&windows.SE_DACL_PROTECTED != 0) != protected {
		return fmt.Errorf("fixture directory ACL is not the expected private ACL")
	}
	expectedFlags := uint8(windows.OBJECT_INHERIT_ACE | windows.CONTAINER_INHERIT_ACE)
	if !protected {
		expectedFlags |= windows.INHERITED_ACE
	}
	seen := make(map[string]bool)
	for i := uint16(0); i < acl.AceCount; i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if windows.GetAce(acl, uint32(i), &ace) != nil || ace == nil || ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE ||
			ace.Header.AceFlags != expectedFlags || uint32(ace.Mask) != fixtureFullControl {
			return fmt.Errorf("fixture directory has unexpected access control entry")
		}
		offset := int(unsafe.Offsetof(ace.SidStart))
		if int(ace.Header.AceSize) < offset+8 {
			return fmt.Errorf("fixture directory contains a truncated access principal")
		}
		header := unsafe.Slice((*byte)(unsafe.Pointer(&ace.SidStart)), 8)
		length := 8 + 4*int(header[1])
		if header[0] != 1 || header[1] > 15 || int(ace.Header.AceSize) != offset+length {
			return fmt.Errorf("fixture directory contains an invalid access principal")
		}
		sid := (*windows.SID)(unsafe.Pointer(&ace.SidStart))
		if !sid.IsValid() || sid.Len() != length || !trusted[sid.String()] || seen[sid.String()] {
			return fmt.Errorf("fixture directory has an unexpected access principal")
		}
		seen[sid.String()] = true
	}
	runtime.KeepAlive(sd)
	return nil
}
