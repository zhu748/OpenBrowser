//go:build windows

package legacymigration

import (
	"path/filepath"
	"runtime"
	"testing"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Create only the new synthetic destination's private ACL; the runner temp
// parent and existing directories are not modified. This exercises the same
// private ACLe requirement a production caller must meet.
func privateDir(t *testing.T) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "private-backup-fixture")
	u, e := windows.GetCurrentProcessToken().GetTokenUser()
	if e != nil || u == nil || u.User.Sid == nil {
		t.Fatal("fixture user SID unavailable", e)
	}
	sddl := "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;" + u.User.Sid.String() + ")"
	sd, e := windows.SecurityDescriptorFromString(sddl)
	if e != nil {
		t.Fatal(e)
	}
	ptr, e := windows.UTF16PtrFromString(p)
	if e != nil {
		t.Fatal(e)
	}
	sa := windows.SecurityAttributes{Length: uint32(unsafe.Sizeof(windows.SecurityAttributes{})), SecurityDescriptor: sd}
	if e = windows.CreateDirectory(ptr, &sa); e != nil {
		t.Fatal(e)
	}
	runtime.KeepAlive(sd)
	return p
}
