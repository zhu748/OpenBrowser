package main

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

type profileInstallFixture struct {
	installFixture
	installed kernels.Installed
	err       error
}

func (s *profileInstallFixture) Verify(_ context.Context, ref kernels.InstallRef) (kernels.Installed, error) {
	if s.err != nil {
		return kernels.Installed{}, s.err
	}
	return s.installed, nil
}
func TestPreviewProfilePinsExactVerifiedGenerationAndRenameKeepsIt(t *testing.T) {
	s, e := profiledb.Open(t.TempDir())
	if e != nil {
		t.Fatal(e)
	}
	a := NewApp(catalogFixture{})
	a.profiles.store = s
	defer a.shutdown(context.Background())
	digest := strings.Repeat("a", 64)
	f := &profileInstallFixture{installed: kernels.Installed{Ref: kernels.InstallRef{Kernel: kernels.Camoucat, SHA256: digest}, Tag: "v159.0", Integrity: "verified"}}
	a.tasks.store = f
	g, e := a.CreatePreviewGroup("Group A")
	if e != nil {
		t.Fatal(e)
	}
	if _, e = a.CreatePreviewProfile("Profile", g.Group.ID, "firefox", "v160.0", digest); e == nil {
		t.Fatal("tag mismatch admitted")
	}
	f.installed.Integrity = "corrupt"
	if _, e = a.CreatePreviewProfile("Profile", g.Group.ID, "firefox", "v159.0", digest); e == nil {
		t.Fatal("corrupt kernel admitted")
	}
	f.installed.Integrity = "verified"
	r, e := a.CreatePreviewProfile("Profile", g.Group.ID, "firefox", "v159.0", digest)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = a.RenamePreviewProfile(r.Profile.ID, 999, "Renamed", g.Group.ID); !errors.Is(e, profiledb.ErrStale) {
		t.Fatalf("stale edit: %v", e)
	}
	next, e := a.RenamePreviewProfile(r.Profile.ID, r.Profile.Revision, "Renamed", g.Group.ID)
	if e != nil {
		t.Fatal(e)
	}
	p, e := s.GetProfile(next.Profile.ID)
	if e != nil || p.KernelDigest != digest || p.Version != "v159.0" || p.Revision != 2 {
		t.Fatalf("%+v %v", p, e)
	}
}
