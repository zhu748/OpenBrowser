//go:build windows

package legacymigration

import (
	"os"
	"path/filepath"
	"unsafe"

	"golang.org/x/sys/windows"
)

func backupLocalPath(path string) bool {
	v := filepath.VolumeName(path)
	if len(v) != 2 || v[1] != ':' {
		return false
	}
	p, e := windows.UTF16PtrFromString(v + `\`)
	if e != nil {
		return false
	}
	drive := windows.GetDriveType(p)
	return drive == windows.DRIVE_FIXED || drive == windows.DRIVE_REMOVABLE
}
func backupWindowsInfo(f *os.File, dir bool) (windows.ByHandleFileInformation, bool) {
	var i windows.ByHandleFileInformation
	e := windows.GetFileInformationByHandle(windows.Handle(f.Fd()), &i)
	return i, e == nil && i.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT == 0 &&
		(i.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0) == dir && (i.FileIndexHigh != 0 || i.FileIndexLow != 0)
}
func backupDirectorySafe(root *os.Root, i os.FileInfo, private bool) bool {
	f, e := root.Open(".")
	if e != nil {
		return false
	}
	defer f.Close()
	actual, e := f.Stat()
	if e != nil || !actual.IsDir() || !os.SameFile(i, actual) {
		return false
	}
	_, ok := backupWindowsInfo(f, true)
	return ok && (!private || backupWindowsPrivate(f, true))
}
func backupSourceFileSafe(f *os.File, i os.FileInfo, root *os.Root, parent os.FileInfo) bool {
	fileInfo, ok := backupWindowsInfo(f, false)
	if !ok || !i.Mode().IsRegular() || fileInfo.NumberOfLinks != 1 {
		return false
	}
	dir, e := root.Open(".")
	if e != nil {
		return false
	}
	defer dir.Close()
	actual, e := dir.Stat()
	dirInfo, ok := backupWindowsInfo(dir, true)
	return e == nil && os.SameFile(actual, parent) && ok && dirInfo.VolumeSerialNumber == fileInfo.VolumeSerialNumber
}
func backupPrivateFile(f *os.File) bool {
	_, ok := backupWindowsInfo(f, false)
	return ok && backupWindowsPrivate(f, false)
}

// The caller must supply a private destination; we never grant permissions
// to a pre-existing directory. Check actual handle ACL, owner, local ACL
// support, and trusted inheritable rights for newly created scratch files.
func backupWindowsPrivate(f *os.File, directory bool) bool {
	var volumeFlags uint32
	h := windows.Handle(f.Fd())
	if windows.GetVolumeInformationByHandle(h, nil, 0, nil, nil, &volumeFlags, nil, 0) != nil || volumeFlags&windows.FILE_PERSISTENT_ACLS == 0 {
		return false
	}
	u, e := windows.GetCurrentProcessToken().GetTokenUser()
	if e != nil || u == nil || u.User.Sid == nil || !u.User.Sid.IsValid() {
		return false
	}
	trusted := func(s *windows.SID) bool {
		return s != nil && s.IsValid() && (s.Equals(u.User.Sid) || s.IsWellKnown(windows.WinLocalSystemSid) || s.IsWellKnown(windows.WinBuiltinAdministratorsSid))
	}
	sd, e := windows.GetSecurityInfo(h, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if e != nil || sd == nil || !sd.IsValid() {
		return false
	}
	owner, _, e := sd.Owner()
	if e != nil || !trusted(owner) {
		return false
	}
	acl, _, e := sd.DACL()
	if e != nil || acl == nil || acl.AceCount == 0 {
		return false
	}
	const full uint32 = windows.STANDARD_RIGHTS_REQUIRED | windows.SYNCHRONIZE | 0x1ff
	const generic uint32 = windows.GENERIC_ALL | windows.GENERIC_READ | windows.GENERIC_WRITE | windows.GENERIC_EXECUTE
	const required uint32 = windows.FILE_GENERIC_READ | windows.FILE_GENERIC_WRITE | windows.FILE_GENERIC_EXECUTE
	var fileGrant, directoryGrant uint32
	for n := uint16(0); n < acl.AceCount; n++ {
		var a *windows.ACCESS_ALLOWED_ACE
		if windows.GetAce(acl, uint32(n), &a) != nil || a == nil || (a.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE && a.Header.AceType != windows.ACCESS_DENIED_ACE_TYPE) || a.Header.AceFlags & ^uint8(windows.VALID_INHERIT_FLAGS) != 0 {
			return false
		}
		offset := int(unsafe.Offsetof(a.SidStart))
		if int(a.Header.AceSize) < offset+8 {
			return false
		}
		b := unsafe.Slice((*byte)(unsafe.Pointer(&a.SidStart)), 8)
		length := 8 + 4*int(b[1])
		if b[0] != 1 || b[1] > 15 || int(a.Header.AceSize) != offset+length {
			return false
		}
		sid := (*windows.SID)(unsafe.Pointer(&a.SidStart))
		if !sid.IsValid() || sid.Len() != length {
			return false
		}
		mask := uint32(a.Mask)
		if mask & ^(full|generic|windows.ACCESS_SYSTEM_SECURITY) != 0 {
			return false
		}
		m := mask & ^generic
		if mask&windows.GENERIC_ALL != 0 {
			m |= full
		}
		if mask&windows.GENERIC_READ != 0 {
			m |= windows.FILE_GENERIC_READ
		}
		if mask&windows.GENERIC_WRITE != 0 {
			m |= windows.FILE_GENERIC_WRITE
		}
		if mask&windows.GENERIC_EXECUTE != 0 {
			m |= windows.FILE_GENERIC_EXECUTE
		}
		if a.Header.AceType == windows.ACCESS_DENIED_ACE_TYPE {
			continue
		}
		flags := a.Header.AceFlags
		creator := flags&windows.INHERIT_ONLY_ACE != 0 && flags&(windows.OBJECT_INHERIT_ACE|windows.CONTAINER_INHERIT_ACE) != 0 && sid.IsWellKnown(windows.WinCreatorOwnerSid)
		if !trusted(sid) && !creator {
			if m & ^uint32(windows.SYNCHRONIZE) != 0 {
				return false
			}
			continue
		}
		if flags&windows.NO_PROPAGATE_INHERIT_ACE == 0 {
			if flags&windows.OBJECT_INHERIT_ACE != 0 {
				fileGrant |= m
			}
			if flags&windows.CONTAINER_INHERIT_ACE != 0 {
				directoryGrant |= m
			}
		}
	}
	return !directory || fileGrant&required == required && directoryGrant&required == required
}

// There is no portable user-mode Windows directory fsync guarantee. The
// file is flushed and exact visible identity verified separately; report
// this as a known-visible receipt with unresolved directory durability.
func syncBackupRoot(*os.Root) error { return ErrDurability }
