//go:build windows

package kernels

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// Real Windows acceptance, not an inferred cross-compile guarantee. The
// root-relative source handle must survive rename without descendant locks.
func TestWindowsStageRenameExactHandleNoReplace(t *testing.T) {
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	for _, name := range []string{"versions", "unrelated"} {
		if err := root.Mkdir(name, 0700); err != nil {
			t.Fatal(err)
		}
	}
	versions, err := root.OpenRoot("versions")
	if err != nil {
		t.Fatal(err)
	}
	defer versions.Close()
	if err := versions.Mkdir(".stage-test", 0700); err != nil {
		t.Fatal(err)
	}
	if err := versions.Mkdir("existing", 0700); err != nil {
		t.Fatal(err)
	}
	existing, err := versions.Lstat("existing")
	if err != nil {
		t.Fatal(err)
	}
	stage, err := versions.OpenRoot(".stage-test")
	if err != nil {
		t.Fatal(err)
	}
	if err := stage.Mkdir("payload", 0700); err != nil {
		t.Fatal(err)
	}
	if err := stage.WriteFile("install.json", []byte("synthetic manifest"), 0600); err != nil {
		t.Fatal(err)
	}
	stageIdentity, err := stage.Stat(".")
	if err != nil {
		t.Fatal(err)
	}
	parent, err := versions.Open(".")
	if err != nil {
		t.Fatal(err)
	}
	defer parent.Close()
	handle, err := openStageRenameHandle(parent, ".stage-test", stageIdentity)
	if err != nil {
		t.Fatal(err)
	}
	defer handle.Close()
	if err := stage.Close(); err != nil {
		t.Fatal(err)
	}
	// An empty destination would otherwise be eligible for replacement by
	// general-purpose rename APIs. No-replace is part of the native call.
	if err := renameStageHandleWithoutReplace(parent, handle, "existing"); err == nil {
		t.Fatal("native no-replace rename overwrote existing destination")
	}
	if current, err := versions.Lstat("existing"); err != nil || !sameDirectory(existing, current) {
		t.Fatal("existing destination changed", err)
	}
	if current, err := versions.Lstat(".stage-test"); err != nil || !sameDirectory(stageIdentity, current) {
		t.Fatal("source changed after refused rename", err)
	}
	if err := renameStageHandleWithoutReplace(parent, handle, "published"); err != nil {
		t.Fatalf("root-relative directory rename with sole exact source handle: %v", err)
	}
	if _, err := versions.Lstat(".stage-test"); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("old stage still visible", err)
	}
	after, err := versions.OpenRoot("published")
	if err != nil {
		t.Fatal(err)
	}
	defer after.Close()
	if e := exactDirectory(versions, "published", after, stageIdentity); e != nil {
		t.Fatal(e)
	}
	if held, err := handle.Stat(); err != nil || !sameDirectory(held, stageIdentity) {
		t.Fatal("source identity lost through rename", err)
	}
	if b, err := after.ReadFile("install.json"); err != nil || string(b) != "synthetic manifest" {
		t.Fatal("published fixture bytes changed", err)
	}
}

func TestWindowsKernelInstallPublicationReopensExactStage(t *testing.T) {
	v, good, _ := pinnedFixturePackage(t)
	s := stageFixture(t, v, good)
	receipt, err := s.Install(context.Background(), v, nil)
	if err != nil || receipt.Integrity != "verified" {
		t.Fatalf("native verified install did not publish: %+v %v", receipt, err)
	}
	assertNoStaging(t, s, &receipt.Ref)
	verified, err := s.Verify(context.Background(), receipt.Ref)
	if err != nil || verified.TreeSHA256 != receipt.TreeSHA256 || verified.Integrity != "verified" {
		t.Fatal("published generation no longer verifies", err)
	}
	name, err := refName(receipt.Ref)
	if err != nil {
		t.Fatal(err)
	}
	if b, err := os.ReadFile(filepath.Join(s.dir, "versions", name, "payload", "release-info")); err != nil || string(b) != "trusted" {
		t.Fatal("exact synthetic payload not published", err)
	}
}
