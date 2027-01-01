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

	"github.com/zhu748/OpenBrowser/desktop/internal/localapi"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

func TestPreviewProfileRemarkBindingMetadataOnly(t *testing.T) {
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
	p, e = s.SetProfileFavorite(p.ID, p.Revision, true)
	if e != nil {
		t.Fatal(e)
	}
	rows, e := a.ListProfiles()
	if e != nil || len(rows) != 1 || rows[0].Remark != "" || !rows[0].Favorite {
		t.Fatal("default display DTO unavailable", e)
	}
	wire, e := json.Marshal(rows[0])
	if e != nil || !bytes.Contains(wire, []byte(`"remark":""`)) || bytes.Contains(wire, []byte(p.DataDirID)) {
		t.Fatal("DTO empty remark missing or private data path escaped", e)
	}
	const note = "  synthetic 本地备注\n\t😀  "
	updated, e := a.SetPreviewProfileRemark(p.ID, p.Revision, note)
	if e != nil || updated.DurabilityUncertain || updated.Profile.Remark != note || !updated.Profile.Favorite || updated.Profile.Revision != p.Revision+1 {
		t.Fatal("exact unchanged note not returned", e)
	}
	want := p
	want.Remark, want.Revision = note, p.Revision+1
	if updated.Profile != profileView(want) {
		t.Fatal("other renderer metadata changed")
	}
	if got, e := s.GetProfile(p.ID); e != nil || got != want {
		t.Fatal("renderer receipt not authoritative", e)
	}
	rows, e = a.ListProfiles()
	if e != nil || len(rows) != 1 || rows[0] != updated.Profile {
		t.Fatal("readback disagrees with receipt", e)
	}
	// The opt-in read-only loopback API has an independent, narrower
	// projection; profile note text remains in the local desktop UI only.
	source, e := localapi.FromStores(s, nil)
	if e != nil {
		t.Fatal(e)
	}
	projected, e := source.Profiles(context.Background(), 0, 1)
	if e != nil || len(projected) != 1 {
		t.Fatal(e)
	}
	wire, e = json.Marshal(projected[0])
	if e != nil || bytes.Contains(wire, []byte("remark")) || bytes.Contains(wire, []byte("favorite")) || bytes.Contains(wire, []byte("synthetic")) || bytes.Contains(wire, []byte(p.DataDirID)) {
		t.Fatal("read-only local API leaked display metadata", e)
	}
	if got, e := a.SetPreviewProfileRemark(p.ID, want.Revision, note); e != nil || got != updated {
		t.Fatal("same-value no-op returned different receipt", e)
	}
	if got, e := a.SetPreviewProfileRemark(p.ID, p.Revision, note); !errors.Is(e, profiledb.ErrStale) || got != (ProfileMutation{}) {
		t.Fatal("stale request returned a false receipt", e)
	}
	for _, rev := range []uint64{0, 1 << 53, want.Revision} {
		if got, e := a.SetPreviewProfileRemark(p.ID, rev, "token: illustrative"); !errors.Is(e, profiledb.ErrInvalid) || got != (ProfileMutation{}) {
			t.Fatal("invalid note or revision accepted", e)
		}
	}
	if got, e := a.SetPreviewProfileRemark(p.ID, want.Revision, ""); e != nil || got.Profile.Remark != "" || got.Profile.Revision != want.Revision+1 || !got.Profile.Favorite {
		t.Fatal("clear lost favorite or failed", e)
	}
	if a.tasks.store != nil || a.processes.manager != nil {
		t.Fatal("remark initialized browser kernel/process services")
	}
}

func TestPreviewProfileRemarkSafeUnconfirmedReceipt(t *testing.T) {
	const private = "synthetic path /private/not-public"
	for _, known := range []error{profiledb.ErrPublicationUnconfirmed, profiledb.ErrInvalid, profiledb.ErrStale, profiledb.ErrCorrupt, context.Canceled} {
		e := remarkBoundaryError(fmt.Errorf("%w: %s", known, private))
		if e != known || strings.Contains(e.Error(), private) {
			t.Fatal("boundary error leaked or lost semantic sentinel", e)
		}
	}
	if e := remarkBoundaryError(errors.New(private)); e != errPreviewRemarkUnavailable || strings.Contains(e.Error(), private) {
		t.Fatal("unknown error leaked", e)
	}
	if r, e := profileResult(profiledb.Profile{}, fmt.Errorf("%w: %s", profiledb.ErrPublicationUnconfirmed, private)); e == nil || r != (ProfileMutation{}) {
		t.Fatal("unconfirmed publication claimed remark result", e)
	}
	p := profiledb.Profile{ID: "synthetic", Remark: "local note", Favorite: true, Revision: 2}
	if r, e := profileResult(p, fmt.Errorf("%w: %s", profiledb.ErrDurabilityUncertain, private)); e != nil || r.Profile.Remark != p.Remark || !r.Profile.Favorite || !r.DurabilityUncertain {
		t.Fatal("known publication receipt dropped", e)
	}
}
