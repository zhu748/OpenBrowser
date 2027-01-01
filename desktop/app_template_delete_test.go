package main

import (
	"context"
	"errors"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
	"github.com/zhu748/OpenBrowser/desktop/internal/templates"
)

func TestDeletePreviewTemplateExactLocalReference(t *testing.T) {
	f := &templateInventoryFixture{verify: func(_ context.Context, r kernels.InstallRef) (kernels.Installed, error) {
		return verifiedFixture(r, templateVersion), nil
	}}
	a, s := templateFixture(t, f)
	r, e := a.CreatePreviewTemplate(templateName, "", "chromium", templateVersion, templateDigest)
	if e != nil {
		t.Fatal(e)
	}
	row := r.Template
	profiles, e := profiledb.Open(filepath.Join(t.TempDir(), "profiles"))
	if e != nil {
		t.Fatal(e)
	}
	a.profiles.store = profiles
	profile, e := profiles.CreateProfile(profiledb.ProfileDraft{Name: "Previously created", Family: profiledb.Chromium, Version: row.Version, KernelDigest: row.KernelDigest})
	if e != nil {
		t.Fatal(e)
	}
	other, e := a.CreatePreviewTemplate(templateName, "second", "chromium", templateVersion, templateDigest)
	if e != nil {
		t.Fatal(e)
	}
	for _, confirmed := range []bool{false, true} {
		if !confirmed {
			if _, e = a.DeletePreviewTemplate(row.ID, row.Revision, row.Name, false); !errors.Is(e, templates.ErrInvalid) {
				t.Fatal(e)
			}
		} else {
			stale, e := a.DeletePreviewTemplate(row.ID, row.Revision, "different", true)
			if e != nil || !stale.Conflict || stale.Deleted || stale.DurabilityUncertain || stale.ID != row.ID {
				t.Fatal(stale, e)
			}
		}
	}
	if _, e = s.Get(row.ID); e != nil {
		t.Fatal(e)
	}
	deleted, e := a.DeletePreviewTemplate(row.ID, row.Revision, row.Name, true)
	if e != nil || !deleted.Deleted || deleted.Conflict || deleted.DurabilityUncertain != (runtime.GOOS == "windows") || deleted.ID != row.ID || deleted.Revision != row.Revision || deleted.Name != row.Name {
		t.Fatal(deleted, e)
	}
	if _, e = a.GetPreviewTemplate(row.ID); !errors.Is(e, templates.ErrNotFound) {
		t.Fatal(e)
	}
	if got, e := a.GetPreviewTemplate(other.Template.ID); e != nil || got != other.Template {
		t.Fatal(got, e)
	}
	if _, e = a.DeletePreviewTemplate(row.ID, row.Revision, row.Name, true); !errors.Is(e, templates.ErrNotFound) {
		t.Fatal(e)
	}
	if _, e = a.UpdatePreviewTemplate(row.ID, row.Revision, "Resurrected", "", "chromium", templateVersion, templateDigest); !errors.Is(e, templates.ErrNotFound) {
		t.Fatal(e)
	}
	if actual, e := profiles.GetProfile(profile.ID); e != nil || actual != profile {
		t.Fatal("existing window changed", e)
	}
	if f.calls.Load() != 2 {
		t.Fatal("deletion/update checked kernel", f.calls.Load())
	}
}

func TestDeletePreviewTemplateDoesNotOpenCatalog(t *testing.T) {
	a := NewApp(catalogFixture{})
	defer a.shutdown(context.Background())
	if _, e := a.DeletePreviewTemplate("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", 1, "Synthetic", true); !errors.Is(e, templates.ErrIO) {
		t.Fatal(e)
	}
	if a.templates.store != nil || a.tasks.store != nil || a.profiles.store != nil {
		t.Fatal("delete initialized an unrelated store")
	}
}
