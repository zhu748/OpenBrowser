package workspacecatalog

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// A separately executing test process must also refuse a lifetime lock.
// The child accepts only this test's synthetic temp-tree layout.
func TestWorkspaceCatalogCrossProcessLock(t *testing.T) {
	const envKey = "OPENBROWSER_SYNTHETIC_WORKSPACE_LOCK_CHILD"
	if dir := os.Getenv(envKey); dir != "" {
		relative, e := filepath.Rel(os.TempDir(), dir)
		if e != nil || !filepath.IsAbs(dir) || filepath.Base(dir) != "workspace" || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) ||
			!strings.HasPrefix(relative, "TestWorkspaceCatalogCrossProcessLock") {
			t.Fatal("unexpected synthetic fixture path")
		}
		other, e := Open(dir)
		if other != nil {
			_ = other.Close()
			t.Fatal("separate process acquired held lock")
		}
		if !errors.Is(e, ErrBusy) {
			t.Fatal("separate process did not observe busy", e)
		}
		return
	}
	dir := privateFixture(t)
	c := mustOpen(t, dir)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestWorkspaceCatalogCrossProcessLock$", "-test.count=1")
	cmd.Env = append(os.Environ(), envKey+"="+dir)
	if out, e := cmd.CombinedOutput(); e != nil {
		t.Fatalf("child lock refusal failed: %v %s", e, out)
	}
	assertEmpty(t, c, idA)
}
