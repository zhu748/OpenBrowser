package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

func TestPreviewProfileFavoriteBindingMetadataOnly(t *testing.T) {
	s, e := profiledb.Open(filepath.Join(t.TempDir(), "profiles"))
	if e != nil {
		t.Fatal(e)
	}
	a := NewApp(catalogFixture{})
	a.profiles.store = s
	defer a.shutdown(context.Background())
	p, e := s.CreateProfile(profiledb.ProfileDraft{Name: "Synthetic", Family: profiledb.Chromium, Version: "158.0.0.1", KernelDigest: strings.Repeat("a", 64)})
	if e != nil {
		t.Fatal(e)
	}
	rows, e := a.ListProfiles()
	if e != nil || len(rows) != 1 || rows[0].Favorite {
		t.Fatal(rows, e)
	}
	wire, e := json.Marshal(rows[0])
	if e != nil || !bytes.Contains(wire, []byte(`"favorite":false`)) || bytes.Contains(wire, []byte(p.DataDirID)) {
		t.Fatal("DTO false missing or data path escaped", e)
	}
	r, e := a.SetPreviewProfileFavorite(p.ID, p.Revision, true)
	if e != nil || r.DurabilityUncertain || !r.Profile.Favorite || r.Profile.Revision != p.Revision+1 {
		t.Fatal(r, e)
	}
	want := p
	want.Favorite = true
	want.Revision++
	if r.Profile != profileView(want) {
		t.Fatal("unexpected renderer metadata", r)
	}
	if got, e := s.GetProfile(p.ID); e != nil || got != want {
		t.Fatal(got, e)
	}
	if r2, e := a.SetPreviewProfileFavorite(p.ID, want.Revision, true); e != nil || r2 != r {
		t.Fatal("no-op was not authoritative", e)
	}
	if stale, e := a.SetPreviewProfileFavorite(p.ID, p.Revision, true); !errors.Is(e, profiledb.ErrStale) || stale != (ProfileMutation{}) {
		t.Fatal("stale request returned a receipt", e)
	}
	if changed, e := a.SetPreviewProfileFavorite(p.ID, want.Revision, false); e != nil || changed.Profile.Favorite || changed.Profile.Revision != want.Revision+1 {
		t.Fatal(changed, e)
	}
	if a.tasks.store != nil || a.processes.manager != nil {
		t.Fatal("display metadata touched kernel/process services")
	}
}
func TestPreviewProfileFavoriteSafeUnconfirmedReceipt(t *testing.T) {
	private := "synthetic path /private/not-public"
	e := favoriteBoundaryError(fmt.Errorf("%w: %s", profiledb.ErrPublicationUnconfirmed, private))
	if e != profiledb.ErrPublicationUnconfirmed || strings.Contains(e.Error(), private) {
		t.Fatal("publication error leaked or lost", e)
	}
	if r, e := profileResult(profiledb.Profile{}, profiledb.ErrPublicationUnconfirmed); e == nil || r != (ProfileMutation{}) {
		t.Fatal("unconfirmed publication claimed a favorite result", e)
	}
	p := profiledb.Profile{ID: "synthetic", Favorite: true, Revision: 2}
	if r, e := profileResult(p, fmt.Errorf("%w: %s", profiledb.ErrDurabilityUncertain, private)); e != nil || !r.Profile.Favorite || !r.DurabilityUncertain {
		t.Fatal("known publication receipt dropped", e)
	}
}
