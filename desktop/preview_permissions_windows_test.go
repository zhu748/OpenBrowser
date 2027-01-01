//go:build windows

package main

import (
	"encoding/binary"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"golang.org/x/sys/windows"
)

// These tests never inspect the machine's actual roaming AppData or touch
// existing user ACLs. All handles/security descriptors belong to synthetic
// owned directories beneath t.TempDir. No administrator privileges needed.
func fixtureUserSID(t *testing.T) *windows.SID {
	t.Helper()
	u, ok := currentPreviewSID()
	if !ok {
		t.Fatal("test process SID unavailable")
	}
	return u
}
func privateFixtureDACL(t *testing.T, extra string) string {
	t.Helper()
	return "D:P(A;OICI;FA;;;" + fixtureUserSID(t).String() + ")(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICIIO;FA;;;CO)" + extra
}
func applyFixtureDACL(t *testing.T, path, sddl string) {
	t.Helper()
	sd, e := windows.SecurityDescriptorFromString(sddl)
	if e != nil {
		t.Fatalf("synthetic SDDL conversion failed: %v", e)
	}
	acl, _, e := sd.DACL()
	if e != nil {
		t.Fatalf("synthetic DACL unavailable: %v", e)
	}
	e = windows.SetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, acl, nil)
	runtime.KeepAlive(sd)
	if e != nil {
		t.Fatalf("synthetic ACL setup failed: %v", e)
	}
}
func aclText(t *testing.T, path string) string {
	t.Helper()
	h, e := openPreviewDirectory(path, winSecurityRead)
	if e != nil {
		t.Fatal("fixture directory unavailable")
	}
	defer h.close()
	sd, e := windows.GetSecurityInfo(h.handle(), windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if e != nil {
		t.Fatal("fixture ACL unavailable")
	}
	return sd.String()
}
func previewFixture(t *testing.T, extra string) string {
	t.Helper()
	p := t.TempDir()
	applyFixtureDACL(t, p, privateFixtureDACL(t, extra))
	return p
}
func havePrivateChild(t *testing.T, parent, extra string) string {
	t.Helper()
	c := filepath.Join(parent, winPreviewLeaf)
	if e := os.Mkdir(c, 0700); e != nil {
		t.Fatal("create synthetic preview directory failed")
	}
	applyFixtureDACL(t, c, privateFixtureDACL(t, extra))
	return c
}
func expectWindowsPermissionError(t *testing.T, root string, want error) {
	t.Helper()
	got, e := preparePreviewRoot(root)
	if !errors.Is(e, want) || got != "" {
		t.Fatalf("unsafe synthetic ACL accepted or wrong error: %v", e)
	}
	if strings.Contains(strings.ToLower(e.Error()), strings.ToLower(root)) {
		t.Fatal("unsafe path disclosed by error")
	}
}

func TestWindowsPreviewDefaultRoamingConfig(t *testing.T) {
	// Explicit synthetic fixture for the standard per-user roaming profile
	// ACL: current user, System, Admin and inheritable Creator Owner.
	base := previewFixture(t, "")
	p := filepath.Join(base, "Roaming")
	if e := os.Mkdir(p, 0700); e != nil {
		t.Fatal("create synthetic inherited roaming config")
	}
	// Do not explicitly rewrite its ACL: this is a native inherited
	// per-user fixture, beneath the standard synthetic private parent.
	h, e := openPreviewDirectory(p, winSecurityRead)
	if e != nil {
		t.Fatal(e)
	}
	sd, e := windows.GetSecurityInfo(h.handle(), windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	h.close()
	if e != nil {
		t.Fatal(e)
	}
	acl, _, e := sd.DACL()
	if e != nil || acl == nil {
		t.Fatal("missing inherited directory DACL")
	}
	var inherited bool
	for i := uint16(0); i < acl.AceCount; i++ {
		_, flags, _, _, ok := previewACE(acl, uint32(i))
		if !ok {
			t.Fatal("invalid native fixture ACE")
		}
		inherited = inherited || flags&windows.INHERITED_ACE != 0
	}
	if !inherited {
		t.Fatal("fixture did not use native inherited ACL")
	}
	t.Setenv("APPDATA", p)
	before := aclText(t, p)
	path, e := previewDataRoot()
	if e != nil {
		t.Fatalf("ordinary private roaming config denied: %v", e)
	}
	if filepath.Base(path) != winPreviewLeaf {
		t.Fatal("wrong dedicated preview root")
	}
	if before != aclText(t, p) {
		t.Fatal("parent ACL was rewritten")
	}
	first := aclText(t, path)
	path2, e := previewDataRoot()
	if e != nil || !strings.EqualFold(path, path2) {
		t.Fatalf("existing dedicated root denied: %v", e)
	}
	if first != aclText(t, path) {
		t.Fatal("existing preview ACL was rewritten")
	}
}

func TestWindowsPreviewEnterpriseParentReadAndPrivateChild(t *testing.T) {
	// Authenticated Users inherited generic read+execute is permitted on
	// the config parent. It is not permitted on the dedicated child.
	p := previewFixture(t, "(A;OICI;0x1200a9;;;AU)")
	c := havePrivateChild(t, p, "")
	parentACL, childACL := aclText(t, p), aclText(t, c)
	if path, e := preparePreviewRoot(p); e != nil || !strings.EqualFold(filepath.Base(path), winPreviewLeaf) {
		t.Fatalf("read-only parent ACL denied: %v", e)
	}
	if parentACL != aclText(t, p) || childACL != aclText(t, c) {
		t.Fatal("ACL rewritten")
	}
	// No protected child exists here, so inherited broad read fails closed
	// on the newly-created empty dedicated root, with no files written.
	other := previewFixture(t, "(A;OICI;FR;;;AU)")
	before := aclText(t, other)
	expectWindowsPermissionError(t, other, errPreviewWindowsRoot)
	entries, e := os.ReadDir(filepath.Join(other, winPreviewLeaf))
	if e != nil || len(entries) != 0 {
		t.Fatal("rejected newly-created directory contains data", e)
	}
	if aclText(t, other) != before {
		t.Fatal("parent ACL rewritten")
	}
}
func TestWindowsPreviewRejectsBroadParentWritesAndChildReads(t *testing.T) {
	for _, grant := range []string{
		"(A;;GW;;;AU)",         // generic write/create files
		"(A;;0x00000040;;;WD)", // FILE_DELETE_CHILD
		"(A;;0x00010000;;;AU)", // DELETE parent
		"(A;;0x00040000;;;WD)", // WRITE_DAC
		"(A;;0x00080000;;;WD)", // WRITE_OWNER
		"(A;;GA;;;WD)",         // generic all
	} {
		t.Run(grant, func(t *testing.T) {
			p := previewFixture(t, grant)
			before := aclText(t, p)
			expectWindowsPermissionError(t, p, errPreviewWindowsParent)
			if _, e := os.Lstat(filepath.Join(p, winPreviewLeaf)); !errors.Is(e, os.ErrNotExist) {
				t.Fatal("untrusted parent was modified")
			}
			if before != aclText(t, p) {
				t.Fatal("untrusted ACL rewritten")
			}
		})
	}
	for _, grant := range []string{"(A;;FR;;;WD)", "(A;;FW;;;AU)", "(A;OICIIO;FR;;;AU)", "(A;;0x00020000;;;WD)"} {
		t.Run("child"+grant, func(t *testing.T) {
			p := previewFixture(t, "")
			c := havePrivateChild(t, p, grant)
			before := aclText(t, c)
			expectWindowsPermissionError(t, p, errPreviewWindowsRoot)
			if before != aclText(t, c) {
				t.Fatal("untrusted child ACL rewritten")
			}
			entries, e := os.ReadDir(c)
			if e != nil || len(entries) != 0 {
				t.Fatal("untrusted child received data", e)
			}
		})
	}
}

func TestWindowsPreviewRejectsNullDACL(t *testing.T) {
	p := previewFixture(t, "")
	c := havePrivateChild(t, p, "")
	privateACL := privateFixtureDACL(t, "")
	// This test-only synthetic empty directory intentionally gets a NULL
	// DACL. Restore its original private test ACL before cleanup.
	e := windows.SetNamedSecurityInfo(c, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, nil, nil)
	if e != nil {
		t.Fatalf("set synthetic NULL DACL failed: %v", e)
	}
	defer applyFixtureDACL(t, c, privateACL)
	h, e := openPreviewDirectory(c, winSecurityRead)
	if e != nil {
		t.Fatal("synthetic NULL DACL open failed")
	}
	sd, e := windows.GetSecurityInfo(h.handle(), windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	h.close()
	if e != nil {
		t.Fatal("synthetic NULL DACL query failed")
	}
	acl, e2, e := sd.DACL()
	_ = e2
	if e != nil || acl != nil {
		t.Fatal("fixture did not get a NULL DACL")
	}
	expectWindowsPermissionError(t, p, errPreviewWindowsRoot)
}

func TestWindowsPreviewDescriptorOwnerAndUnknownACEPolicy(t *testing.T) {
	user := fixtureUserSID(t)
	parse := func(s string) *windows.SECURITY_DESCRIPTOR {
		t.Helper()
		sd, e := windows.SecurityDescriptorFromString(s)
		if e != nil {
			t.Fatalf("synthetic descriptor parse: %v", e)
		}
		return sd
	}
	private := privateFixtureDACL(t, "")
	if !previewDescriptorAllowed(parse("O:"+user.String()+private), user, false) {
		t.Fatal("trusted owner private policy rejected")
	}
	if !previewDescriptorAllowed(parse("O:SY"+private), user, false) || !previewDescriptorAllowed(parse("O:BA"+private), user, false) {
		t.Fatal("System or Administrator owner denied")
	}
	// Owner mismatch is tested on synthetic descriptors rather than changing
	// an actual directory owner, which would require privilege/elevation.
	if previewDescriptorAllowed(parse("O:S-1-5-21-111111111-222222222-333333333-1234"+private), user, false) {
		t.Fatal("untrusted owner accepted")
	}
	// Object-specific ACE cannot safely be interpreted as an ordinary grant.
	objectACE := "(OA;;GR;00000000-0000-0000-0000-000000000001;;AU)"
	unknown := parse("O:" + user.String() + private + objectACE)
	if previewDescriptorAllowed(unknown, user, true) || previewDescriptorAllowed(unknown, user, false) {
		t.Fatal("unknown ACE type accepted")
	}
	// A deny ACE is not a reason to cancel an unsafe broad allow in the
	// conservative policy. This also checks no reliance on ACE order.
	withDeny := parse("O:" + user.String() + "D:P(D;;FR;;;WD)(A;;FA;;;" + user.String() + ")(A;;FR;;;WD)")
	if previewDescriptorAllowed(withDeny, user, false) {
		t.Fatal("unsafe allow masked by deny")
	}
}
func TestWindowsPreviewVisibleIdentityReplacement(t *testing.T) {
	// Different directories (even equally private) are not interchangeable.
	p := previewFixture(t, "")
	other := previewFixture(t, "")
	identity, e := openPreviewDirectory(p, winSecurityRead)
	if e != nil {
		t.Fatal(e)
	}
	defer identity.close()
	if !identity.visibleAt(p) || identity.visibleAt(other) {
		t.Fatal("directory identity mismatch not detected")
	}
	moved := p + ".moved"
	if e = os.Rename(p, moved); e != nil {
		// Some hosts refuse renaming an opened directory altogether, which
		// prevents the attack. The different-identity check above still ran.
		t.Log("host denied rename of pinned synthetic directory")
		return
	}
	defer func() { _ = os.Remove(p); _ = os.Rename(moved, p) }()
	if e = os.Mkdir(p, 0700); e != nil {
		t.Fatal("synthetic replacement create failed")
	}
	applyFixtureDACL(t, p, privateFixtureDACL(t, ""))
	if identity.visibleAt(p) {
		t.Fatal("replaced visible directory retained old authorization")
	}
}

func createFixtureJunction(link, target string) error {
	if e := os.Mkdir(link, 0700); e != nil {
		return e
	}
	// Documented REPARSE_DATA_BUFFER MountPointReparseBuffer. No shell,
	// no symlink privilege, and both the link and target are test fixtures.
	sub, e := windows.UTF16FromString(`\??\` + target)
	if e != nil {
		return e
	}
	print, e := windows.UTF16FromString(target)
	if e != nil {
		return e
	}
	dataLength := 8 + 2*(len(sub)+len(print))
	if dataLength > 65535 {
		return errors.New("synthetic mount point too long")
	}
	b := make([]byte, 8+dataLength)
	binary.LittleEndian.PutUint32(b[0:4], windows.IO_REPARSE_TAG_MOUNT_POINT)
	binary.LittleEndian.PutUint16(b[4:6], uint16(dataLength))
	binary.LittleEndian.PutUint16(b[8:10], 0)
	binary.LittleEndian.PutUint16(b[10:12], uint16(2*(len(sub)-1)))
	binary.LittleEndian.PutUint16(b[12:14], uint16(2*len(sub)))
	binary.LittleEndian.PutUint16(b[14:16], uint16(2*(len(print)-1)))
	pos := 16
	for _, units := range [][]uint16{sub, print} {
		for _, unit := range units {
			binary.LittleEndian.PutUint16(b[pos:pos+2], unit)
			pos += 2
		}
	}
	lp, e := windows.UTF16PtrFromString(link)
	if e != nil {
		return e
	}
	h, e := windows.CreateFile(lp, windows.GENERIC_WRITE, 0, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT|windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if e != nil {
		return e
	}
	defer windows.CloseHandle(h)
	var n uint32
	return windows.DeviceIoControl(h, windows.FSCTL_SET_REPARSE_POINT, &b[0], uint32(len(b)), nil, 0, &n, nil)
}
func TestWindowsPreviewRefusesParentAndDedicatedJunction(t *testing.T) {
	p := previewFixture(t, "")
	target := previewFixture(t, "")
	marker := filepath.Join(target, "test-only-marker")
	if e := os.WriteFile(marker, []byte("preserve"), 0600); e != nil {
		t.Fatal(e)
	}
	link := filepath.Join(p, winPreviewLeaf)
	if e := createFixtureJunction(link, target); e != nil {
		if errors.Is(e, windows.ERROR_NOT_SUPPORTED) || errors.Is(e, windows.ERROR_PRIVILEGE_NOT_HELD) || errors.Is(e, windows.ERROR_INVALID_FUNCTION) {
			t.Skip("native filesystem/host disallows junction fixture")
		}
		t.Fatalf("synthetic junction create failed: %v", e)
	}
	defer os.Remove(link) // remove reparse point only, never its target
	expectWindowsPermissionError(t, p, errPreviewWindowsRoot)
	expectWindowsPermissionError(t, link, errPreviewWindowsParent)
	if b, e := os.ReadFile(marker); e != nil || string(b) != "preserve" {
		t.Fatal("junction target modified")
	}
}

func TestWindowsPreviewRequiresTrustedPropagatingACL(t *testing.T) {
	user := fixtureUserSID(t)
	tests := []struct{ name, flags string }{
		{"noninheritable", ""},
		{"files_only", "OI"},
		{"containers_only", "CI"},
		{"no_propagation", "OICINP"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			p := previewFixture(t, "")
			c := filepath.Join(p, winPreviewLeaf)
			if e := os.Mkdir(c, 0700); e != nil {
				t.Fatal(e)
			}
			dacl := "D:P(A;" + tt.flags + ";FA;;;" + user.String() + ")(A;" + tt.flags + ";FA;;;SY)(A;" + tt.flags + ";FA;;;BA)"
			applyFixtureDACL(t, c, dacl)
			before := aclText(t, c)
			expectWindowsPermissionError(t, p, errPreviewWindowsRoot)
			if before != aclText(t, c) {
				t.Fatal("non-propagating ACL rewritten")
			}
		})
	}
	// Separate trusted object/container ACEs are valid; requiring literally
	// one combined OICI ACE would reject equivalent private ACL semantics.
	split := "O:" + user.String() + "D:P(A;OI;FA;;;" + user.String() + ")(A;CI;FA;;;" + user.String() + ")"
	sd, e := windows.SecurityDescriptorFromString(split)
	if e != nil || !previewDescriptorAllowed(sd, user, false) {
		t.Fatal("equivalent split inheritance rejected", e)
	}
}
