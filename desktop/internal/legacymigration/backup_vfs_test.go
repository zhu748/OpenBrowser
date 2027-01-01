package legacymigration

import (
	"context"
	"io"
	"os"
	"path/filepath"
	"testing"
)

func TestExactWritableVFSCapturesCommittedWAL(t *testing.T) {
	ctx := context.Background()
	src, _ := makeFrozenWAL(t)
	r, e := os.OpenRoot(src)
	if e != nil {
		t.Fatal(e)
	}
	defer r.Close()
	initial, e := scan(r)
	if e != nil {
		t.Fatal(e)
	}
	dest := privateDir(t)
	stage, e := os.OpenRoot(dest)
	if e != nil {
		t.Fatal(e)
	}
	defer stage.Close()
	v := newBackupVFS(ctx, stage)
	defer v.finish()
	for _, pair := range [][2]string{{LegacyDatabase, backupVFSMain}, {walName, backupVFSMain + "-wal"}} {
		name, logical := pair[0], pair[1]
		fi := initial[name]
		if _, e = v.addSeed(logical, fi.Size(), func(w io.Writer) ([32]byte, error) { return hashFile(ctx, r, name, fi, w) }); e != nil {
			t.Fatal(e)
		}
	}
	if _, e := v.addSeed(backupVFSOutput, 0, nil); e != nil {
		t.Fatal(e)
	}
	got, e := sqliteBackupExact(ctx, v, true)
	if e != nil || got.Profiles != 3 || got.Groups != 1 {
		t.Fatalf("WAL exact VFS backup: %+v %v (VFS fault=%v)", got, e, v.fault)
	}
	out, e := v.output()
	if e != nil {
		t.Fatal(e)
	}
	f, e := os.OpenFile(filepath.Join(t.TempDir(), "verified-fixture.sqlite"), os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = io.Copy(f, io.NewSectionReader(out.file, 0, out.size)); e != nil {
		t.Fatal(e)
	}
	path := f.Name()
	f.Close()
	db, e := openSQLite(ctx, path, "ro")
	if e != nil {
		t.Fatal(e)
	}
	defer db.Close()
	if count(t, db, "SELECT count(*) FROM profiles") != 3 {
		t.Fatal("committed WAL rows missing")
	}
}
