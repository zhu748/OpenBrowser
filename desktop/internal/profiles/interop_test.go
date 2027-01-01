//go:build legacyinterop

package profiles

import (
	"bytes"
	"context"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestLegacyDesktopExportRoute(t *testing.T) {
	src := filepath.Join(t.TempDir(), "old-app-export.json")
	if out, e := exec.Command("node", "testdata/legacy-export.cjs", src).CombinedOutput(); e != nil {
		t.Fatalf("legacy export: %v: %s", e, out)
	}
	dir := t.TempDir()
	if s, e := ImportLegacyExport(context.Background(), src, dir, testKey()); e != nil || s.Count != 2 {
		t.Fatalf("native import: %v %v", s, e)
	}
	rs, e := ReadImported(dir, testKey())
	if e != nil || len(rs) != 2 {
		t.Fatal("read imported records", e)
	}
	if rs[0].ID != "p_chromium" || rs[0].Name != "Chromium 示例" || rs[1].Engine != "firefox" || !bytes.Contains(rs[0].Raw, []byte("saved-test-UA")) || !bytes.Contains(rs[0].Raw, []byte("测试项目")) {
		t.Fatal("legacy DTO not preserved")
	}
}
