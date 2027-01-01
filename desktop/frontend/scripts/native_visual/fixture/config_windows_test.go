//go:build windows

package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/windows"
)

func TestWindowsFixturePrivateFromBroadParent(t *testing.T) {
	trusted, err := fixtureTrustedSIDs()
	if err != nil {
		t.Fatal(err)
	}
	var broad strings.Builder
	broad.WriteString("D:P(A;OICI;FA;;;WD)")
	for sid := range trusted {
		broad.WriteString("(A;OICI;FA;;;" + sid + ")")
	}
	parent := filepath.Join(t.TempDir(), "broad-synthetic-parent")
	if err = createFixtureDirectory(parent, broad.String()); err != nil {
		t.Fatal(err)
	}
	// This broad ACL is confined to a synthetic fixture; never rewrite a real parent.
	before, err := windows.GetNamedSecurityInfo(parent, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil || before == nil {
		t.Fatal("missing synthetic parent security descriptor", err)
	}
	config := filepath.Join(parent, "config")
	if err = seed(config, "dark"); err != nil {
		t.Fatal(err)
	}
	if err = verifyFixtureDirectory(config, trusted, true); err != nil {
		t.Fatal(err)
	}
	preview := filepath.Join(config, "OpenBrowser-Migration-Preview")
	if err = verifyFixtureDirectory(preview, trusted, false); err != nil {
		t.Fatal(err)
	}
	child := filepath.Join(preview, "settings")
	if err = verifyFixtureDirectory(child, trusted, false); err != nil {
		t.Fatal(err)
	}
	after, err := windows.GetNamedSecurityInfo(parent, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil || after == nil || before.String() != after.String() {
		t.Fatal("synthetic parent ACL changed", err)
	}
}

func TestWindowsFixtureRefusesExistingWithoutACLRewrite(t *testing.T) {
	trusted, err := fixtureTrustedSIDs()
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "existing-config")
	if err = createFixtureDirectory(path, "D:P(A;OICI;FA;;;WD)"); err != nil {
		t.Fatal(err)
	}
	before, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil || before == nil {
		t.Fatal("missing existing security descriptor", err)
	}
	if err = seed(path, "light"); err == nil {
		t.Fatal("existing directory reused")
	}
	after, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil || after == nil || before.String() != after.String() {
		t.Fatal("existing ACL changed", err)
	}
	if err = verifyFixtureDirectory(path, trusted, true); err == nil {
		t.Fatal("broad ACL accepted")
	}
	if rows, err := os.ReadDir(path); err != nil || len(rows) != 0 {
		t.Fatal("existing directory changed", err)
	}
}
