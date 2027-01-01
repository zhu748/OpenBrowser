package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

type versionFixture struct {
	installFixture
	installed map[kernels.InstallRef]kernels.Installed
}

func (s *versionFixture) Verify(_ context.Context, ref kernels.InstallRef) (kernels.Installed, error) {
	v, ok := s.installed[ref]
	if !ok {
		return kernels.Installed{}, errors.New("unknown fixture generation")
	}
	return v, nil
}
func TestVersionBindingReturnsOnlyPublicReceiptsAndExplicitRollback(t *testing.T) {
	db, e := profiledb.Open(filepath.Join(t.TempDir(), "profiles"))
	if e != nil {
		t.Fatal(e)
	}
	a := NewApp(catalogFixture{})
	a.profiles.store = db
	defer a.shutdown(context.Background())
	oldRef := kernels.InstallRef{Kernel: kernels.FingerprintChromium, SHA256: strings.Repeat("a", 64)}
	newRef := kernels.InstallRef{Kernel: kernels.FingerprintChromium, SHA256: strings.Repeat("b", 64)}
	a.tasks.store = &versionFixture{installed: map[kernels.InstallRef]kernels.Installed{oldRef: {Ref: oldRef, Tag: "158.0.0.1", PrereleaseKnown: true, Integrity: "verified"}, newRef: {Ref: newRef, Tag: "159.0.0.1", PrereleaseKnown: true, Integrity: "verified"}}}
	p, e := db.CreateProfile(profiledb.ProfileDraft{Name: "Synthetic", Family: profiledb.Chromium, Version: "158.0.0.1", KernelDigest: oldRef.SHA256})
	if e != nil {
		t.Fatal(e)
	}
	oldDir, e := db.PrepareDataDir(p.ID, p.Revision)
	if e != nil {
		t.Fatal(e)
	}
	if e = os.WriteFile(filepath.Join(oldDir, "state.txt"), []byte("old schema"), 0600); e != nil {
		t.Fatal(e)
	}
	update, e := a.UpdatePreviewProfileKernel(p.ID, p.Revision, string(newRef.Kernel), newRef.SHA256, false)
	if e != nil || update.State != "published" || update.After.KernelDigest != newRef.SHA256 {
		t.Fatalf("%+v %v", update, e)
	}
	raw, _ := json.Marshal(update)
	if strings.Contains(string(raw), p.DataDirID) || strings.Contains(string(raw), "dataDirId") || strings.Contains(string(raw), oldDir) {
		t.Fatal("private data directory escaped receipt")
	}
	fresh, e := db.GetProfile(p.ID)
	if e != nil {
		t.Fatal(e)
	}
	newDir, e := db.PrepareDataDir(p.ID, fresh.Revision)
	if e != nil || newDir == oldDir {
		t.Fatalf("new data dir %v", e)
	}
	if e = os.WriteFile(filepath.Join(newDir, "state.txt"), []byte("new schema"), 0600); e != nil {
		t.Fatal(e)
	}
	backups, e := a.ListPreviewBackups(p.ID)
	if e != nil || len(backups.Backups) != 1 || backups.Backups[0].ID != update.Backup.ID {
		t.Fatalf("%+v %v", backups, e)
	}
	stage, e := a.StagePreviewProfileRollback(p.ID, fresh.Revision, update.Backup.ID, string(oldRef.Kernel), oldRef.SHA256, false)
	if e != nil || stage.ID == "" {
		t.Fatalf("%+v %v", stage, e)
	}
	pending, _ := db.GetProfile(p.ID)
	if pending.DataDirID != fresh.DataDirID {
		t.Fatal("staging unexpectedly activated")
	}
	rollback, e := a.ApplyPreviewProfileRollback(p.ID, fresh.Revision, update.Backup.ID, stage.ID, string(oldRef.Kernel), oldRef.SHA256, false)
	if e != nil || rollback.State != "published" || rollback.After.KernelDigest != oldRef.SHA256 {
		t.Fatalf("%+v %v", rollback, e)
	}
	restored, e := db.GetProfile(p.ID)
	if e != nil {
		t.Fatal(e)
	}
	restoreDir, e := db.PrepareDataDir(p.ID, restored.Revision)
	if e != nil || restoreDir == oldDir || restoreDir == newDir {
		t.Fatalf("rollback reused data directory %v", e)
	}
	for path, want := range map[string]string{oldDir: "old schema", newDir: "new schema", restoreDir: "old schema"} {
		b, e := os.ReadFile(filepath.Join(path, "state.txt"))
		if e != nil || string(b) != want {
			t.Fatalf("state %s %v", b, e)
		}
	}
}
