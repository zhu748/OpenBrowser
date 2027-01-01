package legacymigration

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"

	"modernc.org/sqlite"
)

// Windows can prove a file flush and visible exact link, not portable
// directory durability. Explicitly require the expected warning there.
func backupVisible(e error) bool {
	if runtime.GOOS == "windows" {
		return errors.Is(e, ErrDurability)
	}
	return e == nil
}
func read(t *testing.T, path string) []byte {
	t.Helper()
	b, e := os.ReadFile(path)
	if e != nil {
		t.Fatal(e)
	}
	return b
}
func fixtureDB(t *testing.T, path string) *sql.DB {
	t.Helper()
	f, e := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
	if e != nil {
		t.Fatal(e)
	}
	f.Close()
	db, e := openSQLite(context.Background(), path, "rw")
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { db.Close() })
	if _, e = db.Exec(string(read(t, "testdata/current-schema.sql"))); e != nil {
		t.Fatal(e)
	}
	return db
}
func execSQL(t *testing.T, db *sql.DB, sql string, args ...any) {
	t.Helper()
	if _, e := db.Exec(sql, args...); e != nil {
		t.Fatal(e)
	}
}
func count(t *testing.T, db *sql.DB, sql string) int64 {
	t.Helper()
	var n int64
	if e := db.QueryRow(sql).Scan(&n); e != nil {
		t.Fatal(e)
	}
	return n
}
func makeFrozenWAL(t *testing.T) (string, map[string][]byte) {
	t.Helper()
	// Generate a real committed-but-uncheckpointed WAL using the old schema,
	// then take an isolated fixture copy while this synthetic writer is idle.
	// The copy has no live SQLite handle; the original fixture is disposed.
	work := t.TempDir()
	src := filepath.Join(work, LegacyDatabase)
	db := fixtureDB(t, src)
	var mode string
	if e := db.QueryRow("PRAGMA journal_mode=WAL").Scan(&mode); e != nil || mode != "wal" {
		t.Fatal(mode, e)
	}
	execSQL(t, db, "PRAGMA wal_autocheckpoint=0")
	execSQL(t, db, "INSERT INTO profiles(id,name,trashed,data) VALUES(?,?,0,?)", "old", "synthetic record", []byte("OBE1opaque-fixture"))
	var busy, n, done int
	if e := db.QueryRow("PRAGMA wal_checkpoint(TRUNCATE)").Scan(&busy, &n, &done); e != nil || busy != 0 {
		t.Fatal(busy, e)
	}
	// Both records and metadata in one committed WAL transaction.
	tx, e := db.Begin()
	if e != nil {
		t.Fatal(e)
	}
	for _, q := range []string{
		"INSERT INTO profiles(id,name,trashed,data) VALUES('wal1','fixture-only',1,x'4F425331AA')",
		`INSERT INTO profiles(id,name,trashed,data) VALUES('wal2','fixture-only',0,'{"fixture":"not-real-private-data"}')`,
		"INSERT INTO groups(id,name,data) VALUES('g','fixture','{}')",
		"INSERT INTO extensions(id,name,data) VALUES('e','fixture','{}')",
		"INSERT INTO extension_assignments(profile_id,extension_id) VALUES('wal1','e')",
		"INSERT INTO meta(key,value) VALUES('fixture','value')",
		"INSERT INTO profile_decode_failures(id,raw_data) VALUES('wal1',x'FF')",
		"INSERT INTO record_decode_failures(kind,id,raw_data,failed_at) VALUES('group','g',x'AA','fixture-time')",
	} {
		if _, e = tx.Exec(q); e != nil {
			t.Fatal(e)
		}
	}
	if e = tx.Commit(); e != nil {
		t.Fatal(e)
	}
	frozen := t.TempDir()
	original := map[string][]byte{}
	for _, name := range []string{LegacyDatabase, walName, shmName} {
		b := read(t, filepath.Join(work, name))
		original[name] = b
		if e = os.WriteFile(filepath.Join(frozen, name), b, 0600); e != nil {
			t.Fatal(e)
		}
	}
	if len(original[walName]) <= 32 {
		t.Fatal("fixture lacks committed WAL frames")
	}
	// Prove main alone does not contain WAL rows (never use this bare copy as
	// backup): immutable URI is valid only for this deliberate test probe.
	mainOnly := filepath.Join(t.TempDir(), "main-only.db")
	if e = os.WriteFile(mainOnly, original[LegacyDatabase], 0600); e != nil {
		t.Fatal(e)
	}
	old, e := sql.Open("sqlite", sqliteURI(mainOnly, "ro")+"&immutable=1")
	if e != nil {
		t.Fatal(e)
	}
	if n := count(t, old, "SELECT count(*) FROM profiles"); n != 1 {
		t.Fatal("WAL fixture was checkpointed", n)
	}
	old.Close()
	db.Close()
	return frozen, original
}

func TestBackupRestoresCommittedWALAndOpaqueRows(t *testing.T) {
	ctx := context.Background()
	src, original := makeFrozenWAL(t)
	dest := privateDir(t)
	got, e := BackupOfflineCopy(ctx, src, dest, true)
	want := Report{Profiles: 3, ActiveProfiles: 2, TrashedProfiles: 1, Groups: 1, Extensions: 1, Assignments: 1, MetaRows: 1, ProfileDecodeFailures: 1, RecordDecodeFailures: 1, SafeStorageHeaders: 1, AESHeaders: 1, OtherPayload: 1}
	if !backupVisible(e) || got != want {
		t.Fatalf("aggregate report mismatch %+v %v", got, e)
	}
	encoded, e := json.Marshal(got)
	if e != nil || bytes.Contains(encoded, []byte("fixture-only")) || bytes.Contains(encoded, []byte("opaque-fixture")) {
		t.Fatal("report exposed data")
	}
	for name, b := range original {
		if !bytes.Equal(read(t, filepath.Join(src, name)), b) {
			t.Fatal("original source changed", name)
		}
	}
	entries, e := os.ReadDir(src)
	if e != nil || len(entries) != len(original) {
		t.Fatal("source sidecar changes", entries, e)
	}
	published := filepath.Join(dest, BackupFilename)
	info, e := os.Stat(published)
	if e != nil {
		t.Fatal(e)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm()&0077 != 0 {
		t.Fatal("snapshot not private")
	}
	before := read(t, published)
	for _, suffix := range []string{"-wal", "-journal", "-shm"} {
		if _, e = os.Lstat(published + suffix); !errors.Is(e, os.ErrNotExist) {
			t.Fatal("snapshot requires sidecar", suffix, e)
		}
	}
	// Real SQLite restore API into a fresh synthetic database; confirm exact
	// BLOB bytes privately using only the fake fixture.
	restored := filepath.Join(t.TempDir(), "restore.db")
	f, e := os.OpenFile(restored, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
	if e != nil {
		t.Fatal(e)
	}
	f.Close()
	db, e := openSQLite(ctx, restored, "rw")
	if e != nil {
		t.Fatal(e)
	}
	defer db.Close()
	conn, e := db.Conn(ctx)
	if e != nil {
		t.Fatal(e)
	}
	e = conn.Raw(func(raw any) error {
		b, e := raw.(interface {
			NewRestore(string) (*sqlite.Backup, error)
		}).NewRestore(sqliteURI(published, "ro"))
		if e != nil {
			return e
		}
		for {
			more, e := b.Step(128)
			if e != nil {
				_ = b.Finish()
				return e
			}
			if !more {
				break
			}
		}
		return b.Finish()
	})
	conn.Close()
	if e != nil {
		t.Fatal("restore failed", e)
	}
	restoredReport, e := inspect(ctx, db)
	if e != nil || restoredReport != want {
		t.Fatal(restoredReport, e)
	}
	var opaque []byte
	if e = db.QueryRow("SELECT data FROM profiles WHERE id='old'").Scan(&opaque); e != nil || !bytes.Equal(opaque, []byte("OBE1opaque-fixture")) {
		t.Fatal("restored opaque row mismatch", e)
	}
	if e = db.QueryRow("SELECT data FROM profiles WHERE id='wal1'").Scan(&opaque); e != nil || !bytes.Equal(opaque, []byte{0x4f, 0x42, 0x53, 0x31, 0xaa}) {
		t.Fatal("restored committed WAL opaque row mismatch", e)
	}
	if count(t, db, "SELECT count(*) FROM extension_assignments WHERE profile_id='wal1' AND extension_id='e'") != 1 {
		t.Fatal("restored WAL assignment mismatch")
	}
	if !bytes.Equal(before, read(t, published)) {
		t.Fatal("restoration modified backup")
	}
	if _, e = BackupOfflineCopy(ctx, src, dest, true); !errors.Is(e, ErrDestinationExists) {
		t.Fatal(e)
	}
	if !bytes.Equal(before, read(t, published)) {
		t.Fatal("existing backup overwritten")
	}
}
func TestCleanDatabaseAndMissingSHM(t *testing.T) {
	ctx := context.Background()
	src := t.TempDir()
	db := fixtureDB(t, filepath.Join(src, LegacyDatabase))
	execSQL(t, db, "INSERT INTO profiles(id,name,trashed,data) VALUES('a','fixture',NULL,'not inspected')")
	db.Close()
	if got, e := BackupOfflineCopy(ctx, src, privateDir(t), true); !backupVisible(e) || got.Profiles != 1 || got.UnclassifiedTrashStatus != 1 || got.OtherPayload != 1 {
		t.Fatal(got, e)
	}
	frozen, _ := makeFrozenWAL(t)
	if e := os.Remove(filepath.Join(frozen, shmName)); e != nil {
		t.Fatal(e)
	}
	if got, e := BackupOfflineCopy(ctx, frozen, privateDir(t), true); !backupVisible(e) || got.Profiles != 3 {
		t.Fatal(got, e)
	}
	if _, e := os.Stat(filepath.Join(frozen, shmName)); !errors.Is(e, os.ErrNotExist) {
		t.Fatal("source SHM recreated", e)
	}
}
func TestRefuseUnconfirmedLiveRootJournalAndOverlap(t *testing.T) {
	ctx := context.Background()
	src := t.TempDir()
	db := fixtureDB(t, filepath.Join(src, LegacyDatabase))
	db.Close()
	dest := privateDir(t)
	if _, e := BackupOfflineCopy(ctx, src, dest, false); !errors.Is(e, ErrOfflineRequired) {
		t.Fatal(e)
	}
	if _, e := BackupOfflineCopy(ctx, src, src, true); !errors.Is(e, ErrDestination) {
		t.Fatal(e)
	}
	child := filepath.Join(src, "out")
	if e := os.Mkdir(child, 0700); e != nil {
		t.Fatal(e)
	}
	if _, e := BackupOfflineCopy(ctx, src, child, true); !errors.Is(e, ErrDestination) {
		t.Fatal(e)
	}
	os.Remove(child)
	for _, name := range []string{journalName, "rebuild-local.json", shmName} {
		p := filepath.Join(src, name)
		if e := os.WriteFile(p, []byte("fixture"), 0600); e != nil {
			t.Fatal(e)
		}
		if _, e := BackupOfflineCopy(ctx, src, dest, true); !errors.Is(e, ErrSourceLayout) {
			t.Fatal(name, e)
		}
		if e := os.Remove(p); e != nil {
			t.Fatal(e)
		}
	}
	if en, e := os.ReadDir(dest); e != nil || len(en) != 0 {
		t.Fatal("unexpected output", en, e)
	}
}
func TestCohortContentChangeSameSizeAndMtime(t *testing.T) {
	ctx := context.Background()
	src, _ := makeFrozenWAL(t)
	root, e := openBackupRoot(src, false)
	if e != nil {
		t.Fatal(e)
	}
	defer root.root.Close()
	initial, e := scan(root.root)
	if e != nil {
		t.Fatal(e)
	}
	dest, e := os.OpenRoot(privateDir(t))
	if e != nil {
		t.Fatal(e)
	}
	defer dest.Close()
	v := newBackupVFS(ctx, dest)
	defer v.finish()
	hashes, e := captureBackupCohort(ctx, root, initial, v)
	if e != nil {
		t.Fatal(e)
	}
	p := filepath.Join(src, walName)
	bad := read(t, p)
	bad[len(bad)-1] ^= 1
	if e = os.WriteFile(p, bad, 0600); e != nil {
		t.Fatal(e)
	}
	mtime := initial[walName].ModTime()
	if e = os.Chtimes(p, mtime, mtime); e != nil {
		t.Fatal(e)
	}
	if runtime.GOOS == "linux" {
		st, e := os.Stat(p)
		if e != nil || !unchanged(initial[walName], st) {
			t.Fatal("test failed to recreate same source identity/size/mtime", e)
		}
	}
	if e = verifyBackupSource(ctx, root, initial, hashes); !errors.Is(e, ErrSourceChanged) {
		t.Fatal("content substitution accepted", e)
	}
}
func TestRejectSchemaAndCorruptionWithoutPublishing(t *testing.T) {
	ctx := context.Background()
	src := t.TempDir()
	path := filepath.Join(src, LegacyDatabase)
	db := fixtureDB(t, path)
	execSQL(t, db, "DROP TABLE extension_assignments")
	db.Close()
	original := read(t, path)
	dest := privateDir(t)
	if _, e := BackupOfflineCopy(ctx, src, dest, true); !errors.Is(e, ErrSchema) {
		t.Fatal(e)
	}
	if !bytes.Equal(original, read(t, path)) {
		t.Fatal("source changed")
	}
	if e := os.WriteFile(path, []byte(strings.Repeat("bad", 100)), 0600); e != nil {
		t.Fatal(e)
	}
	if _, e := BackupOfflineCopy(ctx, src, dest, true); !errors.Is(e, ErrIntegrity) {
		t.Fatal(e)
	}
	entries, e := os.ReadDir(dest)
	if e != nil || len(entries) != 0 {
		t.Fatal(entries, e)
	}
}
func TestCancellationAndPrivateDestination(t *testing.T) {
	src, _ := makeFrozenWAL(t)
	dest := privateDir(t)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, e := BackupOfflineCopy(ctx, src, dest, true); !errors.Is(e, context.Canceled) {
		t.Fatal(e)
	}
	if runtime.GOOS != "windows" {
		if e := os.Chmod(dest, 0755); e != nil {
			t.Fatal(e)
		}
		if _, e := BackupOfflineCopy(context.Background(), src, dest, true); !errors.Is(e, ErrDestination) {
			t.Fatal(e)
		}
	}
}

func TestRejectMalformedOrUnrecoverableWAL(t *testing.T) {
	ctx := context.Background()
	src, original := makeFrozenWAL(t)
	wal := filepath.Join(src, walName)
	dest := privateDir(t)
	orig := original[walName]
	variant := append([]byte(nil), orig...)
	variant[0] ^= 0xff
	for _, b := range [][]byte{variant, orig[:len(orig)-1]} {
		if e := os.WriteFile(wal, b, 0600); e != nil {
			t.Fatal(e)
		}
		if _, e := BackupOfflineCopy(ctx, src, dest, true); !errors.Is(e, ErrIntegrity) {
			t.Fatal("malformed WAL silently discarded", e)
		}
		if !bytes.Equal(read(t, wal), b) {
			t.Fatal("source WAL changed")
		}
	}
	// Preserve header and physical frame sizes, but invalidate the first
	// frame's salt/checksum. Native checkpoint must not ignore all frames.
	variant = append([]byte(nil), orig...)
	variant[32+8] ^= 1
	if e := os.WriteFile(wal, variant, 0600); e != nil {
		t.Fatal(e)
	}
	if _, e := BackupOfflineCopy(ctx, src, dest, true); !errors.Is(e, ErrIntegrity) {
		t.Fatal("unrecoverable WAL silently discarded", e)
	}
	if en, e := os.ReadDir(dest); e != nil || len(en) != 0 {
		t.Fatal(en, e)
	}
}
func TestRefuseNonRegularArtifacts(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink privileges vary on Windows")
	}
	src := t.TempDir()
	outside := filepath.Join(t.TempDir(), LegacyDatabase)
	db := fixtureDB(t, outside)
	db.Close()
	if e := os.Symlink(outside, filepath.Join(src, LegacyDatabase)); e != nil {
		t.Fatal(e)
	}
	if _, e := BackupOfflineCopy(context.Background(), src, privateDir(t), true); !errors.Is(e, ErrSourceLayout) {
		t.Fatal(e)
	}
}

func TestConcurrentSnapshotPublicationNeverOverwrites(t *testing.T) {
	src, _ := makeFrozenWAL(t)
	dest := privateDir(t)
	var wg sync.WaitGroup
	results := make(chan error, 4)
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, e := BackupOfflineCopy(context.Background(), src, dest, true)
			results <- e
		}()
	}
	wg.Wait()
	close(results)
	n := 0
	for e := range results {
		if backupVisible(e) {
			n++
		} else if !errors.Is(e, ErrDestinationExists) {
			t.Fatal(e)
		}
	}
	if n != 1 {
		t.Fatalf("expected exactly one publication, got %d", n)
	}
	en, e := os.ReadDir(dest)
	if e != nil || len(en) != 1 || en[0].Name() != BackupFilename {
		t.Fatal("unexpected snapshot artifacts", en, e)
	}
}
