package main

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

// TestCreatePreviewProfilesBatchValidatesWholeBatchAndGivesEachProfileItsOwnIdentity
// covers the legacy batch-create contract: whole-batch validation before the
// first commit, numbered names, one fresh identity per environment.
func TestCreatePreviewProfilesBatchValidatesWholeBatchAndGivesEachProfileItsOwnIdentity(t *testing.T) {
	s, e := profiledb.Open(t.TempDir())
	if e != nil {
		t.Fatal(e)
	}
	a := NewApp(catalogFixture{})
	a.profiles.store = s
	defer a.shutdown(context.Background())
	digest := strings.Repeat("b", 64)
	f := &profileInstallFixture{installed: kernels.Installed{Ref: kernels.InstallRef{Kernel: kernels.FingerprintChromium, SHA256: digest}, Tag: "158.0.8127.107", Integrity: "verified"}}
	a.tasks.store = f
	g, e := a.CreatePreviewGroup("Batch group")
	if e != nil {
		t.Fatal(e)
	}
	req := BatchCreateRequest{Prefix: "Batch", Count: 4, GroupID: g.Group.ID, Family: "chromium", Version: "158.0.8127.107", Digest: digest}
	// Invalid requests never create anything.
	for _, bad := range []BatchCreateRequest{
		{Prefix: "Batch", Count: 0, Family: "chromium", Version: "158.0.8127.107", Digest: digest},
		{Prefix: "Batch", Count: 101, Family: "chromium", Version: "158.0.8127.107", Digest: digest},
		{Prefix: "", Count: 2, Family: "chromium", Version: "158.0.8127.107", Digest: digest},
		{Prefix: "Batch", Count: 2, Family: "firefox", Version: "158.0.8127.107", Digest: digest},
	} {
		if _, e := a.CreatePreviewProfilesBatch(bad); e == nil {
			t.Fatalf("invalid batch admitted: %+v", bad)
		}
	}
	f.installed.Integrity = "corrupt"
	if _, e := a.CreatePreviewProfilesBatch(req); e == nil {
		t.Fatal("corrupt kernel admitted")
	}
	f.installed.Integrity = "verified"
	req.ProxyID = strings.Repeat("c", 32)
	// The fixture has no proxy store location, so the lookup is refused
	// either as not found or as metadata unavailable; never admitted.
	if _, e := a.CreatePreviewProfilesBatch(req); e == nil {
		t.Fatal("missing proxy admitted")
	}
	req.ProxyID = ""
	req.GroupID = strings.Repeat("d", 32)
	if _, e := a.CreatePreviewProfilesBatch(req); !errors.Is(e, profiledb.ErrNotFound) {
		t.Fatalf("missing group admitted: %v", e)
	}
	req.GroupID = g.Group.ID
	blank := true
	req.OpenBlankPage = &blank
	r, e := a.CreatePreviewProfilesBatch(req)
	if e != nil || len(r.Created) != 4 || r.NotCreated != 0 {
		t.Fatalf("batch: %v %+v", e, r)
	}
	seeds := map[int32]bool{}
	for i, p := range r.Created {
		if p.Name != "Batch-"+string(rune('1'+i)) || p.GroupID != g.Group.ID || p.Fingerprint == nil || p.Fingerprint.Family != "chromium" || !p.OpenBlankPage || p.Revision != 1 {
			t.Fatalf("profile %d wrong: %+v", i, p)
		}
		if seeds[p.Fingerprint.Seed] {
			t.Fatal("two environments share an identity seed")
		}
		seeds[p.Fingerprint.Seed] = true
	}
	// A name already taken (active or archived) rejects the whole batch
	// before anything is created.
	if _, e := a.CreatePreviewProfilesBatch(BatchCreateRequest{Prefix: "Batch", Count: 1, Family: "chromium", Version: "158.0.8127.107", Digest: digest}); e == nil {
		t.Fatal("duplicate name admitted")
	}
	all, e := s.ListProfiles()
	if e != nil || len(all) != 4 {
		t.Fatalf("rejected batch changed the store: %d %v", len(all), e)
	}
}
