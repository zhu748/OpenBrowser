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

// Rename's LinkError carries the exact requested operation and paths. Only
// the observed Windows native ERROR_ACCESS_DENIED is an accepted denial;
// unrelated permission/sharing/path errors must fail the fixture.
func expectedOpenWorkspaceRenameDenied(err error, from, to string) bool {
	var link *os.LinkError
	return errors.As(err, &link) && link.Op == "rename" && link.Old == from && link.New == to && errors.Is(link.Err, windows.ERROR_ACCESS_DENIED)
}

func TestWorkspaceNativeRenameDenialClassification(t *testing.T) {
	from, to := "workspace", "workspace-old"
	denied := &os.LinkError{Op: "rename", Old: from, New: to, Err: windows.ERROR_ACCESS_DENIED}
	if !expectedOpenWorkspaceRenameDenied(denied, from, to) {
		t.Fatal("exact native access denial not recognized")
	}
	for _, err := range []error{
		windows.ERROR_ACCESS_DENIED,
		&os.LinkError{Op: "rename", Old: from, New: to, Err: windows.ERROR_SHARING_VIOLATION},
		&os.LinkError{Op: "rename", Old: from, New: to, Err: windows.ERROR_FILE_NOT_FOUND},
		&os.LinkError{Op: "link", Old: from, New: to, Err: windows.ERROR_ACCESS_DENIED},
		&os.LinkError{Op: "rename", Old: from, New: "other", Err: windows.ERROR_ACCESS_DENIED},
	} {
		if expectedOpenWorkspaceRenameDenied(err, from, to) {
			t.Fatal("unrelated native error accepted", err)
		}
	}
}
