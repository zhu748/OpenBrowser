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
	"strings"
	"testing"
)

const rehearsalFile = "inert-preview-metadata-rehearsal.sqlite"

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
func rehearsalWrite(t *testing.T, s snapshot, source string) []byte {
	t.Helper()
	b, e := encodeMetadataSQLite(t.Context(), s, source)
	if e != nil {
		t.Fatal(e)
	}
	return b
}
func rehearsalSerialize(t *testing.T, c *sql.Conn) []byte {
	t.Helper()
	var b []byte
	if e := c.Raw(func(raw any) error { var e error; b, e = raw.(metadataSQLiteSerializer).Serialize(); return e }); e != nil {
		t.Fatal(e)
	}
	return b
}
func rehearsalRead(t *testing.T, b []byte, source string) (snapshot, error) {
	t.Helper()
	return decodeMetadataSQLite(t.Context(), b, source)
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
func assertRehearsalLockIdentity(t *testing.T, s *Store, prior rehearsalSourceFile) {
	t.Helper()
	if e := s.verifyLock(); e != nil {
		t.Fatal("lock identity unavailable", e)
	}
	held, e := s.lock.Stat()
	if e != nil || prior.info == nil || !os.SameFile(prior.info, held) || prior.info.Size() != held.Size() || prior.info.Mode() != held.Mode() {
		t.Fatal("held source lock changed", e)
	}
	visible, e := s.root.Lstat(lockName)
	if e != nil || !os.SameFile(held, visible) {
		t.Fatal("visible source lock changed", e)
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
	// Windows uses a real byte-range lock; a second handle cannot read
	// its bytes while held. Take identical whole-tree byte/identity proofs
	// only across normal close boundaries on every platform. During the
	// operation prove the held lock is the original visible file and busy.
	before := rehearsalTree(t, root)
	s, e = Open(root)
	if e != nil {
		t.Fatal(e)
	}
	defer s.Close()
	assertRehearsalLockIdentity(t, s, before[lockName])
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
		if e := c.Raw(func(driver any) error {
			return driver.(metadataSQLiteSerializer).Deserialize(append([]byte(nil), raw...))
		}); e != nil {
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
	assertRehearsalLockIdentity(t, s, before[lockName])
	if e = s.Close(); e != nil {
		t.Fatal(e)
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
		if e := c.Raw(func(raw any) error { return raw.(metadataSQLiteSerializer).Deserialize(append([]byte(nil), b...)) }); e != nil {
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

func TestSyntheticSQLiteMetadataRehearsalCodecContracts(t *testing.T) {
	s := emptySnapshot()
	digest := strings.Repeat("d", 64)
	for _, id := range []string{strings.Repeat("f", 32), strings.Repeat("a", 32)} {
		s.Groups[id] = Group{ID: id, Name: "synthetic codec", Revision: maxRevisions}
	}
	first := rehearsalWrite(t, s, digest)
	second := rehearsalWrite(t, s.copy(), digest)
	if !bytes.Equal(first, second) {
		t.Fatal("fixed codec input did not produce deterministic bytes")
	}
	before := bytes.Clone(first)
	got, e := decodeMetadataSQLite(t.Context(), first, digest)
	if e != nil || !reflect.DeepEqual(s, got) || !bytes.Equal(first, before) {
		t.Fatal("roundtrip changed prior data", e)
	}
	got.Groups[strings.Repeat("f", 32)] = Group{}
	if !s.validate() {
		t.Fatal("decoded snapshot aliases input")
	}
	for _, i := range []int{16, 18, 28, 60, 68} {
		damaged := bytes.Clone(first)
		damaged[i] ^= 0xff
		if _, e := decodeMetadataSQLite(t.Context(), damaged, digest); !errors.Is(e, ErrCorrupt) {
			t.Fatal("damaged SQLite header accepted", i, e)
		}
	}
	for _, bad := range [][]byte{nil, first[:4095], make([]byte, maxStateSize+4096)} {
		if _, e := decodeMetadataSQLite(t.Context(), bad, digest); !errors.Is(e, ErrCorrupt) {
			t.Fatal("invalid SQLite length accepted", e)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if b, e := encodeMetadataSQLite(ctx, s, digest); !errors.Is(e, context.Canceled) || b != nil {
		t.Fatal("canceled encoder returned candidate", e)
	}
	if got, e := decodeMetadataSQLite(ctx, first, digest); !errors.Is(e, context.Canceled) || got.Groups != nil {
		t.Fatal("canceled decoder returned candidate", e)
	}
	if b, e := encodeMetadataSQLite(t.Context(), s, "wrong"); !errors.Is(e, ErrInvalid) || b != nil {
		t.Fatal("bad digest accepted", e)
	}
	if b, e := encodeMetadataSQLite(t.Context(), snapshot{}, digest); !errors.Is(e, ErrInvalid) || b != nil {
		t.Fatal("invalid snapshot accepted", e)
	}
}
