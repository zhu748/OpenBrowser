package legacymigration

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"

	"modernc.org/sqlite/vfs"
)

func TestVerifiedSnapshotReceiptMatchesExactPublishedPlan(t *testing.T) {
	src, original := makeFrozenWAL(t)
	dest := privateDir(t)
	r, e := BackupOfflineCopyVerified(context.Background(), src, dest, true)
	if !backupVisible(e) || r.Report.Profiles != 3 || len(r.SourceCohortSHA256) != 64 {
		t.Fatal(r, e)
	}
	actual := read(t, filepath.Join(dest, BackupFilename))
	sum := sha256.Sum256(actual)
	if r.SnapshotBytes != int64(len(actual)) || r.SnapshotSHA256 != hex.EncodeToString(sum[:]) {
		t.Fatal("receipt does not match actual visible snapshot")
	}
	plan, e := PlanFromSnapshot(context.Background(), dest, true)
	if e != nil || !plan.VerifyDigest() || plan.SourceSHA256 != r.SnapshotSHA256 || plan.SourceBytes != r.SnapshotBytes || plan.Report != r.Report {
		t.Fatal("verified snapshot and dry-run evidence differ", e)
	}
	for name, b := range original {
		if !bytes.Equal(read(t, filepath.Join(src, name)), b) {
			t.Fatal("source changed", name)
		}
	}
}

func renameBackupFixture(t *testing.T, from, to string) bool {
	t.Helper()
	if e := os.Rename(from, to); e != nil {
		if runtime.GOOS == "windows" && (errors.Is(e, os.ErrPermission) || errors.Is(e, syscall.Errno(32))) {
			t.Log("OS blocked directory substitution", e)
			return false
		}
		t.Fatal(e)
	}
	return true
}
func TestBackupSourceDirectorySwapBeforeSQLiteRejected(t *testing.T) {
	src, original := makeFrozenWAL(t)
	dest := privateDir(t)
	detached := src + "-detached"
	swapped := false
	r, e := backupOfflineCopy(context.Background(), src, dest, true, backupHooks{beforeSQLite: func() {
		swapped = renameBackupFixture(t, src, detached)
		if swapped {
			if e := os.Mkdir(src, 0700); e != nil {
				t.Fatal(e)
			}
			if e := os.WriteFile(filepath.Join(src, "unrelated"), []byte("keep unrelated source"), 0600); e != nil {
				t.Fatal(e)
			}
		}
	}})
	if !swapped {
		if !backupVisible(e) || r.Report.Profiles != 3 {
			t.Fatal("ordinary backup failed", r, e)
		}
		return
	}
	if !errors.Is(e, ErrSourceChanged) || r != (SnapshotReceipt{}) {
		t.Fatal("detached source accepted", r, e)
	}
	for name, b := range original {
		if !bytes.Equal(read(t, filepath.Join(detached, name)), b) {
			t.Fatal("detached source altered")
		}
	}
	if string(read(t, filepath.Join(src, "unrelated"))) != "keep unrelated source" {
		t.Fatal("replacement source modified")
	}
	if _, e := os.Lstat(filepath.Join(dest, BackupFilename)); !errors.Is(e, os.ErrNotExist) {
		t.Fatal("unexpected snapshot", e)
	}
}
func TestBackupDestinationSwapBeforePublicationPreservesBoth(t *testing.T) {
	src, _ := makeFrozenWAL(t)
	dest := privateDir(t)
	detached := dest + "-detached"
	swapped := false
	r, e := backupOfflineCopy(context.Background(), src, dest, true, backupHooks{beforePublish: func() {
		swapped = renameBackupFixture(t, dest, detached)
		if swapped {
			if e := os.Mkdir(dest, 0700); e != nil {
				t.Fatal(e)
			}
			if e := os.WriteFile(filepath.Join(dest, "unrelated"), []byte("preserve target"), 0600); e != nil {
				t.Fatal(e)
			}
		}
	}})
	if !swapped {
		if !backupVisible(e) || r.Report.Profiles != 3 {
			t.Fatal("ordinary backup failed", e)
		}
		return
	}
	if !errors.Is(e, ErrDestination) || r != (SnapshotReceipt{}) {
		t.Fatal("detached destination accepted", r, e)
	}
	if string(read(t, filepath.Join(dest, "unrelated"))) != "preserve target" {
		t.Fatal("unrelated destination modified")
	}
	for _, path := range []string{dest, detached} {
		if _, e := os.Lstat(filepath.Join(path, BackupFilename)); !errors.Is(e, os.ErrNotExist) {
			t.Fatal("unknown destination published", e)
		}
	}
	entries, e := os.ReadDir(detached)
	if e != nil || len(entries) != 1 || !strings.HasPrefix(entries[0].Name(), ".legacy-snapshot-") {
		t.Fatal("detached owned stage was guessed/removed", entries, e)
	}
}
func TestBackupAfterLinkCorruptionUnknownNotReceipt(t *testing.T) {
	src, _ := makeFrozenWAL(t)
	dest := privateDir(t)
	path := filepath.Join(dest, BackupFilename)
	r, e := backupOfflineCopy(context.Background(), src, dest, true, backupHooks{afterPublish: func() {
		f, e := os.OpenFile(path, os.O_WRONLY, 0)
		if e != nil {
			t.Fatal(e)
		}
		if _, e = f.WriteAt([]byte("X"), 0); e != nil {
			f.Close()
			t.Fatal(e)
		}
		f.Close()
	}})
	if !errors.Is(e, ErrPublicationUnconfirmed) || r != (SnapshotReceipt{}) {
		t.Fatal("false snapshot receipt", r, e)
	}
	if read(t, path)[0] != 'X' {
		t.Fatal("unknown publication automatically changed")
	}
}
func TestBackupNoOverwriteAndKnownDurability(t *testing.T) {
	src, _ := makeFrozenWAL(t)
	dest := privateDir(t)
	path := filepath.Join(dest, BackupFilename)
	r, e := backupOfflineCopy(context.Background(), src, dest, true, backupHooks{beforePublish: func() {
		if e := os.WriteFile(path, []byte("existing synthetic neighbor"), 0600); e != nil {
			t.Fatal(e)
		}
	}})
	if !errors.Is(e, ErrDestinationExists) || r != (SnapshotReceipt{}) || string(read(t, path)) != "existing synthetic neighbor" {
		t.Fatal("existing destination overwritten", r, e)
	}
	dest = privateDir(t)
	r, e = backupOfflineCopy(context.Background(), src, dest, true, backupHooks{syncDir: func(*os.Root) error { return errors.New("synthetic sync failure") }})
	if !errors.Is(e, ErrDurability) || r.Report.Profiles != 3 || r.SnapshotBytes <= 0 {
		t.Fatal("known visible receipt lost", r, e)
	}
	sum := sha256.Sum256(read(t, filepath.Join(dest, BackupFilename)))
	if r.SnapshotSHA256 != hex.EncodeToString(sum[:]) {
		t.Fatal("durability receipt mismatch")
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	r, e = backupOfflineCopy(ctx, src, privateDir(t), true, backupHooks{afterPublish: cancel})
	if !backupVisible(e) || r.Report.Profiles != 3 {
		t.Fatal("known publication downgraded to canceled", r, e)
	}
}
func TestBackupRejectsHardLinkedInputAndCapacity(t *testing.T) {
	src := t.TempDir()
	outside := filepath.Join(t.TempDir(), LegacyDatabase)
	db := fixtureDB(t, outside)
	db.Close()
	if e := os.Link(outside, filepath.Join(src, LegacyDatabase)); e != nil {
		t.Fatal(e)
	}
	if r, e := BackupOfflineCopyVerified(context.Background(), src, privateDir(t), true); !errors.Is(e, ErrSourceLayout) || r != (SnapshotReceipt{}) {
		t.Fatal("hardlinked input accepted", r, e)
	}
	oversize := t.TempDir()
	f, e := os.OpenFile(filepath.Join(oversize, LegacyDatabase), os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
	if e != nil {
		t.Fatal(e)
	}
	if e = f.Truncate(maxBackupInputBytes + 1); e != nil {
		f.Close()
		t.Fatal(e)
	}
	f.Close()
	if r, e := BackupOfflineCopyVerified(context.Background(), oversize, privateDir(t), true); !errors.Is(e, ErrBackupCapacity) || r != (SnapshotReceipt{}) {
		t.Fatal("oversized cohort accepted", r, e)
	}
}
func TestBackupVFSRejectsUnknownNamesAndGrowth(t *testing.T) {
	root, e := os.OpenRoot(privateDir(t))
	if e != nil {
		t.Fatal(e)
	}
	defer root.Close()
	for _, bad := range []string{"../outside", "C:/outside", backupVFSMain + "-mj000000000", ""} {
		v := newBackupVFS(context.Background(), root)
		if f, _, e := v.Open(bad, vfs.OpenCreate|vfs.OpenReadWrite|vfs.OpenMainDB); e == nil || f != nil {
			t.Fatal("unknown logical path accepted", bad)
		}
		if e := v.finish(); e != nil {
			t.Fatal(e)
		}
	}
	v := newBackupVFS(context.Background(), root)
	defer v.finish()
	if _, e = v.addSeed(backupVFSOutput, 0, nil); e != nil {
		t.Fatal(e)
	}
	f, _, e := v.Open(backupVFSOutput, vfs.OpenMainDB|vfs.OpenReadWrite)
	if e != nil {
		t.Fatal(e)
	}
	defer f.Close()
	if n, e := f.WriteAt([]byte{1}, maxBackupInputBytes); n != 0 || !errors.Is(e, ErrBackupCapacity) {
		t.Fatal("over-limit offset accepted", n, e)
	}
	if v.files[backupVFSOutput].size != 0 {
		t.Fatal("over-limit write changed scratch")
	}
}
