package legacymigration

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
)

func swapFixture(t *testing.T, id, label string) string {
	t.Helper()
	return fixtureSnapshot(t, func(db *sql.DB) {
		insertPlanProfile(t, db, id, label, "", 0, fixtureObject(t, id, label, "", "chromium", "158.0", false))
	})
}

// Rename the selected source directory after the original descriptor and its
// hashes have already been pinned, put a different valid SQLite snapshot at
// exactly the former absolute path, optionally restore before final checks.
func swapDirectories(t *testing.T, original, decoy string) (perform, restore func()) {
	t.Helper()
	parked := original + ".detached"
	swapped := false
	perform = func() {
		if e := os.Rename(original, parked); e != nil {
			if runtime.GOOS == "windows" {
				t.Skip("host refused rename of pinned directory")
			}
			t.Fatal(e)
		}
		if e := os.Rename(decoy, original); e != nil {
			_ = os.Rename(parked, original)
			t.Fatal(e)
		}
		swapped = true
	}
	restore = func() {
		if !swapped {
			return
		}
		if e := os.Rename(original, decoy); e != nil {
			t.Fatal(e)
		}
		if e := os.Rename(parked, original); e != nil {
			t.Fatal(e)
		}
		swapped = false
	}
	t.Cleanup(restore)
	return
}

func TestPlannerPersistentDirectorySwapRejected(t *testing.T) {
	original := swapFixture(t, "original", "Original approved")
	decoy := swapFixture(t, "decoy", "Unapproved replacement")
	perform, restore := swapDirectories(t, original, decoy)
	plan, e := planFromSnapshot(context.Background(), original, true, perform, nil)
	if !errors.Is(e, ErrSourceChanged) || plan.PlanSHA256 != "" || len(plan.Profiles) != 0 {
		t.Fatal("directory replacement not refused", e)
	}
	restore()
}
func TestPlannerTemporaryDirectorySwapCannotChangeQueriedRows(t *testing.T) {
	original := swapFixture(t, "original", "Original approved")
	decoy := swapFixture(t, "decoy", "Unapproved replacement")
	origBytes := read(t, filepath.Join(original, BackupFilename))
	fakeBytes := read(t, filepath.Join(decoy, BackupFilename))
	perform, restore := swapDirectories(t, original, decoy)
	plan, e := planFromSnapshot(context.Background(), original, true, perform, restore)
	if e != nil {
		t.Fatal(e)
	}
	hash := sha256.Sum256(origBytes)
	if plan.SourceSHA256 != hex.EncodeToString(hash[:]) || !plan.VerifyDigest() || len(plan.Profiles) != 1 ||
		plan.Profiles[0].LegacyID != "original" || plan.Profiles[0].Name != "Original approved" {
		t.Fatal("hash/rows from different snapshots")
	}
	if !bytes.Equal(origBytes, read(t, filepath.Join(original, BackupFilename))) || !bytes.Equal(fakeBytes, read(t, filepath.Join(decoy, BackupFilename))) {
		t.Fatal("planner modified a source")
	}
}
func TestPlannerInPlaceSameSizeChangeRestoredBeforeFinalHashRejected(t *testing.T) {
	original := swapFixture(t, "source1", "Original fixture")
	decoy := swapFixture(t, "source2", "Substitute label")
	path := filepath.Join(original, BackupFilename)
	origBytes := read(t, path)
	fakeBytes := read(t, filepath.Join(decoy, BackupFilename))
	if len(origBytes) != len(fakeBytes) || bytes.Equal(origBytes, fakeBytes) {
		t.Fatal("fixtures must be same size, different content")
	}
	st, e := os.Stat(path)
	if e != nil {
		t.Fatal(e)
	}
	rewrite := func(b []byte) {
		if e = os.WriteFile(path, b, 0600); e != nil {
			t.Fatal(e)
		}
		if e = os.Chtimes(path, st.ModTime(), st.ModTime()); e != nil {
			t.Fatal(e)
		}
		if runtime.GOOS == "linux" {
			current, e := os.Stat(path)
			if e != nil || !unchanged(st, current) {
				t.Fatal("fixture lost exact inode/size/mtime", e)
			}
		}
	}
	plan, e := planFromSnapshot(context.Background(), original, true, func() { rewrite(fakeBytes) }, func() { rewrite(origBytes) })
	if !errors.Is(e, ErrSourceChanged) || plan.PlanSHA256 != "" || len(plan.Profiles) != 0 {
		t.Fatal("changed read with restored hash accepted", e)
	}
	if !bytes.Equal(origBytes, read(t, path)) {
		t.Fatal("fixture not restored")
	}
}

func TestPlannerRedactsObviousCredentialAndPathNamesFromAllRows(t *testing.T) {
	// A group and each profile carry the test string in their ordinary SQL
	// name column. Some payloads are opaque, malformed or plain; none may
	// return the raw suspicious name (even as a blocked record).
	unsafe := []string{
		"https://user:secret@example.invalid/path?token=SYNTHETIC",
		"/home/example/private-file",
		"Backup C:\\Users\\fixture\\secret.txt",
		"\\\\server\\private\\credentials",
		"~/private/example",
		"example.invalid/private",
		"login:secret@example.invalid",
		"example@example.invalid",
		"password=SYNTHETIC",
		"token: SYNTHETIC",
		"Bearer SYNTHETIC_TOKEN",
		"ghp_" + strings.Repeat("Q", 24),
		"eyJ" + strings.Repeat("W", 12) + "." + strings.Repeat("A", 12) + "." + strings.Repeat("Z", 12),
		"name\x01control",
		"name\u202Ehidden",
	}
	safe := []string{"普通项目 / 测试", "Team A/B", "Version: QA", "Data: review", "2027/2028", "Marketing & Support", "QA (组 1)", "家庭 👩‍👩‍👦"}
	dest := fixtureSnapshot(t, func(db *sql.DB) {
		for i, name := range unsafe {
			id := "unsafe-" + strconv.Itoa(i)
			gid := "group-" + strconv.Itoa(i)
			b, _ := json.Marshal(map[string]string{"id": gid, "name": name})
			execSQL(t, db, "INSERT INTO groups(id,name,data) VALUES(?,?,?)", gid, name, string(b))
			var payload any
			switch i % 3 {
			case 0:
				payload = []byte("OBS1opaque fixture")
			case 1:
				payload = "not a JSON object"
			default:
				payload = fixtureObject(t, id, name, "", "chromium", "150.0", false)
			}
			insertPlanProfile(t, db, id, name, "", 0, payload)
		}
		for i, name := range safe {
			id := "safe-" + strconv.Itoa(i)
			insertPlanProfile(t, db, id, name, "", 0, fixtureObject(t, id, name, "", "chromium", "150.0", false))
		}
	})
	p, e := PlanFromSnapshot(context.Background(), dest, true)
	if e != nil {
		t.Fatal(e)
	}
	body, e := json.Marshal(p)
	if e != nil {
		t.Fatal(e)
	}
	for i, name := range unsafe {
		escaped, _ := json.Marshal(name)
		if bytes.Contains(body, escaped) {
			t.Fatalf("suspicious display value leaked for row %d", i)
		}
		v := p.Profiles[i]
		if v.Name != "" || v.Disposition != Blocked || !hasIssue(v.Issues, InvalidName) {
			t.Fatalf("unsafe profile row not redacted: %d", i)
		}
		g := p.Groups[i]
		if g.Name != "" || g.Disposition != Blocked || !hasIssue(g.Issues, InvalidName) {
			t.Fatalf("unsafe group row not redacted: %d", i)
		}
	}
	for i, name := range safe {
		v := p.Profiles[len(unsafe)+i]
		if v.Name != name || v.Disposition != MetadataCandidate {
			t.Fatalf("legitimate plain label withheld: %d", i)
		}
	}
}

func TestFrozenBlockReaderOnlyExactSyntheticNameAndBoundedCache(t *testing.T) {
	ctx := context.Background()
	dir := fixtureSnapshot(t, func(db *sql.DB) {
		insertPlanProfile(t, db, "source", "Visible fixture", "", 0, fixtureObject(t, "source", "Visible fixture", "", "chromium", "150.0", false))
		execSQL(t, db, "INSERT INTO meta(key,value) VALUES('padding',zeroblob(200000))")
	})
	path := filepath.Join(dir, BackupFilename)
	orig := read(t, path)
	source, e := openPlanSource(dir)
	if e != nil {
		t.Fatal(e)
	}
	defer source.root.Close()
	f, e := freezeSnapshot(ctx, source)
	if e != nil {
		t.Fatal(e)
	}
	defer f.Close()
	if len(f.blocks) < 3 || int64(len(f.cache)) != planBlockBytes || int64(cap(f.blocks)) > (maxCohortBytes+planBlockBytes-1)/planBlockBytes {
		t.Fatal("unexpected block allocation")
	}
	for _, name := range []string{"../" + BackupFilename, filepath.Join(dir, BackupFilename), vfsSnapshotName + "-wal", vfsSnapshotName + "-journal", "anything-else"} {
		if other, e := f.Open(name); !errors.Is(e, fs.ErrNotExist) || other != nil {
			t.Fatal("VFS accepted non-synthetic path")
		}
	}
	file, e := f.Open(vfsSnapshotName)
	if e != nil {
		t.Fatal(e)
	}
	seeker := file.(io.Seeker)
	offset := planBlockBytes - 19
	if _, e = seeker.Seek(offset, io.SeekStart); e != nil {
		t.Fatal(e)
	}
	buf := make([]byte, 51)
	if _, e = io.ReadFull(file, buf); e != nil || !bytes.Equal(buf, orig[offset:offset+51]) {
		t.Fatal("cross-block bytes mismatch", e)
	}
	file.Close()
	// Change an as-yet-uncached physical block. Never return those bytes.
	modified := append([]byte(nil), orig...)
	changedOffset := planBlockBytes * 2
	modified[changedOffset] ^= 1
	if e = os.WriteFile(path, modified, 0600); e != nil {
		t.Fatal(e)
	}
	st := f.initial
	if e = os.Chtimes(path, st.ModTime(), st.ModTime()); e != nil {
		t.Fatal(e)
	}
	out := make([]byte, 64)
	if n, e := f.ReadAt(out, changedOffset); n != 0 || !errors.Is(e, ErrSourceChanged) || !f.changed.Load() {
		t.Fatal("unauthenticated block read", n, e)
	}
	if !bytes.Equal(out, make([]byte, len(out))) {
		t.Fatal("mismatching bytes escaped into SQLite-facing buffer")
	}
}
func TestConcurrentPlannerVFSRegistrationsAndCancellation(t *testing.T) {
	ctx := context.Background()
	a := swapFixture(t, "row-a", "Label A")
	b := swapFixture(t, "row-b", "Label B")
	var wg sync.WaitGroup
	results := make(chan error, 8)
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			dir, id, label := a, "row-a", "Label A"
			if i%2 == 1 {
				dir, id, label = b, "row-b", "Label B"
			}
			p, e := PlanFromSnapshot(ctx, dir, true)
			if e != nil {
				results <- e
				return
			}
			if !p.VerifyDigest() || len(p.Profiles) != 1 || p.Profiles[0].LegacyID != id || p.Profiles[0].Name != label {
				results <- ErrIntegrity
				return
			}
			results <- nil
		}(i)
	}
	wg.Wait()
	close(results)
	for e := range results {
		if e != nil {
			t.Fatal(e)
		}
	}
	// Cancellation at the opening boundary must release the VFS and file
	// handles even though no plan is returned.
	child, cancel := context.WithCancel(ctx)
	if p, e := planFromSnapshot(child, a, true, cancel, nil); !errors.Is(e, context.Canceled) || p.PlanSHA256 != "" {
		t.Fatal(e)
	}
	if p, e := PlanFromSnapshot(ctx, a, true); e != nil || len(p.Profiles) != 1 {
		t.Fatal("cannot plan again after cancellation", e)
	}
}
