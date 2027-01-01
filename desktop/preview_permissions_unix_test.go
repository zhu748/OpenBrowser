//go:build linux

package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestPreviewRejectsWritableSharedRoot(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", dir)
	path := filepath.Join(dir, "OpenBrowser-Migration-Preview")
	if e := os.Mkdir(path, 0700); e != nil {
		t.Fatal(e)
	}
	if e := os.Chmod(path, 0777); e != nil {
		t.Fatal(e)
	}
	if _, e := previewDataRoot(); e == nil {
		t.Fatal("unsafe root accepted")
	}
	if e := os.Chmod(path, 0700); e != nil {
		t.Fatal(e)
	}
	if e := os.Chmod(dir, 0777); e != nil {
		t.Fatal(e)
	}
	if _, e := previewDataRoot(); e == nil {
		t.Fatal("unsafe parent accepted")
	}
	if e := os.Chmod(dir, 0700); e != nil {
		t.Fatal(e)
	}
	if _, e := previewDataRoot(); e != nil {
		t.Fatal(e)
	}
}
