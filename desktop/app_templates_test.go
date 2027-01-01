package main

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/browserconfig"
	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/templates"
)

type templateInventoryFixture struct {
	calls  atomic.Int32
	verify func(context.Context, kernels.InstallRef) (kernels.Installed, error)
}

func (f *templateInventoryFixture) Install(context.Context, kernels.Version, kernels.Progress) (kernels.Installed, error) {
	panic("templates must never install a browser")
}
func (f *templateInventoryFixture) InstalledVersionsContext(context.Context) ([]kernels.Installed, error) {
	panic("templates must not fetch inventory implicitly")
}
func (f *templateInventoryFixture) Verify(ctx context.Context, ref kernels.InstallRef) (kernels.Installed, error) {
	f.calls.Add(1)
	return f.verify(ctx, ref)
}

const (
	templateVersion  = "158.0.0.1"
	templateVersion2 = "158.0.0.2"
	templateName     = "Local template"
)

var templateDigest = strings.Repeat("a", 64)
var templateDigest2 = strings.Repeat("b", 64)

func templateFixture(t *testing.T, f installStore) (*App, *templates.Store) {
	t.Helper()
	s, e := templates.Open(filepath.Join(t.TempDir(), "templates"))
	if e != nil {
		t.Fatal(e)
	}
	a := NewApp(catalogFixture{})
	a.templates.store = s
	a.tasks.store = f
	t.Cleanup(func() { a.shutdown(context.Background()) })
	return a, s
}
func verifiedFixture(ref kernels.InstallRef, tag string) kernels.Installed {
	return kernels.Installed{Ref: ref, Tag: tag, Integrity: "verified", Platform: kernels.HostPlatform(), TreeSHA256: strings.Repeat("e", 64), Executable: "PRIVATE native binary path", Diagnostic: "PRIVATE native diagnostic"}
}
func TestPreviewTemplateMetadataBinding(t *testing.T) {
	ref := kernels.InstallRef{Kernel: kernels.FingerprintChromium, SHA256: templateDigest}
	ref2 := kernels.InstallRef{Kernel: kernels.FingerprintChromium, SHA256: templateDigest2}
	available := map[kernels.InstallRef]kernels.Installed{ref: verifiedFixture(ref, templateVersion), ref2: verifiedFixture(ref2, templateVersion2)}
	f := &templateInventoryFixture{verify: func(_ context.Context, r kernels.InstallRef) (kernels.Installed, error) {
		v, ok := available[r]
		if !ok {
			return kernels.Installed{}, errors.New("PRIVATE missing native path")
		}
		return v, nil
	}}
	a, s := templateFixture(t, f)
	rows, e := a.ListPreviewTemplates()
	if e != nil || len(rows) != 0 || rows == nil || f.calls.Load() != 0 {
		t.Fatal(rows, e)
	}
	for _, v := range []struct{ name, family, tag, digest string }{
		{"", "chromium", templateVersion, templateDigest},
		{"https://user:password@example.invalid", "chromium", templateVersion, templateDigest},
		{templateName, "chromium", "latest", templateDigest},
		{templateName, "firefox", templateVersion, templateDigest},
		{templateName, "chromium", templateVersion, "not-a-digest"},
	} {
		if _, e = a.CreatePreviewTemplate(v.name, "", v.family, v.tag, v.digest); !errors.Is(e, templates.ErrInvalid) {
			t.Fatal("invalid input accepted", e)
		}
	}
	if f.calls.Load() != 0 {
		t.Fatal("invalid inputs reached verifier")
	}
	r, e := a.CreatePreviewTemplate(templateName, "Local metadata", "chromium", templateVersion, templateDigest)
	if e != nil || r.Conflict || r.DurabilityUncertain || r.Template.Revision != 1 || r.Template.GenerationStatus != "not-checked" || r.Template.Preferences != browserconfig.Default() {
		t.Fatalf("%+v %v", r, e)
	}
	p := r.Template
	if f.calls.Load() != 1 {
		t.Fatal("creation did not verify selected generation")
	}
	wire, e := json.Marshal(r)
	if e != nil {
		t.Fatal(e)
	}
	for _, value := range []string{"PRIVATE", "executable", "treeSha256", "diagnostic", "profileId", "dataDirId", "script", "userAgent", "proxy", "password"} {
		if strings.Contains(string(wire), value) {
			t.Fatal("non-metadata escaped renderer projection", value)
		}
	}
	if got, e := a.GetPreviewTemplate(p.ID); e != nil || got != p {
		t.Fatal(got, e)
	}
	if rows, e := a.ListPreviewTemplates(); e != nil || len(rows) != 1 || rows[0] != p || f.calls.Load() != 1 {
		t.Fatal("read reverified or altered reference", e)
	}
	delete(available, ref) // disappeared installation doesn't invalidate a label-only edit
	r, e = a.UpdatePreviewTemplate(p.ID, p.Revision, "Renamed", "Remark", "chromium", templateVersion, templateDigest)
	if e != nil || r.Template.Revision != 2 || r.Template.Name != "Renamed" || r.Template.GenerationStatus != "not-checked" || f.calls.Load() != 1 {
		t.Fatal("metadata-only edit required unavailable kernel", r, e)
	}
	next := r.Template
	stale, e := a.UpdatePreviewTemplate(p.ID, p.Revision, "Stale", "", "chromium", templateVersion2, templateDigest2)
	if e != nil || !stale.Conflict || stale.Template != next || f.calls.Load() != 1 {
		t.Fatal("stale update checked or replaced generation", stale, e)
	}
	if _, e = a.UpdatePreviewTemplate(p.ID, next.Revision, "Other family", "", "firefox", "v159.0-beta.54", templateDigest2); !errors.Is(e, templates.ErrFamilyChange) || f.calls.Load() != 1 {
		t.Fatal("family changed or verification performed", e)
	}
	if _, e = a.UpdatePreviewTemplate(p.ID, next.Revision, "Wrong tag", "", "chromium", "158.0.0.99", templateDigest2); !errors.Is(e, errTemplateGeneration) {
		t.Fatal("tag mismatch accepted", e)
	}
	if got, e := s.Get(p.ID); e != nil || got.Revision != next.Revision {
		t.Fatal("failed target changed record", e)
	}
	updated, e := a.UpdatePreviewTemplate(p.ID, next.Revision, "New reference", "", "chromium", templateVersion2, templateDigest2)
	if e != nil || updated.Conflict || updated.Template.KernelDigest != templateDigest2 || updated.Template.Revision != 3 || f.calls.Load() != 3 {
		t.Fatal("explicit generation update failed", updated, e)
	}
	if a.profiles.store != nil || a.processes.manager != nil {
		t.Fatal("metadata methods started profile/process services")
	}
}
func TestPreviewTemplateGenerationTrustBoundary(t *testing.T) {
	other := kernels.InstallRef{Kernel: kernels.Camoucat, SHA256: templateDigest2}
	tests := []struct {
		name    string
		mutate  func(*kernels.Installed)
		failure error
	}{
		{"wrong reference", func(v *kernels.Installed) { v.Ref = other }, nil},
		{"wrong tag", func(v *kernels.Installed) { v.Tag = templateVersion2 }, nil},
		{"wrong platform", func(v *kernels.Installed) { v.Platform.OS = "wrong" }, nil},
		{"unverified", func(v *kernels.Installed) { v.Integrity = "unverified" }, nil},
		{"missing tree digest", func(v *kernels.Installed) { v.TreeSHA256 = "" }, nil},
		{"private native error", func(*kernels.Installed) {}, errors.New("PRIVATE /var/native path")},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			f := &templateInventoryFixture{verify: func(_ context.Context, ref kernels.InstallRef) (kernels.Installed, error) {
				v := verifiedFixture(ref, templateVersion)
				tt.mutate(&v)
				return v, tt.failure
			}}
			a, s := templateFixture(t, f)
			_, e := a.CreatePreviewTemplate(templateName, "", "chromium", templateVersion, templateDigest)
			if !errors.Is(e, errTemplateGeneration) || strings.Contains(e.Error(), "PRIVATE") || f.calls.Load() != 1 {
				t.Fatal("unsafe generation result", e)
			}
			if rows, e := s.List(); e != nil || len(rows) != 0 {
				t.Fatal("failed generation created template", e)
			}
		})
	}
	a, s := templateFixture(t, &installFixture{})
	if _, e := a.CreatePreviewTemplate(templateName, "", "chromium", templateVersion, templateDigest); !errors.Is(e, errTemplateGeneration) {
		t.Fatal("non-verifying inventory accepted", e)
	}
	if rows, e := s.List(); e != nil || len(rows) != 0 {
		t.Fatal("non-verifying inventory published", e)
	}
}
func TestPreviewTemplateConcurrentUpdateAndDurabilityReceipt(t *testing.T) {
	f := &templateInventoryFixture{verify: func(_ context.Context, ref kernels.InstallRef) (kernels.Installed, error) {
		tag := templateVersion
		if ref.SHA256 == templateDigest2 {
			tag = templateVersion2
		}
		return verifiedFixture(ref, tag), nil
	}}
	a, s := templateFixture(t, f)
	first, e := a.CreatePreviewTemplate(templateName, "", "chromium", templateVersion, templateDigest)
	if e != nil {
		t.Fatal(e)
	}
	p := first.Template
	type result struct {
		receipt TemplateMutation
		err     error
	}
	out := make(chan result, 2)
	var wg sync.WaitGroup
	for _, name := range []string{"A", "B"} {
		wg.Add(1)
		go func(name string) {
			defer wg.Done()
			r, e := a.UpdatePreviewTemplate(p.ID, p.Revision, name, "", "chromium", templateVersion2, templateDigest2)
			out <- result{r, e}
		}(name)
	}
	wg.Wait()
	close(out)
	success, conflict := 0, 0
	for v := range out {
		if v.err != nil || v.receipt.Template.Revision != 2 {
			t.Fatal(v)
		}
		if v.receipt.Conflict {
			conflict++
		} else {
			success++
		}
	}
	if success != 1 || conflict != 1 || f.calls.Load() != 2 {
		t.Fatal("revision race or duplicate verification", success, conflict, f.calls.Load())
	}
	current, e := s.Get(p.ID)
	if e != nil {
		t.Fatal(e)
	}
	durable, e := templateResult(current, templates.ErrDurability)
	if e != nil || !durable.DurabilityUncertain || durable.Conflict || durable.Template.ID != p.ID || durable.Template.Revision != 2 {
		t.Fatal("publication uncertainty not projected", durable, e)
	}
}
func TestPreviewTemplateCancellationAndShutdown(t *testing.T) {
	started := make(chan struct{})
	f := &templateInventoryFixture{verify: func(ctx context.Context, _ kernels.InstallRef) (kernels.Installed, error) {
		close(started)
		<-ctx.Done()
		return kernels.Installed{}, ctx.Err()
	}}
	a, s := templateFixture(t, f)
	done := make(chan error, 1)
	go func() {
		_, e := a.CreatePreviewTemplate(templateName, "", "chromium", templateVersion, templateDigest)
		done <- e
	}()
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("verification not started")
	}
	a.cancel()
	select {
	case e := <-done:
		if !errors.Is(e, context.Canceled) {
			t.Fatal("cancellation ignored", e)
		}
	case <-time.After(time.Second):
		t.Fatal("verification did not cancel")
	}
	if rows, e := s.List(); e != nil || len(rows) != 0 {
		t.Fatal("cancelled verification published", e)
	}
	a.shutdown(context.Background())
	if a.templates.store != nil {
		t.Fatal("store left open")
	}
	if _, e := s.List(); !errors.Is(e, templates.ErrClosed) {
		t.Fatal("store not closed", e)
	}
	if _, e := a.ListPreviewTemplates(); !errors.Is(e, context.Canceled) {
		t.Fatal("store reopened after shutdown", e)
	}
}
