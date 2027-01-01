//go:build windows

package workspacecatalog

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"unsafe"

	"golang.org/x/sys/windows"
)

func privateFixture(t *testing.T) string {
	t.Helper()
	root := filepath.Join(t.TempDir(), "private-parent")
	u, e := windows.GetCurrentProcessToken().GetTokenUser()
	if e != nil || u == nil || u.User.Sid == nil {
		t.Fatal("fixture user SID unavailable", e)
	}
	sddl := "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;" + u.User.Sid.String() + ")"
	sd, e := windows.SecurityDescriptorFromString(sddl)
	if e != nil {
		t.Fatal(e)
	}
	ptr, e := windows.UTF16PtrFromString(root)
	if e != nil {
		t.Fatal(e)
	}
	sa := windows.SecurityAttributes{Length: uint32(unsafe.Sizeof(windows.SecurityAttributes{})), SecurityDescriptor: sd}
	if e = windows.CreateDirectory(ptr, &sa); e != nil {
		t.Fatal(e)
	}
	runtime.KeepAlive(sd)
	dir := filepath.Join(root, "workspace")
	if e = os.Mkdir(dir, 0700); e != nil {
		t.Fatal(e)
	}
	return dir
}

func TestWorkspaceCatalogRejectsAccessibleWindowsFixture(t *testing.T) {
	for _, dirACL := range []bool{false, true} {
		dir := privateFixture(t)
		c := mustOpen(t, dir)
		if e := c.Close(); e != nil {
			t.Fatal(e)
		}
		before := fixtureBytes(t, dir)
		path := filepath.Join(dir, stateName)
		flags := ""
		if dirACL {
			path = dir
			flags = "OICI"
		}
		u, e := windows.GetCurrentProcessToken().GetTokenUser()
		if e != nil || u == nil || u.User.Sid == nil {
			t.Fatal("fixture SID unavailable", e)
		}
		sddl := "D:P(A;" + flags + ";FA;;;SY)(A;" + flags + ";FA;;;BA)(A;" + flags + ";FA;;;" + u.User.Sid.String() + ")(A;" + flags + ";FR;;;WD)"
		sd, e := windows.SecurityDescriptorFromString(sddl)
		if e != nil {
			t.Fatal(e)
		}
		acl, _, e := sd.DACL()
		if e != nil {
			t.Fatal(e)
		}
		e = windows.SetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, acl, nil)
		runtime.KeepAlive(sd)
		if e != nil {
			t.Fatal(e)
		}
		if other, e := Open(dir); other != nil || !errors.Is(e, ErrCorrupt) {
			if other != nil {
				_ = other.Close()
			}
			t.Fatal("accessible fixture was admitted", dirACL, e)
		}
		if !bytes.Equal(before, fixtureBytes(t, dir)) {
			t.Fatal("refused fixture bytes changed")
		}
	}
}
