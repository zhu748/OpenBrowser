package workspacecatalog

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

const (
	idA = "0123456789abcdef0123456789abcdef"
	idB = "abcdef0123456789abcdef0123456789"
)

func mustOpen(t *testing.T, dir string) *Catalog {
	t.Helper()
	c, e := Open(dir)
	if e != nil {
		t.Fatal("open", e)
	}
	t.Cleanup(func() { _ = c.Close() })
	return c
}
func fixtureBytes(t *testing.T, dir string) []byte {
	t.Helper()
	body, e := os.ReadFile(filepath.Join(dir, stateName))
	if e != nil {
		t.Fatal(e)
	}
	return body
}
func assertEmpty(t *testing.T, c *Catalog, id string) {
	t.Helper()
	rows, e := c.Read([]string{id})
	if e != nil {
		t.Fatal(e)
	}
	entry, ok := rows[id]
	if !ok || entry.Tags == nil || len(entry.Tags) != 0 || entry.TagRevision != 0 || entry.LastOpenedUTC != "" {
		t.Fatalf("not a true initial row: %+v", entry)
	}
}
func TestSQLiteCatalogPersistenceAndCAS(t *testing.T) {
	dir := privateFixture(t)
	c := mustOpen(t, dir)
	assertEmpty(t, c, idA)
	assertEmpty(t, c, idB)
	if !validSQLiteHeader(fixtureBytes(t, dir)) {
		t.Fatal("not actual SQLite")
	}
	ctx := context.Background()
	start := time.Date(2027, 1, 2, 3, 4, 5, 987654321, time.FixedZone("fixture", 7200))
	if e := c.RecordObservedStartContext(ctx, idA, start); e != nil {
		t.Fatal(e)
	}
	rows, e := c.Read([]string{idA, idB})
	if e != nil || rows[idA].LastOpenedUTC != "2027-01-02T01:04:05.987654321Z" || rows[idA].Tags == nil || rows[idA].TagRevision != 0 {
		t.Fatal("start only row", rows, e)
	}
	tags := []string{"Team", "项目", "👩‍💻"}
	entry, e := c.SetTagsContext(ctx, idA, 0, tags)
	if e != nil || entry.TagRevision != 1 || len(entry.Tags) != 3 || entry.LastOpenedUTC != rows[idA].LastOpenedUTC {
		t.Fatal(entry, e)
	}
	tags[0] = "mutated"
	entry.Tags[0] = "response-mutated"
	rows, e = c.Read([]string{idA})
	if e != nil || rows[idA].Tags[0] != "Team" {
		t.Fatal("aliased tags")
	}
	if _, e = c.SetTagsContext(ctx, idA, 0, []string{"retry"}); !errors.Is(e, ErrConflict) {
		t.Fatal("stale accepted", e)
	}
	before := fixtureBytes(t, dir)
	if same, e := c.SetTagsContext(ctx, idA, 1, []string{"Team", "项目", "👩‍💻"}); e != nil || same.TagRevision != 1 {
		t.Fatal("no-op bumped revision", same, e)
	}
	if e = c.RecordObservedStartContext(ctx, idA, start.Add(-time.Hour)); e != nil {
		t.Fatal(e)
	}
	if !bytes.Equal(before, fixtureBytes(t, dir)) {
		t.Fatal("no-op modified database")
	}
	if e = c.RecordObservedStartContext(ctx, idA, start.Add(time.Minute)); e != nil {
		t.Fatal(e)
	}
	if e = c.Close(); e != nil {
		t.Fatal(e)
	}
	if _, e = c.Read([]string{idA}); !errors.Is(e, ErrClosed) {
		t.Fatal("closed read", e)
	}
	c = mustOpen(t, dir)
	rows, e = c.Read([]string{idA, idB})
	if e != nil || rows[idA].TagRevision != 1 || rows[idA].LastOpenedUTC != "2027-01-02T01:05:05.987654321Z" || len(rows[idA].Tags) != 3 || rows[idA].Tags[0] != "Team" || rows[idB].Tags == nil || rows[idB].TagRevision != 0 {
		t.Fatal("reopen data", rows, e)
	}
	if entry, e = c.SetTagsContext(ctx, idA, 1, nil); e != nil || entry.TagRevision != 2 || entry.Tags == nil || len(entry.Tags) != 0 || entry.LastOpenedUTC != rows[idA].LastOpenedUTC {
		t.Fatal("clear tags", entry, e)
	}
	db, e := openSQLite(ctx, fixtureBytes(t, dir))
	if e != nil {
		t.Fatal(e)
	}
	defer db.close()
	var count int
	if e = db.conn.QueryRowContext(ctx, "SELECT count(*) FROM tags").Scan(&count); e != nil || count != 0 {
		t.Fatal("normalized tag rows not removed", e, count)
	}
	if e = db.conn.QueryRowContext(ctx, "SELECT count(*) FROM profiles").Scan(&count); e != nil || count != 1 {
		t.Fatal("uninitialized id incorrectly persisted", e, count)
	}
}
func TestWorkspaceCatalogInvalidInputAndCancellation(t *testing.T) {
	dir := privateFixture(t)
	c := mustOpen(t, dir)
	base := fixtureBytes(t, dir)
	ctx := context.Background()
	for _, id := range []string{"", strings.ToUpper(idA), idA + "0", strings.Repeat("g", 32)} {
		if _, e := c.Read([]string{id}); !errors.Is(e, ErrInvalid) {
			t.Fatal("bad id accepted", id, e)
		}
		if _, e := c.SetTagsContext(ctx, id, 0, []string{"valid"}); !errors.Is(e, ErrInvalid) {
			t.Fatal(e)
		}
	}
	if _, e := c.Read([]string{idA, idA}); !errors.Is(e, ErrInvalid) {
		t.Fatal("duplicate ids", e)
	}
	if _, e := c.Read(make([]string, maxProfiles+1)); !errors.Is(e, ErrInvalid) {
		t.Fatal("capacity", e)
	}
	badTags := [][]string{{""}, {" leading"}, {"trailing "}, {"\uFEFFhello"}, {"hello\uFEFF"}, {"x\n"}, {"x\u0085"}, {"x", "x"}, {strings.Repeat("a", 49)}, {strings.Repeat("界", 33)}, {string([]byte{0xff})}, make([]string, 17)}
	for _, tags := range badTags {
		if _, e := c.SetTagsContext(ctx, idA, 0, tags); !errors.Is(e, ErrInvalid) {
			t.Fatal("bad tags accepted", tags, e)
		}
	}
	if e := c.RecordObservedStartContext(ctx, idA, time.Time{}); !errors.Is(e, ErrInvalid) {
		t.Fatal("zero time accepted", e)
	}
	cancelCtx, cancel := context.WithCancel(ctx)
	cancel()
	if _, e := c.SetTagsContext(cancelCtx, idA, 0, []string{"x"}); !errors.Is(e, context.Canceled) {
		t.Fatal("canceled request", e)
	}
	if e := c.RecordObservedStartContext(cancelCtx, idA, time.Now()); !errors.Is(e, context.Canceled) {
		t.Fatal(e)
	}
	beforeCtx, beforeCancel := context.WithCancel(ctx)
	c.disk.hooks.beforePublish = func(*diskState, string) { beforeCancel() }
	if _, e := c.SetTagsContext(beforeCtx, idA, 0, []string{"x"}); !errors.Is(e, context.Canceled) {
		t.Fatal("cancellation at publish gate", e)
	}
	c.disk.hooks.beforePublish = nil
	assertEmpty(t, c, idA)
	entries, e := os.ReadDir(dir)
	if e != nil || len(entries) != 2 || !bytes.Equal(base, fixtureBytes(t, dir)) {
		t.Fatal("canceled/invalid mutation changed bytes or left stage", e, entries)
	}
}
func TestWorkspaceCatalogConcurrentCASAndWriterLock(t *testing.T) {
	dir := privateFixture(t)
	c := mustOpen(t, dir)
	if other, e := Open(dir); !errors.Is(e, ErrBusy) {
		if other != nil {
			_ = other.Close()
		}
		t.Fatal("second writer admitted", e)
	}
	ctx := context.Background()
	var wg sync.WaitGroup
	results := make(chan error, 2)
	for _, tag := range []string{"first", "second"} {
		tag := tag
		wg.Add(1)
		go func() { defer wg.Done(); _, e := c.SetTagsContext(ctx, idA, 0, []string{tag}); results <- e }()
	}
	wg.Wait()
	close(results)
	ok, conflict := 0, 0
	for e := range results {
		if e == nil {
			ok++
		} else if errors.Is(e, ErrConflict) {
			conflict++
		} else {
			t.Fatal(e)
		}
	}
	if ok != 1 || conflict != 1 {
		t.Fatal("CAS did not admit exactly one writer", ok, conflict)
	}
	if e := c.Close(); e != nil {
		t.Fatal(e)
	}
	c = mustOpen(t, dir)
	rows, e := c.Read([]string{idA})
	if e != nil || rows[idA].TagRevision != 1 || len(rows[idA].Tags) != 1 {
		t.Fatal(rows, e)
	}
}
func TestWorkspaceCatalogRefusesCorruptionAndFutureSchema(t *testing.T) {
	for _, kind := range []string{"header", "future", "unexpected-schema", "invalid-row", "missing-state", "hardlink", "unknown-entry", "missing-lock"} {
		t.Run(kind, func(t *testing.T) {
			dir := privateFixture(t)
			c := mustOpen(t, dir)
			if _, e := c.SetTagsContext(context.Background(), idA, 0, []string{"fixture"}); e != nil {
				t.Fatal(e)
			}
			if e := c.Close(); e != nil {
				t.Fatal(e)
			}
			path := filepath.Join(dir, stateName)
			body := fixtureBytes(t, dir)
			switch kind {
			case "header":
				body[0] ^= 1
				if e := os.WriteFile(path, body, 0600); e != nil {
					t.Fatal(e)
				}
			case "future", "unexpected-schema", "invalid-row":
				db, e := openSQLite(context.Background(), body)
				if e != nil {
					t.Fatal(e)
				}
				q := "PRAGMA user_version=2"
				if kind == "unexpected-schema" {
					q = "CREATE TABLE extra(name TEXT)"
				} else if kind == "invalid-row" {
					q = "INSERT INTO profiles(id,tag_revision,last_opened_utc) VALUES('abcdef0123456789abcdef0123456789',0,'not-a-timestamp')"
				}
				if _, e = db.conn.ExecContext(context.Background(), q); e != nil {
					t.Fatal(e)
				}
				e = db.conn.Raw(func(raw any) error { var err error; body, err = raw.(serializer).Serialize(); return err })
				db.close()
				if e != nil {
					t.Fatal(e)
				}
				if e = os.WriteFile(path, body, 0600); e != nil {
					t.Fatal(e)
				}
			case "missing-state":
				if e := os.Remove(path); e != nil {
					t.Fatal(e)
				}
			case "hardlink":
				if e := os.Link(path, filepath.Join(filepath.Dir(dir), "state-alias")); e != nil {
					t.Fatal("fixture link", e)
				}
			case "unknown-entry":
				if e := os.WriteFile(filepath.Join(dir, "other"), []byte("untouched"), 0600); e != nil {
					t.Fatal(e)
				}
			case "missing-lock":
				if e := os.Remove(filepath.Join(dir, lockName)); e != nil {
					t.Fatal(e)
				}
			}
			other, e := Open(dir)
			if other != nil {
				_ = other.Close()
				t.Fatal("invalid store opened", kind, e)
			}
			if !errors.Is(e, ErrCorrupt) {
				t.Fatal("wrong refusal", kind, e)
			}
			if kind == "missing-state" {
				if _, e := os.Lstat(path); !errors.Is(e, os.ErrNotExist) {
					t.Fatal("missing state silently recreated")
				}
			} else if !bytes.Equal(body, fixtureBytes(t, dir)) {
				t.Fatal("refused catalog overwritten")
			}
			if kind == "missing-lock" {
				if _, e := os.Lstat(filepath.Join(dir, lockName)); !errors.Is(e, os.ErrNotExist) {
					t.Fatal("missing lock recreated")
				}
			}
		})
	}
}
func TestWorkspaceCatalogDurabilityAndUnknownPublication(t *testing.T) {
	t.Run("visible-sync-error", func(t *testing.T) {
		dir := privateFixture(t)
		c := mustOpen(t, dir)
		c.disk.hooks.sync = func(*os.Root) error { return errors.New("synthetic sync failure") }
		got, e := c.SetTagsContext(context.Background(), idA, 0, []string{"published"})
		if !errors.Is(e, ErrDurability) || got.TagRevision != 1 {
			t.Fatal(got, e)
		}
		rows, e := c.Read([]string{idA})
		if e != nil || rows[idA].TagRevision != 1 || rows[idA].Tags[0] != "published" {
			t.Fatal(rows, e)
		}
	})
	t.Run("canceled-after-visible-publication", func(t *testing.T) {
		dir := privateFixture(t)
		c := mustOpen(t, dir)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		c.disk.hooks.sync = func(r *os.Root) error { cancel(); return syncRoot(r) }
		got, e := c.SetTagsContext(ctx, idA, 0, []string{"published"})
		if e != nil || got.TagRevision != 1 {
			t.Fatal(got, e)
		}
		rows, e := c.Read([]string{idA})
		if e != nil || rows[idA].TagRevision != 1 {
			t.Fatal(rows, e)
		}
	})
	t.Run("ambiguous-rename", func(t *testing.T) {
		dir := privateFixture(t)
		c := mustOpen(t, dir)
		c.disk.hooks.replace = func(r *os.Root, from, to string) error {
			if e := r.Rename(from, to); e != nil {
				return e
			}
			return errors.New("synthetic uncertain native result")
		}
		if _, e := c.SetTagsContext(context.Background(), idA, 0, []string{"visible"}); !errors.Is(e, ErrPublicationUnconfirmed) {
			t.Fatal(e)
		}
		if _, e := c.Read([]string{idA}); !errors.Is(e, ErrCorrupt) {
			t.Fatal("uncertain state still exposed", e)
		}
		if e := c.Close(); e != nil {
			t.Fatal(e)
		}
		c = mustOpen(t, dir)
		rows, e := c.Read([]string{idA})
		if e != nil || rows[idA].TagRevision != 1 || rows[idA].Tags[0] != "visible" {
			t.Fatal("visible state not recoverable by reopen", rows, e)
		}
	})
}

func TestSharedTagContract(t *testing.T) {
	valid := [][]string{nil, {}, {"A", "a"}, {"👩‍💻", "a\u200Cb", "a\u200Db"}, {strings.Repeat("界", 32)}, {strings.Repeat("a", 48)}}
	for _, tags := range valid {
		if !ValidTags(tags) {
			t.Fatal("valid shared tag rejected", tags)
		}
	}
	invalid := [][]string{{"\u200Dx"}, {"x\u200D"}, {"\u200Cx"}, {"x\u200C"}, {"x\uFEFFy"}, {"x\u202Ey"}, {"x\u00ADy"}, {"x\u200By"}, {"\uFEFFa"}, {"x\n"}, {"x\u0085"}, {"x ", "x"}, {"x", "x"}, {""}, {string([]byte{0xed, 0xa0, 0x80})}, {strings.Repeat("界", 33)}, {strings.Repeat("a", 49)}, make([]string, 17)}
	for _, tags := range invalid {
		if ValidTags(tags) {
			t.Fatal("invalid shared tag accepted", tags)
		}
	}
}
