package profiledb

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

func TestFavoriteLegacyPreviewDefaultAndNoOp(t *testing.T) {
	s, root := fresh(t)
	p, e := s.CreateProfile(simple())
	if e != nil || p.Favorite {
		t.Fatal(p, e)
	}
	legacyShape := content(t, filepath.Join(root, stateName))
	// The old schema-2 writer had no favorite field. Zero/false omission
	// leaves exactly that legacy profile record shape readable unchanged.
	if bytes.Contains(legacyShape, []byte(`"favorite"`)) {
		t.Fatal("false favorite changed prior serialized shape")
	}
	s.Close()
	reopened, e := Open(root)
	if e != nil {
		t.Fatal(e)
	}
	defer reopened.Close()
	before, e := reopened.GetProfile(p.ID)
	if e != nil || before != p || before.Favorite {
		t.Fatal("prior snapshot did not default false", e)
	}
	same, e := reopened.SetProfileFavorite(p.ID, p.Revision, false)
	if e != nil || same != p || !bytes.Equal(legacyShape, content(t, filepath.Join(root, stateName))) {
		t.Fatal("same-value mutation rewrote prior record", e)
	}
	if got, e := reopened.SetProfileFavorite(p.ID, p.Revision+1, false); !errors.Is(e, ErrStale) || got != (Profile{}) {
		t.Fatal("same-value stale bypassed revision", e)
	}
	star, e := reopened.SetProfileFavorite(p.ID, p.Revision, true)
	if e != nil || !star.Favorite || star.Revision != p.Revision+1 {
		t.Fatal(star, e)
	}
	encoded := content(t, filepath.Join(root, stateName))
	if !bytes.Contains(encoded, []byte(`"favorite":true`)) {
		t.Fatal("true favorite not persisted")
	}
	if _, e := decodeState(bytes.Replace(encoded, []byte(`"favorite":true`), []byte(`"favorite":"true"`), 1)); !errors.Is(e, ErrCorrupt) {
		t.Fatal("non-boolean favorite accepted", e)
	}
	reopened.Close()
	again, e := Open(root)
	if e != nil {
		t.Fatal(e)
	}
	defer again.Close()
	got, e := again.GetProfile(p.ID)
	if e != nil || got != star {
		t.Fatal("favorite failed reopen", e)
	}
	unstar, e := again.SetProfileFavorite(star.ID, star.Revision, false)
	if e != nil || unstar.Favorite || unstar.Revision != star.Revision+1 {
		t.Fatal(unstar, e)
	}
	if bytes.Contains(content(t, filepath.Join(root, stateName)), []byte(`"favorite"`)) {
		t.Fatal("false persisted instead of omission")
	}
}
func TestFavoriteOnlyOneRecordAndConcurrentRevisions(t *testing.T) {
	s, root := fresh(t)
	group, e := s.CreateGroup("Local metadata group")
	if e != nil {
		t.Fatal(e)
	}
	d := simple()
	d.GroupID = group.ID
	p, e := s.CreateProfile(d)
	if e != nil {
		t.Fatal(e)
	}
	other, e := s.CreateProfile(simple())
	if e != nil {
		t.Fatal(e)
	}
	dir, e := s.PrepareDataDir(p.ID, p.Revision)
	if e != nil {
		t.Fatal(e)
	}
	marker(t, dir, "original synthetic data")
	original := content(t, filepath.Join(root, stateName))
	type result struct {
		p Profile
		e error
	}
	out := make(chan result, 2)
	var wg sync.WaitGroup
	for range 2 {
		wg.Add(1)
		go func() { defer wg.Done(); v, e := s.SetProfileFavorite(p.ID, p.Revision, true); out <- result{v, e} }()
	}
	wg.Wait()
	close(out)
	next := p
	next.Favorite = true
	next.Revision++
	ok, stale := 0, 0
	for r := range out {
		switch {
		case r.e == nil && r.p == next:
			ok++
		case errors.Is(r.e, ErrStale) && r.p == (Profile{}):
			stale++
		default:
			t.Fatal("unexpected concurrent result", r.e, r.p)
		}
	}
	if ok != 1 || stale != 1 {
		t.Fatal("revision contention not serialized", ok, stale)
	}
	if got, e := s.GetProfile(p.ID); e != nil || got != next {
		t.Fatal(got, e)
	}
	if got, e := s.GetProfile(other.ID); e != nil || got != other {
		t.Fatal("unrelated profile changed", e)
	}
	if got, e := s.GetGroup(group.ID); e != nil || got != group {
		t.Fatal("group changed", e)
	}
	if len(s.state.RetiredDataDirs) != 0 {
		t.Fatal("favorite retired data directory")
	}
	if got, e := s.PrepareDataDir(p.ID, next.Revision); e != nil || got != dir {
		t.Fatal("data directory changed", e)
	}
	if string(content(t, filepath.Join(dir, fixtureName))) != "original synthetic data" {
		t.Fatal("browser payload changed")
	}
	if bytes.Equal(original, content(t, filepath.Join(root, stateName))) {
		t.Fatal("changed favorite not durable")
	}
	unchanged := content(t, filepath.Join(root, stateName))
	if got, e := s.SetProfileFavorite(next.ID, next.Revision, true); e != nil || got != next || !bytes.Equal(unchanged, content(t, filepath.Join(root, stateName))) {
		t.Fatal("no-op updated revision or bytes", e)
	}
}
func TestFavoritePreservedAcrossRenameAndCOW(t *testing.T) {
	s, _, p, pending := prepared(t)
	star, e := s.SetProfileFavorite(p.ID, p.Revision, true)
	if e != nil {
		t.Fatal(e)
	}
	// A generation reserved against the previous exact record must not
	// activate now that even local display metadata advanced the revision.
	if got, e := s.CommitGeneration(pending, verifyMarker("copied backup")); !errors.Is(e, ErrStale) || got != (Profile{}) {
		t.Fatal("stale candidate activated", e)
	}
	if got, e := s.GetProfile(p.ID); e != nil || got != star || got.DataDirID != p.DataDirID || got.ProfileDraft.Pin() != p.ProfileDraft.Pin() {
		t.Fatal("favorite switched pin", e)
	}
	d := star.ProfileDraft
	d.Name = "Renamed favorite"
	renamed, e := s.UpdateProfile(star.ID, star.Revision, d)
	if e != nil || !renamed.Favorite || renamed.Revision != star.Revision+1 {
		t.Fatal("rename lost favorite", e)
	}
	c, e := s.PrepareGeneration(renamed.ID, renamed.Revision, bumped(renamed))
	if e != nil {
		t.Fatal(e)
	}
	marker(t, c.Directory(), "favorite COW copy")
	moved, e := s.CommitGeneration(c, verifyMarker("favorite COW copy"))
	if e != nil || !moved.Favorite || moved.DataDirID == renamed.DataDirID || moved.Revision != renamed.Revision+1 {
		t.Fatal("COW lost favorite or generation", e)
	}
	rollback, e := s.PrepareGeneration(moved.ID, moved.Revision, p.ProfileDraft.Pin())
	if e != nil {
		t.Fatal(e)
	}
	marker(t, rollback.Directory(), "favorite restored payload")
	restored, e := s.CommitGeneration(rollback, verifyMarker("favorite restored payload"))
	if e != nil || !restored.Favorite || restored.ProfileDraft.Pin() != p.ProfileDraft.Pin() || restored.DataDirID == p.DataDirID || restored.DataDirID == moved.DataDirID {
		t.Fatal("rollback lost favorite or reused data", e)
	}
	if string(content(t, filepath.Join(c.SourceDirectory(), fixtureName))) != "original" {
		t.Fatal("original payload changed")
	}
}
func TestFavoritePublicationReceiptSemantics(t *testing.T) {
	t.Run("prepublication failure", func(t *testing.T) {
		s, root := fresh(t)
		p, e := s.CreateProfile(simple())
		if e != nil {
			t.Fatal(e)
		}
		prior := content(t, filepath.Join(root, stateName))
		s.beforePublish = func(*Store, string) error { return errors.New("synthetic fault before rename") }
		r, e := s.SetProfileFavorite(p.ID, p.Revision, true)
		if e == nil || r != (Profile{}) || errors.Is(e, ErrDurabilityUncertain) || !bytes.Equal(prior, content(t, filepath.Join(root, stateName))) {
			t.Fatal("prepublication failure returned false receipt", e)
		}
		if got, e := s.GetProfile(p.ID); e != nil || got != p {
			t.Fatal("prepublication failure changed store", e)
		}
	})
	t.Run("visible publication durability uncertain", func(t *testing.T) {
		s, root := fresh(t)
		p, e := s.CreateProfile(simple())
		if e != nil {
			t.Fatal(e)
		}
		s.syncDirectory = func(*os.Root, string) error { return errors.New("synthetic flush failure") }
		r, e := s.SetProfileFavorite(p.ID, p.Revision, true)
		if !errors.Is(e, ErrDurabilityUncertain) || !r.Favorite || r.Revision != p.Revision+1 {
			t.Fatal("confirmed record withheld", e)
		}
		if got, e := s.GetProfile(p.ID); e != nil || got != r {
			t.Fatal("receipt not authoritative", e)
		}
		s.Close()
		again, e := Open(root)
		if e != nil {
			t.Fatal(e)
		}
		defer again.Close()
		if got, e := again.GetProfile(p.ID); e != nil || got != r {
			t.Fatal("published record not reopened", e)
		}
	})
	t.Run("publication unconfirmed no receipt", func(t *testing.T) {
		s, root := fresh(t)
		p, e := s.CreateProfile(simple())
		if e != nil {
			t.Fatal(e)
		}
		// Simulate identity proof invalidation at the post-rename boundary.
		// Unlike a flush-only failure, the now-unconfirmed store must not
		// return a supposedly authoritative favorite value.
		s.syncDirectory = func(*os.Root, string) error { s.invalid = true; return errors.New("synthetic identity loss") }
		r, e := s.SetProfileFavorite(p.ID, p.Revision, true)
		if !errors.Is(e, ErrPublicationUnconfirmed) || errors.Is(e, ErrDurabilityUncertain) || r != (Profile{}) {
			t.Fatal("unconfirmed publication returned a receipt", e, r)
		}
		if _, e := s.GetProfile(p.ID); e == nil {
			t.Fatal("invalidated store kept serving metadata")
		}
		s.Close()
		again, e := Open(root)
		if e != nil {
			t.Fatal(e)
		}
		defer again.Close()
		if got, e := again.GetProfile(p.ID); e != nil || !got.Favorite || got.Revision != p.Revision+1 {
			t.Fatal("reconciliation failed", e)
		}
	})
}
func TestFavoriteNoOpAtRevisionCeiling(t *testing.T) {
	s, root := fresh(t)
	p, e := s.CreateProfile(simple())
	if e != nil {
		t.Fatal(e)
	}
	s.Close()
	path := filepath.Join(root, stateName)
	var old snapshot
	if e = json.Unmarshal(content(t, path), &old); e != nil {
		t.Fatal(e)
	}
	p.Revision = maxRevisions
	old.Profiles[p.ID] = p
	b, e := json.Marshal(old)
	if e != nil {
		t.Fatal(e)
	}
	if e = os.WriteFile(path, b, 0600); e != nil {
		t.Fatal(e)
	}
	again, e := Open(root)
	if e != nil {
		t.Fatal(e)
	}
	defer again.Close()
	if got, e := again.SetProfileFavorite(p.ID, p.Revision, false); e != nil || got != p || !bytes.Equal(b, content(t, path)) {
		t.Fatal("exact no-op at ceiling unexpectedly changed state", e)
	}
	if got, e := again.SetProfileFavorite(p.ID, p.Revision, true); !errors.Is(e, ErrCapacity) || got != (Profile{}) {
		t.Fatal("revision overflow accepted", e)
	}
}
