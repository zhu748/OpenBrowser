package profilebackup

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

type fixture struct {
	db   *profiledb.Store
	s    *Store
	p    profiledb.Profile
	data string
}

func exampleDraft() profiledb.ProfileDraft {
	return profiledb.ProfileDraft{Name: "Synthetic profile", Family: profiledb.Chromium, Version: "142.0.7444.175", KernelDigest: strings.Repeat("a", 64)}
}
func makeFixture(t *testing.T) fixture {
	t.Helper()
	db, e := profiledb.Open(filepath.Join(t.TempDir(), "preview"))
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { _ = db.Close() })
	p, e := db.CreateProfile(exampleDraft())
	if e != nil {
		t.Fatal(e)
	}
	data, e := db.PrepareDataDir(p.ID, p.Revision)
	if e != nil {
		t.Fatal(e)
	}
	s, e := New(db)
	if e != nil {
		t.Fatal(e)
	}
	return fixture{db, s, p, data}
}
func put(t *testing.T, name string, b []byte) {
	t.Helper()
	if e := os.MkdirAll(filepath.Dir(name), 0700); e != nil {
		t.Fatal(e)
	}
	if e := os.WriteFile(name, b, 0600); e != nil {
		t.Fatal(e)
	}
}
func checkText(t *testing.T, name, want string) {
	t.Helper()
	b, e := os.ReadFile(name)
	if e != nil || string(b) != want {
		t.Fatalf("unexpected synthetic data: %q %v", b, e)
	}
}
func dirEmpty(t *testing.T, s *Store, d string) {
	t.Helper()
	entries, e := os.ReadDir(filepath.Join(s.dir, d))
	if e != nil || len(entries) != 0 {
		t.Fatal(entries, e)
	}
}
func TestSnapshotStageRestoreDoesNotChangeProfile(t *testing.T) {
	f := makeFixture(t)
	ctx := context.Background()
	put(t, filepath.Join(f.data, "Default", "sample"), []byte("original\x00bytes"))
	put(t, filepath.Join(f.data, "config.json"), []byte("old version"))
	if err := os.Mkdir(filepath.Join(f.data, "empty"), 0700); err != nil {
		t.Fatal(err)
	}
	m, e := f.s.Create(ctx, f.p.ID, f.p.Revision)
	if e != nil {
		t.Fatal(e)
	}
	if m.Version != f.p.Version || m.KernelDigest != f.p.KernelDigest || m.ProfileID != f.p.ID || m.DataDirID != f.p.DataDirID || m.Revision != f.p.Revision || m.Entries != 4 {
		t.Fatal(m)
	}
	verified, e := f.s.Verify(ctx, m.ID)
	if e != nil || verified != m {
		t.Fatal(e, verified)
	}
	backup := filepath.Join(f.s.dir, snapshotDir, m.ID, "payload")
	if _, e = os.Lstat(filepath.Join(backup, leaseFile)); !errors.Is(e, os.ErrNotExist) {
		t.Fatal("copied live lease", e)
	}
	put(t, filepath.Join(f.data, "Default", "sample"), []byte("changed after update"))
	updated := f.p.ProfileDraft
	updated.Name = "Renamed synthetic profile"
	p, e := f.db.UpdateProfile(f.p.ID, f.p.Revision, updated)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = f.s.StageRestore(ctx, m.ID, p.ID, f.p.Revision); !errors.Is(e, profiledb.ErrStale) {
		t.Fatal("stale restore accepted", e)
	}
	restored, e := f.s.StageRestore(ctx, m.ID, p.ID, p.Revision)
	if e != nil {
		t.Fatal(e)
	}
	if restored.Backup != m || restored.TargetRevision != p.Revision {
		t.Fatal(restored)
	}
	again, e := f.s.VerifyStaged(ctx, restored.ID)
	if e != nil || again != restored {
		t.Fatal(again, e)
	}
	checkText(t, filepath.Join(f.s.dir, restoreDir, restored.ID, "payload", "Default", "sample"), "original\x00bytes")
	checkText(t, filepath.Join(f.data, "Default", "sample"), "changed after update")
	actual, e := f.db.GetProfile(p.ID)
	if e != nil || actual != p {
		t.Fatal("mutated pin", actual, e)
	}
	// Both snapshots and stages survive a new Store instance without touching live data.
	newS, e := New(f.db)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = newS.Verify(ctx, m.ID); e != nil {
		t.Fatal(e)
	}
	if _, e = newS.VerifyStaged(ctx, restored.ID); e != nil {
		t.Fatal(e)
	}
	other, e := f.db.CreateProfile(exampleDraft())
	if e != nil {
		t.Fatal(e)
	}
	if _, e = f.s.StageRestore(ctx, m.ID, other.ID, other.Revision); !errors.Is(e, ErrInvalid) {
		t.Fatal("cross-profile restore accepted", e)
	}
}
func TestSharedStoppedLeaseAndRecoveryMarker(t *testing.T) {
	f := makeFixture(t)
	ctx := context.Background()
	lock, e := processes.AcquireStoppedDataLease(f.db.DataRoot(), f.data)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = f.s.Create(ctx, f.p.ID, f.p.Revision); e == nil {
		t.Fatal("copied while leased")
	}
	dirEmpty(t, f.s, snapshotDir)
	if e = lock.Close(); e != nil {
		t.Fatal(e)
	}
	put(t, filepath.Join(f.data, recoveryFile), []byte("unresolved launch"))
	if _, e = f.s.Create(ctx, f.p.ID, f.p.Revision); e == nil {
		t.Fatal("copied uncertain live data")
	}
	dirEmpty(t, f.s, snapshotDir)
}
func TestRejectWrongRevisionUnsafeEntriesAndSpace(t *testing.T) {
	f := makeFixture(t)
	ctx := context.Background()
	put(t, filepath.Join(f.data, "sample"), []byte("abc"))
	if _, e := f.s.Create(ctx, f.p.ID, f.p.Revision+1); !errors.Is(e, profiledb.ErrStale) {
		t.Fatal(e)
	}
	if _, e := f.s.Create(ctx, "../outside", 1); !errors.Is(e, ErrInvalid) {
		t.Fatal(e)
	}
	f.s.available = func(string) (int64, error) { return 0, nil }
	if _, e := f.s.Create(ctx, f.p.ID, f.p.Revision); !errors.Is(e, ErrCapacity) {
		t.Fatal(e)
	}
	f.s.available = freeBytes
	stopped, cancel := context.WithCancel(ctx)
	cancel()
	if _, e := f.s.Create(stopped, f.p.ID, f.p.Revision); !errors.Is(e, context.Canceled) {
		t.Fatal(e)
	}
	dirEmpty(t, f.s, snapshotDir)
}
func TestCorruptFilesAndMetadataNotRestorable(t *testing.T) {
	f := makeFixture(t)
	ctx := context.Background()
	put(t, filepath.Join(f.data, "sample"), []byte("original"))
	a, e := f.s.Create(ctx, f.p.ID, f.p.Revision)
	if e != nil {
		t.Fatal(e)
	}
	put(t, filepath.Join(f.s.dir, snapshotDir, a.ID, "payload", "sample"), []byte("modified"))
	if _, e = f.s.Verify(ctx, a.ID); !errors.Is(e, ErrIntegrity) {
		t.Fatal(e)
	}
	if _, e = f.s.StageRestore(ctx, a.ID, f.p.ID, f.p.Revision); !errors.Is(e, ErrIntegrity) {
		t.Fatal(e)
	}
	b, e := f.s.Create(ctx, f.p.ID, f.p.Revision)
	if e != nil {
		t.Fatal(e)
	}
	malicious := b
	malicious.KernelDigest = strings.Repeat("f", 64)
	raw, _ := json.Marshal(malicious)
	put(t, filepath.Join(f.s.dir, snapshotDir, b.ID, metadataFile), raw)
	if _, e = f.s.Verify(ctx, b.ID); !errors.Is(e, ErrIntegrity) {
		t.Fatal("metadata corruption accepted", e)
	}
	receipts, e := f.s.Inventory(ctx)
	if e != nil || len(receipts) != 2 {
		t.Fatal(e, receipts)
	}
	for _, v := range receipts {
		if v.ID == b.ID && v.Diagnostic == "" {
			t.Fatal("corrupt metadata not reported", v)
		}
	}

	dirEmpty(t, f.s, restoreDir)
}
func TestDurabilityUncertainReportsPublishedIdentity(t *testing.T) {
	f := makeFixture(t)
	ctx := context.Background()
	put(t, filepath.Join(f.data, "sample"), []byte("data"))
	f.s.commitSync = func(*os.Root, string) error { return errors.New("injected directory flush failure") }
	m, e := f.s.Create(ctx, f.p.ID, f.p.Revision)
	if !errors.Is(e, ErrDurabilityUncertain) || m.ID == "" {
		t.Fatal(e, m)
	}
	if _, e = f.s.Verify(ctx, m.ID); e != nil {
		t.Fatal(e)
	}
	r, e := f.s.StageRestore(ctx, m.ID, f.p.ID, f.p.Revision)
	if !errors.Is(e, ErrDurabilityUncertain) || r.ID == "" {
		t.Fatal(e, r)
	}
	if _, e = f.s.VerifyStaged(ctx, r.ID); e != nil {
		t.Fatal(e)
	}
	put(t, filepath.Join(f.s.dir, restoreDir, r.ID, "payload", "sample"), []byte("tampered"))
	if _, e = f.s.VerifyStaged(ctx, r.ID); !errors.Is(e, ErrIntegrity) {
		t.Fatal("corrupt staged copy accepted", e)
	}

}
func TestLinksAndHardlinksRejected(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("creating symlinks needs elevated/developer privileges")
	}
	f := makeFixture(t)
	ctx := context.Background()
	outside := filepath.Join(t.TempDir(), "secret")
	put(t, outside, []byte("outside"))
	sym := filepath.Join(f.data, "leak")
	if e := os.Symlink(outside, sym); e != nil {
		t.Fatal(e)
	}
	if _, e := f.s.Create(ctx, f.p.ID, f.p.Revision); !errors.Is(e, ErrUnsafe) {
		t.Fatal(e)
	}
	if e := os.Remove(sym); e != nil {
		t.Fatal(e)
	}
	if e := os.Link(outside, filepath.Join(f.data, "hard")); e != nil {
		t.Fatal(e)
	}
	if _, e := f.s.Create(ctx, f.p.ID, f.p.Revision); !errors.Is(e, ErrUnsafe) {
		t.Fatal("outside hardlink copied", e)
	}
	dirEmpty(t, f.s, snapshotDir)
}
func TestPortableNames(t *testing.T) {
	for _, p := range []string{"../x", "/root", "a/../b", "a\\b", "C:test", "a.", "a ", "NUL.json", "COM1", "folder/AUX", "a\x00b"} {
		if safePath(p) {
			t.Fatal(p)
		}
	}
	for _, p := range []string{"Default/Extensions/manifest.json", "缓存/配置", "Local State", "file.json"} {
		if !safePath(p) {
			t.Fatal(p)
		}
	}
}

func TestStoreQuotaIncludesOrphanedStaging(t *testing.T) {
	f := makeFixture(t)
	ctx := context.Background()
	put(t, filepath.Join(f.data, "sample"), []byte("data"))
	// A small test quota exercises the same aggregate accounting without large allocations.
	f.s.storageLimit = 128 << 10
	stale := filepath.Join(f.s.dir, snapshotDir, ".stage-synthetic-interruption", "large")
	put(t, stale, nil)
	put(t, stale, make([]byte, 120<<10))
	if _, e := f.s.Create(ctx, f.p.ID, f.p.Revision); !errors.Is(e, ErrCapacity) {
		t.Fatal(e)
	}
	if _, e := os.Stat(stale); e != nil {
		t.Fatal("interrupted stage was silently deleted", e)
	}
}
func TestPrivateSnapshotPermissions(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows mode bits do not represent ACLs")
	}
	f := makeFixture(t)
	ctx := context.Background()
	put(t, filepath.Join(f.data, "sample"), []byte("data"))
	m, e := f.s.Create(ctx, f.p.ID, f.p.Revision)
	if e != nil {
		t.Fatal(e)
	}
	p := filepath.Join(f.s.dir, snapshotDir, m.ID, "payload", "sample")
	if e = os.Chmod(p, 0644); e != nil {
		t.Fatal(e)
	}
	if _, e = f.s.Verify(ctx, m.ID); !errors.Is(e, ErrUnsafe) {
		t.Fatal("unprivate backup payload accepted", e)
	}
}

func TestReservedSupervisorWorkingDirectoryCannotEnterBackup(t *testing.T) {
	f := makeFixture(t)
	ctx := context.Background()
	// Simulate a retained scratch even if an external actor has removed the
	// marker. Ordinary backup/restore cannot traverse or adopt this subtree.
	residue := filepath.Join(f.data, ".openbrowser-supervisor-work-synthetic", "keep")
	put(t, residue, []byte("synthetic recovery residue"))
	if _, e := f.s.Create(ctx, f.p.ID, f.p.Revision); !errors.Is(e, ErrUnsafe) {
		t.Fatalf("backup accepted retained working directory: %v", e)
	}
	checkText(t, residue, "synthetic recovery residue")
	dirEmpty(t, f.s, snapshotDir)
	// The same bounded walker verifies backup payloads for import/restore.
	restorePayload := t.TempDir()
	put(t, filepath.Join(restorePayload, ".openbrowser-supervisor-work-synthetic", "keep"), []byte("synthetic restore residue"))
	root, e := os.OpenRoot(restorePayload)
	if e != nil {
		t.Fatal(e)
	}
	defer root.Close()
	if _, e = walk(ctx, root, nil, false); !errors.Is(e, ErrUnsafe) {
		t.Fatalf("restore walk accepted retained working directory: %v", e)
	}
}

func TestChromiumLockSymlinksSkippedOnBackupAndRejectedOnRestore(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("creating symlinks needs elevated/developer privileges")
	}
	f := makeFixture(t)
	ctx := context.Background()
	put(t, filepath.Join(f.data, "Default", "Cookies"), []byte("ck"))
	for name, target := range map[string]string{
		"SingletonLock":   "host-1234",
		"SingletonCookie": "987654321",
		"SingletonSocket": "/tmp/org.chromium.Chromium.abc/SingletonSocket",
	} {
		if e := os.Symlink(target, filepath.Join(f.data, name)); e != nil {
			t.Fatal(e)
		}
	}
	m, e := f.s.Create(ctx, f.p.ID, f.p.Revision)
	if e != nil {
		t.Fatalf("backup failed with top-level Chromium lock symlinks: %v", e)
	}
	// Lock symlinks must never be copied into the backup payload.
	if _, e := os.Lstat(filepath.Join(f.s.dir, snapshotDir, m.ID, "payload", "SingletonLock")); !errors.Is(e, os.ErrNotExist) {
		t.Fatalf("SingletonLock was copied into backup: %v", e)
	}
	// Restore walk (skipLease=false) still rejects SingletonLock symlinks.
	restorePayload := t.TempDir()
	if e := os.Symlink("host-1234", filepath.Join(restorePayload, "SingletonLock")); e != nil {
		t.Fatal(e)
	}
	root, e := os.OpenRoot(restorePayload)
	if e != nil {
		t.Fatal(e)
	}
	defer root.Close()
	if _, e := walk(ctx, root, nil, false); !errors.Is(e, ErrUnsafe) {
		t.Fatalf("restore walk accepted SingletonLock symlink: %v", e)
	}
	// Nested SingletonLock symlink under Default/ must also be rejected.
	if e := os.Symlink("host-1234", filepath.Join(f.data, "Default", "SingletonLock")); e != nil {
		t.Fatal(e)
	}
	if _, e := f.s.Create(ctx, f.p.ID, f.p.Revision); !errors.Is(e, ErrUnsafe) {
		t.Fatalf("backup accepted nested SingletonLock symlink: %v", e)
	}
}
