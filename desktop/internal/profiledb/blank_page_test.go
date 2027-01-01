package profiledb

import (
	"bytes"
	"errors"
	"path/filepath"
	"testing"
)

func TestBlankPagePreferencePersistenceAndIsolation(t *testing.T) {
	s, root := fresh(t)
	p, err := s.CreateProfile(simple())
	if err != nil || p.OpenBlankPage {
		t.Fatal(p, err)
	}
	other, err := s.CreateProfile(simple())
	if err != nil {
		t.Fatal(err)
	}
	dir, err := s.PrepareDataDir(p.ID, p.Revision)
	if err != nil {
		t.Fatal(err)
	}
	marker(t, dir, "browser-native data stays intact")
	state := filepath.Join(root, stateName)
	before := content(t, state)
	if bytes.Contains(before, []byte(`"openBlankPage"`)) {
		t.Fatal("legacy-compatible default is not omitted")
	}
	if got, err := s.SetProfileOpenBlankPage(p.ID, p.Revision, false); err != nil || got != p || !bytes.Equal(before, content(t, state)) {
		t.Fatal("no-op rewrote state", err)
	}
	want := p
	want.OpenBlankPage = true
	want.Revision++
	if got, err := s.SetProfileOpenBlankPage(p.ID, p.Revision, true); err != nil || got != want {
		t.Fatal("setting changed more than value + revision", err)
	}
	toggled := content(t, state)
	if !bytes.Contains(toggled, []byte(`"openBlankPage":true`)) {
		t.Fatal("setting not durable in store")
	}
	for _, value := range []string{"null", `"true"`, "0", `{"page":"about:blank"}`, `[]`} {
		if _, err := decodeState(bytes.Replace(toggled, []byte(`"openBlankPage":true`), []byte(`"openBlankPage":`+value), 1)); !errors.Is(err, ErrCorrupt) {
			t.Fatalf("accepted non-boolean setting %q", value)
		}
	}
	if got, err := s.SetProfileOpenBlankPage(p.ID, p.Revision, false); !errors.Is(err, ErrStale) || got != (Profile{}) || !bytes.Equal(toggled, content(t, state)) {
		t.Fatal("stale reset changed data", err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s, err = Open(root)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if got, err := s.GetProfile(p.ID); err != nil || got != want {
		t.Fatal("reopen changed saved configuration", err)
	}
	if got, err := s.GetProfile(other.ID); err != nil || got != other {
		t.Fatal("changed peer profile", err)
	}
	if got, err := s.PrepareDataDir(want.ID, want.Revision); err != nil || got != dir || string(content(t, filepath.Join(got, fixtureName))) != "browser-native data stays intact" {
		t.Fatal("changed underlying browser data", err)
	}
	if got, err := s.SetProfileOpenBlankPage(want.ID, want.Revision, true); err != nil || got != want || !bytes.Equal(toggled, content(t, state)) {
		t.Fatal("same-value retry rewrote state", err)
	}
	archived, err := s.SetProfileArchived(t.Context(), want.ID, want.Revision, true)
	if err != nil || !archived.OpenBlankPage {
		t.Fatal("archive changed preference", err)
	}
	if got, err := s.SetProfileOpenBlankPage(archived.ID, archived.Revision, false); !errors.Is(err, ErrProfileArchived) || got != (Profile{}) {
		t.Fatal("archived profile mutable", err)
	}
	active, err := s.SetProfileArchived(t.Context(), archived.ID, archived.Revision, false)
	if err != nil || !active.OpenBlankPage {
		t.Fatal("restore dropped preference", err)
	}
	cleared := active
	cleared.Revision++
	cleared.OpenBlankPage = false
	if got, err := s.SetProfileOpenBlankPage(active.ID, active.Revision, false); err != nil || got != cleared || bytes.Contains(content(t, state), []byte(`"openBlankPage"`)) {
		t.Fatal("explicit reset failed", err)
	}
}

func TestBlankPagePreferenceSurvivesGenerationChangeAndRejectsOldCandidate(t *testing.T) {
	s, _, p, pending := prepared(t)
	saved, err := s.SetProfileOpenBlankPage(p.ID, p.Revision, true)
	if err != nil || !saved.OpenBlankPage {
		t.Fatal(err)
	}
	if got, err := s.CommitGeneration(pending, verifyMarker("copied backup")); !errors.Is(err, ErrStale) || got != (Profile{}) {
		t.Fatal("a stale candidate changed preference", err)
	}
	draft := saved.ProfileDraft
	draft.Name = "Renamed"
	renamed, err := s.UpdateProfile(saved.ID, saved.Revision, draft)
	if err != nil || !renamed.OpenBlankPage {
		t.Fatal("rename lost preference", err)
	}
	c, err := s.PrepareGeneration(renamed.ID, renamed.Revision, bumped(renamed))
	if err != nil {
		t.Fatal(err)
	}
	marker(t, c.Directory(), "candidate browser data")
	moved, err := s.CommitGeneration(c, verifyMarker("candidate browser data"))
	if err != nil || !moved.OpenBlankPage || moved.Revision != renamed.Revision+1 {
		t.Fatal("generation activation lost preference", err)
	}
	rollback, err := s.PrepareGeneration(moved.ID, moved.Revision, p.ProfileDraft.Pin())
	if err != nil {
		t.Fatal(err)
	}
	marker(t, rollback.Directory(), "rollback browser data")
	back, err := s.CommitGeneration(rollback, verifyMarker("rollback browser data"))
	if err != nil || !back.OpenBlankPage || back.ProfileDraft.Pin() != p.ProfileDraft.Pin() {
		t.Fatal("rollback lost preference", err)
	}
}
