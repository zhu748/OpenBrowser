package main

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

func TestPreviewBlankPageBindingPersistsNextLaunchOnly(t *testing.T) {
	root := filepath.Join(t.TempDir(), "profiles")
	s, err := profiledb.Open(root)
	if err != nil {
		t.Fatal(err)
	}
	p, err := s.CreateProfile(profiledb.ProfileDraft{Name: "Local profile", Family: profiledb.Chromium, Version: "158.0.0.1", KernelDigest: strings.Repeat("a", 64)})
	if err != nil {
		t.Fatal(err)
	}
	q, err := s.CreateProfile(p.ProfileDraft)
	if err != nil {
		t.Fatal(err)
	}
	a := NewApp(catalogFixture{})
	a.profiles.store = s
	rows, err := a.ListProfiles()
	if err != nil || len(rows) != 2 || rows[0].OpenBlankPage || rows[1].OpenBlankPage {
		t.Fatal("old/default profile view changed", err)
	}
	result, err := a.SetPreviewProfileOpenBlankPage(p.ID, p.Revision, true)
	if err != nil || result.DurabilityUncertain || !result.Profile.OpenBlankPage || result.Profile.Revision != p.Revision+1 || a.processes.manager != nil || a.tasks.store != nil {
		t.Fatal("not a pure local mutation", err)
	}
	if got, err := a.SetPreviewProfileOpenBlankPage(p.ID, p.Revision, false); !errors.Is(err, profiledb.ErrStale) || got != (ProfileMutation{}) {
		t.Fatal("stale write accepted", err)
	}
	a.shutdown(context.Background())
	s, err = profiledb.Open(root)
	if err != nil {
		t.Fatal(err)
	}
	a = NewApp(catalogFixture{})
	a.profiles.store = s
	defer a.shutdown(context.Background())
	p, err = s.GetProfile(p.ID)
	if err != nil || profileView(p) != result.Profile {
		t.Fatal("new app lost preference", err)
	}
	f := &executableFixture{profileInstallFixture: profileInstallFixture{installed: kernels.Installed{Ref: kernels.InstallRef{Kernel: kernels.FingerprintChromium, SHA256: p.KernelDigest}, Tag: p.Version}}, exe: filepath.Join(t.TempDir(), "fixture")}
	a.tasks.store = f
	manager := &processFixture{}
	a.processes.manager = manager
	for _, prior := range []profiledb.Profile{p, q, p} {
		if _, err = a.StartPreviewProfile(prior.ID, prior.Revision); err != nil || manager.spec.OpenBlankPage != bool(prior.OpenBlankPage) || manager.spec.ProfileID != prior.ID || manager.spec.Executable != f.exe {
			t.Fatal("incorrect stored launch preference", manager.spec, err)
		}
		if err = a.StopPreviewProfile(prior.ID); err != nil {
			t.Fatal(err)
		}
		if got, err := s.GetProfile(prior.ID); err != nil || got != prior {
			t.Fatal("launch/stop changed saved config", err)
		}
	}
	if manager.calls != 3 || f.checked != 3 {
		t.Fatal("unexpected launch count")
	}
	reset, err := a.SetPreviewProfileOpenBlankPage(p.ID, p.Revision, false)
	if err != nil || reset.Profile.OpenBlankPage || manager.calls != 3 {
		t.Fatal("reset automatically changed process", err)
	}
	if _, err = a.StartPreviewProfile(p.ID, reset.Profile.Revision); err != nil || manager.spec.OpenBlankPage {
		t.Fatal("explicit reset not used on next start", err)
	}
}
