//go:build windows

package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	errPreviewWindowsParent = errors.New("unsafe or unavailable Windows preview data parent permissions")
	errPreviewWindowsRoot   = errors.New("unsafe or unavailable Windows preview data directory permissions")
)

const (
	winPreviewLeaf = "OpenBrowser-Migration-Preview"
	// Directory-specific FILE_DELETE_CHILD (not exported by x/sys).
	winFileDeleteChild uint32 = 0x00000040
	winFileAllAccess   uint32 = windows.STANDARD_RIGHTS_REQUIRED | windows.SYNCHRONIZE | 0x1ff
	winReadTraverse    uint32 = windows.FILE_GENERIC_READ | windows.FILE_GENERIC_EXECUTE
	winSecurityRead    uint32 = windows.READ_CONTROL | windows.FILE_READ_ATTRIBUTES
)

type previewDirectoryHandle struct {
	file     *os.File
	identity os.FileInfo
}

func (d *previewDirectoryHandle) close() {
	if d != nil && d.file != nil {
		_ = d.file.Close()
	}
}
func (d *previewDirectoryHandle) handle() windows.Handle { return windows.Handle(d.file.Fd()) }

// Only local DOS-drive directories on ACL-capable volumes. A redirected
// remote share or final junction is never treated as an isolated local root.
func localWindowsDirectoryPath(path string) bool {
	if !filepath.IsAbs(path) {
		return false
	}
	v := filepath.VolumeName(path)
	if len(v) != 2 || v[1] != ':' || !((v[0] >= 'A' && v[0] <= 'Z') || (v[0] >= 'a' && v[0] <= 'z')) {
		return false
	}
	disk, e := windows.UTF16PtrFromString(v + `\`)
	if e != nil {
		return false
	}
	d := windows.GetDriveType(disk)
	return d == windows.DRIVE_FIXED || d == windows.DRIVE_REMOVABLE
}

func openPreviewDirectory(path string, desired uint32) (*previewDirectoryHandle, error) {
	if !localWindowsDirectoryPath(path) {
		return nil, errPreviewWindowsRoot
	}
	// Extended local path supports long names without interpreting a
	// renderer path or following a reparse point at the final component.
	p, e := windows.UTF16PtrFromString(`\\?\` + filepath.Clean(path))
	if e != nil {
		return nil, errPreviewWindowsRoot
	}
	h, e := windows.CreateFile(p, desired, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil, windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if e != nil {
		return nil, errPreviewWindowsRoot
	}
	fail := func() (*previewDirectoryHandle, error) { _ = windows.CloseHandle(h); return nil, errPreviewWindowsRoot }
	var by windows.ByHandleFileInformation
	if e = windows.GetFileInformationByHandle(h, &by); e != nil || by.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 ||
		by.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 || (by.FileIndexHigh == 0 && by.FileIndexLow == 0) {
		return fail()
	}
	var flags uint32
	if e = windows.GetVolumeInformationByHandle(h, nil, 0, nil, nil, &flags, nil, 0); e != nil || flags&windows.FILE_PERSISTENT_ACLS == 0 {
		return fail()
	}
	f := os.NewFile(uintptr(h), "preview-directory")
	if f == nil {
		return fail()
	}
	i, e := f.Stat()
	if e != nil || !i.IsDir() || i.Mode()&os.ModeSymlink != 0 {
		_ = f.Close()
		return nil, errPreviewWindowsRoot
	}
	return &previewDirectoryHandle{file: f, identity: i}, nil
}
func (d *previewDirectoryHandle) visibleAt(path string) bool {
	other, e := openPreviewDirectory(path, winSecurityRead)
	if e != nil {
		return false
	}
	defer other.close()
	return os.SameFile(d.identity, other.identity)
}

// Derive the canonical local DOS path from the already-open handle, not by
// following an unverified final pathname. Both original and canonical names
// are rechecked against that same directory identity.
func (d *previewDirectoryHandle) canonicalPath() (string, bool) {
	buf := make([]uint16, 32768)
	n, e := windows.GetFinalPathNameByHandle(d.handle(), &buf[0], uint32(len(buf)), 0)
	if e != nil || n == 0 || n >= uint32(len(buf)) {
		return "", false
	}
	path := windows.UTF16ToString(buf[:n])
	if !strings.HasPrefix(path, `\\?\`) {
		return "", false
	}
	path = filepath.Clean(strings.TrimPrefix(path, `\\?\`))
	if !localWindowsDirectoryPath(path) || filepath.Dir(path) == path {
		return "", false
	}
	return path, true
}

func currentPreviewSID() (*windows.SID, bool) {
	user, e := windows.GetCurrentProcessToken().GetTokenUser()
	if e != nil || user == nil || user.User.Sid == nil || !user.User.Sid.IsValid() {
		return nil, false
	}
	sid, e := user.User.Sid.Copy()
	return sid, e == nil && sid != nil && sid.IsValid()
}
func trustedPreviewSID(sid, user *windows.SID) bool {
	return sid != nil && sid.IsValid() && (sid.Equals(user) || sid.IsWellKnown(windows.WinLocalSystemSid) || sid.IsWellKnown(windows.WinBuiltinAdministratorsSid))
}

// Map normal generic directory rights to their concrete file rights. Do not
// accept MAXIMUM_ALLOWED, reserved or unknown rights in a DACL ACE; unknown
// semantics cannot be established safe for this data path.
func previewAccessMask(mask uint32) (uint32, bool) {
	const generic uint32 = windows.GENERIC_READ | windows.GENERIC_WRITE | windows.GENERIC_EXECUTE | windows.GENERIC_ALL
	const known uint32 = generic | winFileAllAccess | windows.ACCESS_SYSTEM_SECURITY
	if mask & ^known != 0 {
		return 0, false
	}
	result := mask & ^generic
	if mask&windows.GENERIC_READ != 0 {
		result |= windows.FILE_GENERIC_READ
	}
	if mask&windows.GENERIC_WRITE != 0 {
		result |= windows.FILE_GENERIC_WRITE
	}
	if mask&windows.GENERIC_EXECUTE != 0 {
		result |= windows.FILE_GENERIC_EXECUTE
	}
	if mask&windows.GENERIC_ALL != 0 {
		result |= winFileAllAccess
	}
	return result, true
}

// The kernel supplies the self-relative SECURITY_DESCRIPTOR, and we only
// accept ordinary allow/deny ACEs with a fully valid SID wholly inside the
// declared ACE. Object/callback/conditional/unknown semantics fail closed.
func previewACE(acl *windows.ACL, index uint32) (aceType, flags uint8, mask uint32, sid *windows.SID, ok bool) {
	var a *windows.ACCESS_ALLOWED_ACE
	if e := windows.GetAce(acl, index, &a); e != nil || a == nil {
		return
	}
	if a.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE && a.Header.AceType != windows.ACCESS_DENIED_ACE_TYPE {
		return
	}
	if a.Header.AceFlags & ^uint8(windows.VALID_INHERIT_FLAGS) != 0 {
		return
	}
	offset := int(unsafe.Offsetof(a.SidStart))
	// SID structure: revision (1), sub-authority count (1), authority (6),
	// then count 32-bit sub-authorities. Validate bounds before WinAPI SID
	// helpers, never form a pointer to trailing unrecognized ACE content.
	if int(a.Header.AceSize) < offset+8 {
		return
	}
	head := unsafe.Slice((*byte)(unsafe.Pointer(&a.SidStart)), 8)
	length := 8 + 4*int(head[1])
	if head[0] != 1 || head[1] > 15 || int(a.Header.AceSize) != offset+length {
		return
	}
	sid = (*windows.SID)(unsafe.Pointer(&a.SidStart))
	if !sid.IsValid() || sid.Len() != length {
		return 0, 0, 0, nil, false
	}
	mask, ok = previewAccessMask(uint32(a.Mask))
	if !ok {
		return 0, 0, 0, nil, false
	}
	return a.Header.AceType, a.Header.AceFlags, mask, sid, true
}

func previewDescriptorAllowed(sd *windows.SECURITY_DESCRIPTOR, user *windows.SID, parent bool) bool {
	if sd == nil || !sd.IsValid() || user == nil || !user.IsValid() {
		return false
	}
	owner, _, e := sd.Owner()
	if e != nil || !trustedPreviewSID(owner, user) {
		return false
	}
	acl, _, e := sd.DACL()
	if e != nil || acl == nil || acl.AceCount == 0 {
		return false
	}
	var fileInheritance, directoryInheritance uint32
	// Downstream catalogs inherit this root's ACL rather than a token
	// default DACL. Require meaningful trusted allows for both descendant
	// files and containers, propagated beyond one generation.
	inheritableRights := func(flags uint8, mask uint32) {
		if flags&windows.NO_PROPAGATE_INHERIT_ACE != 0 {
			return
		}
		if flags&windows.OBJECT_INHERIT_ACE != 0 {
			fileInheritance |= mask
		}
		if flags&windows.CONTAINER_INHERIT_ACE != 0 {
			directoryInheritance |= mask
		}
	}
	for i := uint16(0); i < acl.AceCount; i++ {
		t, flags, mask, sid, ok := previewACE(acl, uint32(i))
		if !ok {
			return false
		}
		// Denies can only remove rights. We intentionally never offset an
		// unsafe allow with a deny or assume complex ACE ordering is safe.
		if t == windows.ACCESS_DENIED_ACE_TYPE {
			continue
		}
		if trustedPreviewSID(sid, user) {
			inheritableRights(flags, mask)
			continue
		}
		inheritOnly := flags&windows.INHERIT_ONLY_ACE != 0
		if inheritOnly && (flags&(windows.OBJECT_INHERIT_ACE|windows.CONTAINER_INHERIT_ACE) != 0) && sid.IsWellKnown(windows.WinCreatorOwnerSid) {
			// CREATOR OWNER maps to the trusted creator of a descendant,
			// not a grant to a third party on the current directory.
			inheritableRights(flags, mask)
			continue
		}
		if parent {
			// Enterprise profiles may have inherited read/traverse for
			// other principals; no create/write/delete/child-delete/DACL
			// or owner changes. Inherit-only grants do not affect this
			// parent; the actual dedicated child is checked separately.
			if inheritOnly {
				continue
			}
			if mask & ^winReadTraverse != 0 {
				return false
			}
		} else {
			// Dedicated metadata and credential-adjacent data may not
			// inherit a broad reader/writer. Even inherit-only grants
			// would become effective on children. SYNCHRONIZE alone is
			// harmless and confers neither content nor ACL access.
			if mask & ^uint32(windows.SYNCHRONIZE) != 0 {
				return false
			}
		}
	}
	if !parent {
		// A root with only non-inheritable or one-generation ACL entries
		// is not an established safe inheritance boundary. Standard
		// User/System/Admin OI/CI Modify/Full-Control grants qualify.
		required := uint32(windows.FILE_GENERIC_READ | windows.FILE_GENERIC_WRITE | windows.FILE_GENERIC_EXECUTE)
		if fileInheritance&required != required || directoryInheritance&required != required {
			return false
		}
	}
	return true
}

func (d *previewDirectoryHandle) permissionsAllowed(user *windows.SID, parent bool) bool {
	sd, e := windows.GetSecurityInfo(d.handle(), windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	return e == nil && previewDescriptorAllowed(sd, user, parent)
}

// preparePreviewRoot holds checked directory identities for the entire
// creation/validation sequence. Existing ACLs are never rewritten. A missing
// dedicated directory inherits ACLs from its validated, pinned parent;
// if that inheritance is too broad, fail before creating any catalog data.
func preparePreviewRoot(configDir string) (string, error) {
	configDir = filepath.Clean(configDir)
	if !localWindowsDirectoryPath(configDir) {
		return "", errPreviewWindowsParent
	}
	user, ok := currentPreviewSID()
	if !ok {
		return "", errPreviewWindowsParent
	}
	parent, e := openPreviewDirectory(configDir, winSecurityRead)
	if e != nil {
		return "", errPreviewWindowsParent
	}
	defer parent.close()
	if !parent.permissionsAllowed(user, true) {
		return "", errPreviewWindowsParent
	}
	canonical, ok := parent.canonicalPath()
	if !ok || !parent.visibleAt(configDir) || !parent.visibleAt(canonical) {
		return "", errPreviewWindowsParent
	}
	parentRoot, e := os.OpenRoot(canonical)
	if e != nil {
		return "", errPreviewWindowsParent
	}
	defer parentRoot.Close()
	pinned, e := parentRoot.Stat(".")
	if e != nil || !os.SameFile(parent.identity, pinned) {
		return "", errPreviewWindowsParent
	}
	if !parent.permissionsAllowed(user, true) || !parent.visibleAt(canonical) {
		return "", errPreviewWindowsParent
	}
	// Root-relative Mkdir does not follow a substituted parent or rewrite
	// the ACL of any existing directory. Never set or repair real ACLs.
	if e = parentRoot.Mkdir(winPreviewLeaf, 0700); e != nil && !errors.Is(e, os.ErrExist) {
		return "", errPreviewWindowsRoot
	}
	info, e := parentRoot.Lstat(winPreviewLeaf)
	if e != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return "", errPreviewWindowsRoot
	}
	path := filepath.Join(canonical, winPreviewLeaf)
	child, e := openPreviewDirectory(path, winSecurityRead)
	if e != nil {
		return "", errPreviewWindowsRoot
	}
	defer child.close()
	if !os.SameFile(info, child.identity) || !child.permissionsAllowed(user, false) {
		return "", errPreviewWindowsRoot
	}
	// An actual read/write access check (no mutation) rejects a private
	// DACL that nevertheless prevents the current process using the root.
	usable, e := openPreviewDirectory(path, winSecurityRead|windows.FILE_GENERIC_READ|windows.FILE_GENERIC_WRITE|windows.FILE_TRAVERSE)
	if e != nil {
		return "", errPreviewWindowsRoot
	}
	defer usable.close()
	if !os.SameFile(child.identity, usable.identity) {
		return "", errPreviewWindowsRoot
	}
	// Re-check both DACLs and all visible paths/relative child identity
	// immediately before handing the canonical path to downstream stores.
	final, e := parentRoot.Lstat(winPreviewLeaf)
	if e != nil || !final.IsDir() || final.Mode()&os.ModeSymlink != 0 || !os.SameFile(child.identity, final) ||
		!child.permissionsAllowed(user, false) || !child.visibleAt(path) {
		return "", errPreviewWindowsRoot
	}
	if !parent.permissionsAllowed(user, true) || !parent.visibleAt(configDir) || !parent.visibleAt(canonical) {
		return "", errPreviewWindowsParent
	}
	return path, nil
}
