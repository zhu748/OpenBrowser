package profiledb

// This is a synthetic fixture-only relational round-trip experiment, not a
// storage engine, migration API, recovery utility, or application data root.
import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"

	_ "modernc.org/sqlite"
)

const rehearsalAppID = 1329746002
const rehearsalFile = "inert-preview-metadata-rehearsal.sqlite"

var rehearsalDDL = []string{
	"CREATE TABLE metadata(singleton INTEGER PRIMARY KEY CHECK(singleton=1), source_schema INTEGER NOT NULL CHECK(source_schema=2), source_sha TEXT NOT NULL, high_water INTEGER NOT NULL CHECK(high_water BETWEEN 0 AND 9007199254740991)) STRICT",
	"CREATE TABLE groups(id TEXT PRIMARY KEY, name TEXT NOT NULL, revision INTEGER NOT NULL) WITHOUT ROWID, STRICT",
	"CREATE TABLE profiles(id TEXT PRIMARY KEY, name TEXT NOT NULL, group_id TEXT REFERENCES groups(id) ON DELETE RESTRICT, family TEXT NOT NULL, version TEXT NOT NULL, kernel_digest TEXT NOT NULL, data_dir TEXT NOT NULL UNIQUE, revision INTEGER NOT NULL, number INTEGER UNIQUE CHECK(number>0), favorite INTEGER NOT NULL CHECK(favorite IN (0,1)), remark TEXT NOT NULL, archived INTEGER NOT NULL CHECK(archived IN (0,1)), blank_page INTEGER NOT NULL CHECK(blank_page IN (0,1))) WITHOUT ROWID, STRICT",
	"CREATE TABLE retired_dirs(id TEXT PRIMARY KEY) WITHOUT ROWID, STRICT",
	"CREATE TABLE group_batches(manifest TEXT PRIMARY KEY, source_sha TEXT NOT NULL, plan_sha TEXT NOT NULL) WITHOUT ROWID, STRICT",
	"CREATE TABLE group_receipts(manifest TEXT NOT NULL REFERENCES group_batches(manifest), target_id TEXT NOT NULL UNIQUE, name_sha TEXT NOT NULL, PRIMARY KEY(manifest,target_id)) WITHOUT ROWID, STRICT",
	"CREATE TABLE profile_receipts(source_key TEXT PRIMARY KEY, source_sha TEXT NOT NULL, plan_sha TEXT NOT NULL, source_row TEXT NOT NULL, review_sha TEXT NOT NULL, tree_sha TEXT NOT NULL, target_id TEXT NOT NULL UNIQUE, initial_dir TEXT NOT NULL UNIQUE, draft_sha TEXT NOT NULL, group_revision INTEGER NOT NULL, number INTEGER UNIQUE CHECK(number>0)) WITHOUT ROWID, STRICT",
}

type rehearsalCodec interface {
	Serialize() ([]byte, error)
	Deserialize([]byte) error
}

func rehearsalConn(t *testing.T) *sql.Conn {
	t.Helper()
	db, e := sql.Open("sqlite", ":memory:")
	if e != nil {
		t.Fatal(e)
	}
	db.SetMaxOpenConns(1)
	c, e := db.Conn(t.Context())
	if e != nil {
		db.Close()
		t.Fatal(e)
	}
	t.Cleanup(func() { c.Close(); db.Close() })
	return c
}
func rehearsalExec(t *testing.T, x interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
}, q string, a ...any) {
	t.Helper()
	if _, e := x.ExecContext(t.Context(), q, a...); e != nil {
		t.Fatal(e)
	}
}
func rehearsalNull(s string) any {
	if s == "" {
		return nil
	}
	return s
}
func rehearsalNum(n uint64) any {
	if n == 0 {
		return nil
	}
	return n
}
func rehearsalWrite(t *testing.T, s snapshot, source string) []byte {
	t.Helper()
	if !s.validate() {
		t.Fatal("invalid synthetic source")
	}
	c := rehearsalConn(t)
	for _, q := range []string{"PRAGMA trusted_schema=OFF", "PRAGMA foreign_keys=ON", "PRAGMA temp_store=MEMORY", "PRAGMA page_size=4096", "PRAGMA max_page_count=8192", "PRAGMA user_version=1", "PRAGMA application_id=1329746002"} {
		rehearsalExec(t, c, q)
	}
	tx, e := c.BeginTx(t.Context(), nil)
	if e != nil {
		t.Fatal(e)
	}
	defer tx.Rollback()
	for _, q := range rehearsalDDL {
		rehearsalExec(t, tx, q)
	}
	rehearsalExec(t, tx, "INSERT INTO metadata VALUES(1,?,?,?)", s.Schema, source, s.PreviewNumberHighWater)
	for id, g := range s.Groups {
		rehearsalExec(t, tx, "INSERT INTO groups VALUES(?,?,?)", id, g.Name, g.Revision)
	}
	for id, p := range s.Profiles {
		rehearsalExec(t, tx, "INSERT INTO profiles VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)", id, p.Name, rehearsalNull(p.GroupID), p.Family, p.Version, p.KernelDigest, p.DataDirID, p.Revision, rehearsalNum(p.PreviewNumber), p.Favorite, p.Remark, p.Archived, bool(p.OpenBlankPage))
	}
	for id := range s.RetiredDataDirs {
		rehearsalExec(t, tx, "INSERT INTO retired_dirs VALUES(?)", id)
	}
	for key, p := range s.GroupImports {
		rehearsalExec(t, tx, "INSERT INTO group_batches VALUES(?,?,?)", key, p.SourceSHA256, p.PlanSHA256)
		for _, r := range p.Groups {
			rehearsalExec(t, tx, "INSERT INTO group_receipts VALUES(?,?,?)", key, r.ID, r.NameSHA256)
		}
	}
	for key, p := range s.ProfileImports {
		rehearsalExec(t, tx, "INSERT INTO profile_receipts VALUES(?,?,?,?,?,?,?,?,?,?,?)", key, p.SourceSHA256, p.PlanSHA256, p.SourceRow, p.ReviewSHA256, p.TargetTreeSHA256, p.TargetProfileID, p.InitialDataDirID, p.InitialDraftSHA256, p.TargetGroupRevision, rehearsalNum(p.PreviewNumber))
	}
	if e = tx.Commit(); e != nil {
		t.Fatal(e)
	}
	return rehearsalSerialize(t, c)
}
func rehearsalSerialize(t *testing.T, c *sql.Conn) []byte {
	t.Helper()
	var b []byte
	if e := c.Raw(func(raw any) error { var e error; b, e = raw.(rehearsalCodec).Serialize(); return e }); e != nil {
		t.Fatal(e)
	}
	return b
}
func rehearsalRead(t *testing.T, b []byte, source string) (snapshot, error) {
	t.Helper()
	bad := func() (snapshot, error) { return snapshot{}, ErrCorrupt }
	if len(b) < 4096 || len(b) > maxStateSize || len(b)%4096 != 0 || string(b[:16]) != "SQLite format 3\x00" || b[18] != 1 || b[19] != 1 {
		return bad()
	}
	c := rehearsalConn(t)
	if e := c.Raw(func(raw any) error { return raw.(rehearsalCodec).Deserialize(b) }); e != nil {
		return bad()
	}
	for _, q := range []string{"PRAGMA trusted_schema=OFF", "PRAGMA foreign_keys=ON", "PRAGMA query_only=ON"} {
		if _, e := c.ExecContext(t.Context(), q); e != nil {
			return bad()
		}
	}
	var id, version int
	if c.QueryRowContext(t.Context(), "PRAGMA application_id").Scan(&id) != nil || id != rehearsalAppID || c.QueryRowContext(t.Context(), "PRAGMA user_version").Scan(&version) != nil || version != 1 {
		return bad()
	}
	query := func(q string, scan func(*sql.Rows) error) error {
		rows, e := c.QueryContext(t.Context(), q)
		if e != nil {
			return e
		}
		defer rows.Close()
		count := 0
		for rows.Next() {
			count++
			if count > maxRows {
				return ErrCorrupt
			}
			if e = scan(rows); e != nil {
				return e
			}
		}
		return rows.Err()
	}
	var schema []string
	var indexes []string
	if e := query("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY name", func(r *sql.Rows) error {
		var kind, name, table string
		var q sql.NullString
		if e := r.Scan(&kind, &name, &table, &q); e != nil {
			return e
		}
		if kind == "table" && name == table && q.Valid {
			schema = append(schema, q.String)
			return nil
		}
		if kind == "index" && !q.Valid {
			indexes = append(indexes, table+":"+name)
			return nil
		}
		return ErrCorrupt
	}); e != nil {
		return bad()
	}
	want := append([]string(nil), rehearsalDDL...)
	sort.Strings(want)
	sort.Strings(schema)
	sort.Strings(indexes)
	wantIndexes := []string{"group_receipts:sqlite_autoindex_group_receipts_1", "profile_receipts:sqlite_autoindex_profile_receipts_2", "profile_receipts:sqlite_autoindex_profile_receipts_3", "profile_receipts:sqlite_autoindex_profile_receipts_4", "profiles:sqlite_autoindex_profiles_2", "profiles:sqlite_autoindex_profiles_3"}
	if !reflect.DeepEqual(schema, want) || !reflect.DeepEqual(indexes, wantIndexes) {
		return bad()
	}
	count := 0
	if e := query("PRAGMA integrity_check(1)", func(r *sql.Rows) error {
		count++
		var msg string
		if e := r.Scan(&msg); e != nil || msg != "ok" {
			return ErrCorrupt
		}
		return nil
	}); e != nil || count != 1 {
		return bad()
	}
	if e := query("PRAGMA foreign_key_check", func(*sql.Rows) error { return ErrCorrupt }); e != nil {
		return bad()
	}
	s := emptySnapshot()
	count = 0
	if e := query("SELECT source_schema,source_sha,high_water FROM metadata", func(r *sql.Rows) error {
		count++
		var hash string
		if e := r.Scan(&s.Schema, &hash, &s.PreviewNumberHighWater); e != nil || hash != source {
			return ErrCorrupt
		}
		return nil
	}); e != nil || count != 1 {
		return bad()
	}
	if e := query("SELECT id,name,revision FROM groups", func(r *sql.Rows) error {
		var g Group
		if e := r.Scan(&g.ID, &g.Name, &g.Revision); e != nil {
			return e
		}
		s.Groups[g.ID] = g
		return nil
	}); e != nil {
		return bad()
	}
	if e := query("SELECT id,name,group_id,family,version,kernel_digest,data_dir,revision,number,favorite,remark,archived,blank_page FROM profiles", func(r *sql.Rows) error {
		var p Profile
		var group sql.NullString
		var number sql.NullInt64
		var blank bool
		if e := r.Scan(&p.ID, &p.Name, &group, &p.Family, &p.Version, &p.KernelDigest, &p.DataDirID, &p.Revision, &number, &p.Favorite, &p.Remark, &p.Archived, &blank); e != nil {
			return e
		}
		p.GroupID = group.String
		p.PreviewNumber = uint64(number.Int64)
		p.OpenBlankPage = BlankPagePreference(blank)
		s.Profiles[p.ID] = p
		return nil
	}); e != nil {
		return bad()
	}
	if e := query("SELECT id FROM retired_dirs", func(r *sql.Rows) error {
		var id string
		if e := r.Scan(&id); e != nil {
			return e
		}
		s.RetiredDataDirs[id] = true
		return nil
	}); e != nil {
		return bad()
	}
	if e := query("SELECT manifest,source_sha,plan_sha FROM group_batches", func(r *sql.Rows) error {
		var id string
		var p groupImportProof
		if e := r.Scan(&id, &p.SourceSHA256, &p.PlanSHA256); e != nil {
			return e
		}
		if s.GroupImports == nil {
			s.GroupImports = groupImportLedger{}
		}
		s.GroupImports[id] = p
		return nil
	}); e != nil {
		return bad()
	}
	if e := query("SELECT manifest,target_id,name_sha FROM group_receipts ORDER BY manifest,target_id", func(r *sql.Rows) error {
		var id string
		var p groupImportRowProof
		if e := r.Scan(&id, &p.ID, &p.NameSHA256); e != nil {
			return e
		}
		batch, exists := s.GroupImports[id]
		if !exists {
			return ErrCorrupt
		}
		batch.Groups = append(batch.Groups, p)
		s.GroupImports[id] = batch
		return nil
	}); e != nil {
		return bad()
	}
	if e := query("SELECT source_key,source_sha,plan_sha,source_row,review_sha,tree_sha,target_id,initial_dir,draft_sha,group_revision,number FROM profile_receipts", func(r *sql.Rows) error {
		var id string
		var p profileImportProof
		var number sql.NullInt64
		if e := r.Scan(&id, &p.SourceSHA256, &p.PlanSHA256, &p.SourceRow, &p.ReviewSHA256, &p.TargetTreeSHA256, &p.TargetProfileID, &p.InitialDataDirID, &p.InitialDraftSHA256, &p.TargetGroupRevision, &number); e != nil {
			return e
		}
		p.PreviewNumber = uint64(number.Int64)
		if s.ProfileImports == nil {
			s.ProfileImports = profileImportLedger{}
		}
		s.ProfileImports[id] = p
		return nil
	}); e != nil {
		return bad()
	}
	if !s.validate() {
		return bad()
	}
	return s, nil
}

// The test's synthetic source is held open under the real lifetime lock.
// This reads fixed bytes through the store's checked handle, not arbitrary
// paths, and never invokes a write operation.
func rehearsalCapture(t *testing.T, s *Store) (snapshot, string) {
	t.Helper()
	s.mu.Lock()
	defer s.mu.Unlock()
	if e := s.checkState(); e != nil {
		t.Fatal(e)
	}
	body, proof, e := readFileProof(s.root, stateName, true)
	if e != nil {
		t.Fatal(e)
	}
	defer proof.release()
	if !s.proof.matches(proof) {
		t.Fatal("source changed")
	}
	v, e := decodeState(body)
	if e != nil {
		t.Fatal(e)
	}
	if e = s.checkState(); e != nil {
		t.Fatal(e)
	}
	hash := sha256.Sum256(body)
	return v, hex.EncodeToString(hash[:])
}

type rehearsalSourceFile struct {
	info fs.FileInfo
	hash [32]byte
}

func rehearsalTree(t *testing.T, root string) map[string]rehearsalSourceFile {
	t.Helper()
	m := map[string]rehearsalSourceFile{}
	e := filepath.WalkDir(root, func(path string, d fs.DirEntry, e error) error {
		if e != nil {
			return e
		}
		i, e := os.Lstat(path)
		if e != nil {
			return e
		}
		r, e := filepath.Rel(root, path)
		if e != nil {
			return e
		}
		var h [32]byte
		if i.Mode().IsRegular() {
			b, e := os.ReadFile(path)
			if e != nil {
				return e
			}
			h = sha256.Sum256(b)
		} else if !i.IsDir() {
			return ErrCorrupt
		}
		m[r] = rehearsalSourceFile{i, h}
		return nil
	})
	if e != nil {
		t.Fatal(e)
	}
	return m
}

// Only the locally generated test fixture calls this helper. O_EXCL and
// the held root prevent following a conflicting target. No retry or cleanup
// on a failed flush; the test temp root remains disposable, not authoritative.
func rehearsalPublish(ctx context.Context, target string, b []byte) error {
	if e := ctx.Err(); e != nil {
		return e
	}
	i, e := os.Lstat(target)
	if e != nil || !safeDir(i) {
		return ErrCorrupt
	}
	r, e := os.OpenRoot(target)
	if e != nil {
		return e
	}
	defer r.Close()
	held, e := r.Stat(".")
	if e != nil || !os.SameFile(i, held) {
		return ErrCorrupt
	}
	entries, e := fs.ReadDir(r.FS(), ".")
	if e != nil || len(entries) != 0 {
		return ErrCorrupt
	}
	f, e := r.OpenFile(rehearsalFile, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if e != nil {
		return e
	}
	defer f.Close()
	n, e := f.Write(b)
	if e != nil {
		return e
	}
	if n != len(b) {
		return ErrCorrupt
	}
	if e = f.Sync(); e != nil {
		return e
	}
	ownedFile, e := f.Stat()
	if e != nil {
		return e
	}
	visible, e := r.Lstat(rehearsalFile)
	if e != nil || !privateRegular(visible) || !os.SameFile(ownedFile, visible) {
		return ErrCorrupt
	}
	current, e := os.Lstat(target)
	if e != nil || !os.SameFile(i, current) {
		return ErrCorrupt
	}
	return f.Close()
}
func TestSyntheticSQLiteMetadataRehearsalPublicationGuards(t *testing.T) {
	target := t.TempDir()
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if e := rehearsalPublish(ctx, target, []byte("synthetic")); !errors.Is(e, context.Canceled) {
		t.Fatal("cancellation not honored", e)
	}
	if rows, e := os.ReadDir(target); e != nil || len(rows) != 0 {
		t.Fatal("canceled publication wrote a file", e)
	}
	external := filepath.Join(t.TempDir(), "sentinel")
	if e := os.WriteFile(external, []byte("unchanged synthetic bytes"), 0600); e != nil {
		t.Fatal(e)
	}
	if e := os.Symlink(external, filepath.Join(target, rehearsalFile)); e != nil {
		// Symlink creation can require privileges on Windows. Still test
		// rejection of a conflicting regular file, not a weaker success claim.
		if e = os.WriteFile(filepath.Join(target, rehearsalFile), []byte("conflict"), 0600); e != nil {
			t.Fatal(e)
		}
		t.Log("symlink fixture unavailable; regular conflict tested")
	}
	if e := rehearsalPublish(t.Context(), target, []byte("would overwrite")); !errors.Is(e, ErrCorrupt) {
		t.Fatal("conflicting leaf accepted", e)
	}
	if string(content(t, external)) != "unchanged synthetic bytes" {
		t.Fatal("external fixture changed")
	}
}
func TestSyntheticSQLiteMetadataRehearsal(t *testing.T) {
	s, root := fresh(t)
	batch := reviewedFixtureBatch()
	if _, e := s.ApplyReviewedGroupBatchContext(t.Context(), batch); !groupImportVisible(e) {
		t.Fatal(e)
	}
	if e := s.DeleteGroup(batch.Groups[1].ID, 1); e != nil {
		t.Fatal(e)
	}
	if _, e := s.UpdateGroup(batch.Groups[0].ID, 1, "新分组"); e != nil {
		t.Fatal(e)
	}
	a := simple()
	a.Name = "合成 🧪"
	a.GroupID = batch.Groups[0].ID
	p, e := s.CreateProfile(a)
	if e != nil {
		t.Fatal(e)
	}
	dir, e := s.PrepareDataDir(p.ID, p.Revision)
	if e != nil {
		t.Fatal(e)
	}
	marker(t, dir, "opaque synthetic payload not copied")
	p, e = s.SetProfileFavorite(p.ID, p.Revision, true)
	if e != nil {
		t.Fatal(e)
	}
	p, e = s.SetProfileRemark(p.ID, p.Revision, "合成备注 🌿")
	if e != nil {
		t.Fatal(e)
	}
	p, e = s.SetProfileOpenBlankPage(p.ID, p.Revision, true)
	if e != nil {
		t.Fatal(e)
	}
	candidate, e := s.PrepareGeneration(p.ID, p.Revision, bumped(p))
	if e != nil {
		t.Fatal(e)
	}
	marker(t, candidate.Directory(), "different synthetic generation")
	p, e = s.CommitGeneration(candidate, verifyMarker("different synthetic generation"))
	if e != nil {
		t.Fatal(e)
	}
	orphan, e := s.PrepareGeneration(p.ID, p.Revision, KernelPin{Family: p.Family, Version: "151.0.1", KernelDigest: strings.Repeat("c", 64)})
	if e != nil {
		t.Fatal(e)
	}
	s.DiscardGeneration(orphan)
	p, e = s.SetProfileArchived(t.Context(), p.ID, p.Revision, true)
	if e != nil {
		t.Fatal(e)
	}
	imp := reviewedProfileFixture("Removed historical import")
	r, e := s.ApplyReviewedProfileImportContext(t.Context(), imp)
	expectProfileImportPublication(t, r, e)
	if e = s.DeleteProfile(r.TargetProfileID, 1); e != nil {
		t.Fatal(e)
	}
	imp.SourceKey = strings.Repeat("f", 64)
	imp.Draft.Name = "Still active import"
	r, e = s.ApplyReviewedProfileImportContext(t.Context(), imp)
	expectProfileImportPublication(t, r, e)
	stale, e := s.CreateProfile(simple())
	if e != nil {
		t.Fatal(e)
	}
	if e = s.DeleteProfile(stale.ID, stale.Revision); e != nil {
		t.Fatal(e)
	}
	if e = s.Close(); e != nil {
		t.Fatal(e)
	}
	s, e = Open(root)
	if e != nil {
		t.Fatal(e)
	}
	defer s.Close()
	before := rehearsalTree(t, root)
	if another, e := Open(root); !errors.Is(e, ErrBusy) {
		if another != nil {
			another.Close()
		}
		t.Fatal("second source owner admitted", e)
	}
	state, digest := rehearsalCapture(t, s)
	b := rehearsalWrite(t, state, digest)
	if !state.RetiredDataDirs[filepath.Base(dir)] || state.RetiredDataDirs[orphan.DataDirID()] || state.Profiles[p.ID].DataDirID == orphan.DataDirID() {
		t.Fatal("generation/orphan fixture not distinct")
	}
	target := t.TempDir()
	if e = rehearsalPublish(t.Context(), target, b); e != nil {
		t.Fatal(e)
	}
	raw, e := os.ReadFile(filepath.Join(target, rehearsalFile))
	if e != nil || !bytes.Equal(b, raw) {
		t.Fatal("target changed", e)
	}
	got, e := rehearsalRead(t, raw, digest)
	if e != nil || !reflect.DeepEqual(state, got) {
		t.Fatal("semantic mismatch", e)
	}
	// Historic receipts refer to deleted or modified targets; SQL foreign
	// keys alone cannot protect that semantic domain. Exercise full validator.
	for _, q := range []string{
		"UPDATE profile_receipts SET number=9007199254740991 WHERE source_key=(SELECT min(source_key) FROM profile_receipts)",
		"UPDATE profile_receipts SET initial_dir='not-a-directory-id' WHERE source_key=(SELECT min(source_key) FROM profile_receipts)",
		"DELETE FROM retired_dirs WHERE id IN (SELECT initial_dir FROM profile_receipts)",
		"DELETE FROM group_receipts",
	} {
		c := rehearsalConn(t)
		if e := c.Raw(func(driver any) error { return driver.(rehearsalCodec).Deserialize(append([]byte(nil), raw...)) }); e != nil {
			t.Fatal(e)
		}
		rehearsalExec(t, c, q)
		if _, e := rehearsalRead(t, rehearsalSerialize(t, c), digest); !errors.Is(e, ErrCorrupt) {
			t.Fatal("invalid historical ledger accepted", q)
		}
	}
	if !bytes.Equal(content(t, filepath.Join(target, rehearsalFile)), b) {
		t.Fatal("readback changed bytes")
	}
	if current, hash := rehearsalCapture(t, s); hash != digest || !reflect.DeepEqual(current, state) {
		t.Fatal("source changed during rehearsal")
	}
	if e = rehearsalPublish(t.Context(), target, b); !errors.Is(e, ErrCorrupt) {
		t.Fatal("existing target overwritten", e)
	}
	if other, e := Open(target); !errors.Is(e, ErrCorrupt) {
		if other != nil {
			other.Close()
		}
		t.Fatal("inert SQLite accepted by production store", e)
	}
	if files, e := os.ReadDir(target); e != nil || len(files) != 1 || files[0].Name() != rehearsalFile {
		t.Fatal("unexpected target layout", e)
	}
	after := rehearsalTree(t, root)
	if len(before) != len(after) {
		t.Fatal("source layout changed")
	}
	for path, prior := range before {
		now, ok := after[path]
		if !ok || !os.SameFile(prior.info, now.info) || prior.hash != now.hash || prior.info.Mode() != now.info.Mode() {
			t.Fatal("source identity/content changed")
		}
	}
}
func TestSyntheticSQLiteMetadataRehearsalValidation(t *testing.T) {
	s := emptySnapshot()
	s.PreviewNumberHighWater = maxRevisions
	g := Group{ID: strings.Repeat("1", 32), Name: "synthetic", Revision: 1}
	s.Groups[g.ID] = g
	p := Profile{ID: strings.Repeat("2", 32), ProfileDraft: simple(), DataDirID: strings.Repeat("3", 32), Revision: 1}
	p.GroupID = g.ID
	s.Profiles[p.ID] = p
	digest := strings.Repeat("a", 64)
	b := rehearsalWrite(t, s, digest)
	if got, e := rehearsalRead(t, b, digest); e != nil || !reflect.DeepEqual(s, got) {
		t.Fatal("unassigned number or high-water lost", e)
	}
	if _, e := rehearsalRead(t, b, strings.Repeat("b", 64)); !errors.Is(e, ErrCorrupt) {
		t.Fatal("wrong source accepted")
	}
	for _, q := range []string{"PRAGMA user_version=2", "CREATE TABLE unexpected(x TEXT) STRICT", "UPDATE profiles SET group_id='missing'", "UPDATE metadata SET high_water=0; UPDATE profiles SET number=1", "INSERT INTO retired_dirs SELECT data_dir FROM profiles"} {
		c := rehearsalConn(t)
		if e := c.Raw(func(raw any) error { return raw.(rehearsalCodec).Deserialize(append([]byte(nil), b...)) }); e != nil {
			t.Fatal(e)
		}
		rehearsalExec(t, c, "PRAGMA foreign_keys=OFF")
		rehearsalExec(t, c, q)
		if _, e := rehearsalRead(t, rehearsalSerialize(t, c), digest); !errors.Is(e, ErrCorrupt) {
			t.Fatal("invalid SQLite metadata accepted", q)
		}
	}
	for _, raw := range [][]byte{[]byte(`{"schema":1,"groups":{},"profiles":{},"retiredDataDirs":{}}`), []byte(`{"schema":2,"schema":2,"groups":{},"profiles":{},"retiredDataDirs":{}}`), []byte(`{"schema":2,"groups":{},"profiles":{},"retiredDataDirs":{},"unknown":1}`), []byte(`{"schema":2,"groups":{},"profiles":{},"retiredDataDirs":{},"profileImports":null}`)} {
		if _, e := decodeState(raw); !errors.Is(e, ErrCorrupt) {
			t.Fatal("invalid JSON source accepted")
		}
	}
	raw, e := json.Marshal(s)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = decodeState(raw); e != nil {
		t.Fatal(e)
	}
}
