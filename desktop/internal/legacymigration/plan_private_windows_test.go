//go:build windows

package legacymigration

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"runtime"
	"testing"

	"golang.org/x/sys/windows"
)

// Change only the synthetic fixture's ACL. The private-mode bits reported by
// Go on Windows do not establish that a different account cannot access it.
func allowEveryoneReadInTest(t *testing.T, path string, dir bool) {
	t.Helper()
	u, e := windows.GetCurrentProcessToken().GetTokenUser()
	if e != nil || u == nil || u.User.Sid == nil {
		t.Fatal("no synthetic fixture owner", e)
	}
	flags := ""
	if dir {
		flags = "OICI"
	}
	sddl := "D:P(A;" + flags + ";FA;;;" + u.User.Sid.String() + ")(A;" + flags + ";FA;;;SY)(A;" + flags + ";FA;;;BA)(A;" + flags + ";FR;;;WD)"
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
		t.Fatal("fixture ACL set failed", e)
	}
}

func TestPlannerRejectsWindowsAccessibleDirectoryOrPrivateFile(t *testing.T) {
	for _, directory := range []bool{true, false} {
		dest := fixtureSnapshot(t, func(*sql.DB) {})
		file := filepath.Join(dest, BackupFilename)
		before := read(t, file)
		path := file
		if directory {
			path = dest
		}
		allowEveryoneReadInTest(t, path, directory)
		p, e := PlanFromSnapshot(context.Background(), dest, true)
		if !errors.Is(e, ErrSnapshotRequired) || p.PlanSHA256 != "" {
			t.Fatalf("planner accepted nonprivate directory=%v: %v", directory, e)
		}
		if !bytes.Equal(before, read(t, file)) {
			t.Fatal("planner changed fixture bytes")
		}
	}
}
