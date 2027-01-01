package profilebackup

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
)

func TestStoppedSnapshotRejectsDirectoryAndLeaseReplacement(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("live Windows root handles may prevent synthetic directory rename")
	}
	for _, mode := range []string{"backup root", "snapshot collection", "backup lock inode", "source directory", "lease inode"} {
		t.Run(mode, func(t *testing.T) {
			f := makeFixture(t)
			ctx := context.Background()
			put(t, filepath.Join(f.data, "sample"), []byte("original"))
			var moved string
			var receipt Manifest
			err := f.s.WithStopped(ctx, f.p.ID, f.p.Revision, func(tx *Stopped) error {
				switch mode {
				case "backup root":
					moved = f.s.dir + "-detached-test"
					if e := os.Rename(f.s.dir, moved); e != nil {
						t.Fatal(e)
					}
					for _, d := range []string{snapshotDir, restoreDir} {
						if e := os.MkdirAll(filepath.Join(f.s.dir, d), 0700); e != nil {
							t.Fatal(e)
						}
					}
				case "snapshot collection":
					path := filepath.Join(f.s.dir, snapshotDir)
					moved = path + "-detached-test"
					if e := os.Rename(path, moved); e != nil {
						t.Fatal(e)
					}
					if e := os.Mkdir(path, 0700); e != nil {
						t.Fatal(e)
					}
				case "source directory":
					moved = f.data + "-detached-test"
					if e := os.Rename(f.data, moved); e != nil {
						t.Fatal(e)
					}
					put(t, filepath.Join(f.data, "sample"), []byte("replacement"))
				case "lease inode":
					moved = filepath.Join(f.db.DataRoot(), "detached-lease-test")
					if e := os.Rename(filepath.Join(f.data, leaseFile), moved); e != nil {
						t.Fatal(e)
					}
				case "backup lock inode":
					moved = filepath.Join(f.s.dir, "old-quota-lock-test")
					if e := os.Rename(filepath.Join(f.s.dir, ".store.lock"), moved); e != nil {
						t.Fatal(e)
					}
					other, e := New(f.db)
					if e != nil {
						t.Fatal(e)
					}
					_, release, e := other.acquire(ctx)
					if e != nil {
						t.Fatal(e)
					}
					defer release()
				}
				if mode == "source directory" || mode == "lease inode" {
					other, e := processes.AcquireStoppedDataLease(f.db.DataRoot(), f.data)
					if e != nil {
						t.Fatal(e)
					}
					defer other.Close()
				}
				var e error
				receipt, e = tx.Snapshot()
				return e
			})
			if err == nil || receipt.ID != "" {
				t.Fatal("identity substitution produced a snapshot receipt", err, receipt)
			}
			if _, e := os.Lstat(moved); e != nil {
				t.Fatal("detached original was not preserved", e)
			}
			if mode == "source directory" {
				checkText(t, filepath.Join(moved, "sample"), "original")
				checkText(t, filepath.Join(f.data, "sample"), "replacement")
			}
			if mode == "backup root" || mode == "snapshot collection" {
				if _, e := f.s.Inventory(ctx); e == nil {
					t.Fatal("old store accepted substituted collection")
				}
			}
		})
	}
}

func TestDetachedCollectionAfterRenameCannotReturnReceipt(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("live Windows root handles may prevent synthetic directory rename")
	}
	f := makeFixture(t)
	ctx := context.Background()
	put(t, filepath.Join(f.data, "sample"), []byte("original"))
	collection := filepath.Join(f.s.dir, snapshotDir)
	moved := collection + "-detached-test"
	f.s.commitSync = func(_ *os.Root, _ string) error {
		if e := os.Rename(collection, moved); e != nil {
			t.Fatal(e)
		}
		return os.Mkdir(collection, 0700)
	}
	m, e := f.s.Create(ctx, f.p.ID, f.p.Revision)
	if !errors.Is(e, ErrPublicationUnconfirmed) || m.ID != "" {
		t.Fatal(m, e)
	}
	rows, e := os.ReadDir(moved)
	if e != nil || len(rows) != 1 {
		t.Fatal(rows, e)
	}
	checkText(t, filepath.Join(moved, rows[0].Name(), "payload", "sample"), "original")
	visible, e := os.ReadDir(collection)
	if e != nil || len(visible) != 0 {
		t.Fatal(visible, e)
	}
}

func TestPublishRejectsSwappedStageAndKeepsBothDirectories(t *testing.T) {
	f := makeFixture(t)
	ctx := context.Background()
	g, release, e := f.s.acquire(ctx)
	if e != nil {
		t.Fatal(e)
	}
	defer release()
	r, e := g.collection(snapshotDir)
	if e != nil {
		t.Fatal(e)
	}
	id, stage, e := uniqueStage(r)
	if e != nil {
		t.Fatal(e)
	}
	dir, payload, e := stagePayload(r, stage)
	if e != nil {
		t.Fatal(e)
	}
	stageID, e := dir.Stat(".")
	if e != nil {
		t.Fatal(e)
	}
	payloadID, e := payload.Stat(".")
	if e != nil {
		t.Fatal(e)
	}
	if e = errors.Join(payload.Close(), dir.Close()); e != nil {
		t.Fatal(e)
	}
	if e = r.Rename(stage, stage+"-original"); e != nil {
		t.Fatal(e)
	}
	if e = r.Mkdir(stage, 0700); e != nil {
		t.Fatal(e)
	}
	if e = r.Mkdir(filepath.Join(stage, "payload"), 0700); e != nil {
		t.Fatal(e)
	}
	if e = f.s.publish(ctx, g, stage, snapshotDir, id, stageID, payloadID, Manifest{}); !errors.Is(e, ErrUnsafe) {
		t.Fatal("replaced stage accepted", e)
	}
	for _, name := range []string{stage, stage + "-original"} {
		if _, e = r.Lstat(name); e != nil {
			t.Fatal("ambiguous stage was deleted", e)
		}
	}
	if _, e = r.Lstat(id); !errors.Is(e, os.ErrNotExist) {
		t.Fatal("replaced stage published", e)
	}
}

func TestPublicationUnconfirmedNotDurabilityReceipt(t *testing.T) {
	f := makeFixture(t)
	ctx := context.Background()
	put(t, filepath.Join(f.data, "sample"), []byte("original"))
	var published string
	f.s.commitSync = func(r *os.Root, name string) error {
		entries, e := boundedReadDir(ctx, r, ".", 2)
		if e != nil {
			t.Fatal(e)
		}
		if len(entries) != 1 {
			t.Fatal(entries)
		}
		published = entries[0].Name()
		// Simulate a damaged receipt after atomic rename, before completion.
		put(t, filepath.Join(f.s.dir, snapshotDir, published, metadataFile), []byte("invalid"))
		return errors.New("injected sync error")
	}
	m, e := f.s.Create(ctx, f.p.ID, f.p.Revision)
	if !errors.Is(e, ErrPublicationUnconfirmed) || errors.Is(e, ErrDurabilityUncertain) || m.ID != "" {
		t.Fatal(m, e)
	}
	checkText(t, filepath.Join(f.s.dir, snapshotDir, published, "payload", "sample"), "original")
	checkText(t, filepath.Join(f.data, "sample"), "original")
}

func TestCancellationAfterKnownPublicationRetainsReceipt(t *testing.T) {
	f := makeFixture(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	put(t, filepath.Join(f.data, "sample"), []byte("original"))
	f.s.commitSync = func(r *os.Root, name string) error { cancel(); return syncDir(r, name) }
	m, e := f.s.Create(ctx, f.p.ID, f.p.Revision)
	if e != nil || m.ID == "" {
		t.Fatal("known atomic publication falsely canceled", m, e)
	}
	if _, e = f.s.Verify(context.Background(), m.ID); e != nil {
		t.Fatal(e)
	}
}

func TestBoundedDirectoryListingAndWalk(t *testing.T) {
	r, e := os.OpenRoot(t.TempDir())
	if e != nil {
		t.Fatal(e)
	}
	defer r.Close()
	for _, name := range []string{"z", "a", "b"} {
		if e = r.WriteFile(name, []byte("x"), 0600); e != nil {
			t.Fatal(e)
		}
	}
	ctx := context.Background()
	if _, e = boundedReadDir(ctx, r, ".", 2); !errors.Is(e, ErrCapacity) {
		t.Fatal(e)
	}
	rows, e := boundedReadDir(ctx, r, ".", 3)
	if e != nil || len(rows) != 3 || rows[0].Name() != "a" || rows[2].Name() != "z" {
		t.Fatal(rows, e)
	}
	if e = r.Mkdir("folder", 0700); e != nil {
		t.Fatal(e)
	}
	if e = r.WriteFile("folder/nested", []byte("x"), 0600); e != nil {
		t.Fatal(e)
	}
	var seen int
	if e = boundedWalk(ctx, r, 5, func(_ string, _ os.DirEntry, _ error) error { seen++; return nil }); !errors.Is(e, ErrCapacity) || seen > 5 {
		t.Fatal(seen, e)
	}
	stopped, cancel := context.WithCancel(ctx)
	cancel()
	if _, e = boundedReadDir(stopped, r, ".", 100); !errors.Is(e, context.Canceled) {
		t.Fatal(e)
	}
}
