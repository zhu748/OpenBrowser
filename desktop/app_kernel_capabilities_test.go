package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/browserconfig"
	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
)

type rejectCapabilityCatalog struct{}

func (rejectCapabilityCatalog) List(context.Context, kernels.KernelID, kernels.Platform) ([]kernels.Version, error) {
	panic("capability report must never consult the release catalog")
}

type capabilityInventoryWithoutVerify struct{}

func (capabilityInventoryWithoutVerify) Install(context.Context, kernels.Version, kernels.Progress) (kernels.Installed, error) {
	panic("capability report must never install")
}
func (capabilityInventoryWithoutVerify) InstalledVersionsContext(context.Context) ([]kernels.Installed, error) {
	panic("capability report must never implicitly scan all generations")
}

type capabilityInventoryFixture struct {
	capabilityInventoryWithoutVerify
	calls []kernels.InstallRef
	ctx   context.Context
	check func(context.Context, kernels.InstallRef) (kernels.Installed, error)
}

func (s *capabilityInventoryFixture) Verify(ctx context.Context, ref kernels.InstallRef) (kernels.Installed, error) {
	s.calls = append(s.calls, ref)
	s.ctx = ctx
	return s.check(ctx, ref)
}

func capabilitiesAppFixture(t *testing.T, s installStore) *App {
	t.Helper()
	a := NewApp(rejectCapabilityCatalog{})
	a.tasks.store = s
	t.Cleanup(func() { a.shutdown(context.Background()) })
	return a
}

func syntheticCapabilityInstalled(ref kernels.InstallRef, tag, tree string) kernels.Installed {
	// Only the installed-record metadata is simulated. No path here is
	// meaningful, resolved, opened, downloaded, or executed by this test.
	return kernels.Installed{
		Ref: ref, Tag: tag, Platform: kernels.HostPlatform(), TreeSHA256: tree, Integrity: "verified",
		Executable: "PRIVATE /synthetic/native/executable", AssetName: "PRIVATE synthetic asset",
		Diagnostic: "PRIVATE synthetic verifier diagnostic",
	}
}

func assertDisabledCapabilityReport(t *testing.T, r browserconfig.Capabilities, target browserconfig.Target) {
	t.Helper()
	if r != browserconfig.Lookup(target) || r.Target != target || !target.Valid() {
		t.Fatal("report was not the exact static registry projection")
	}
	for _, f := range []browserconfig.Capability{r.ManagedProfileDirectory, r.UILanguage, r.UITheme} {
		if f.Supported || f.Reason == "" || (f.Evidence != browserconfig.None && f.Evidence != browserconfig.Upstream && f.Evidence != browserconfig.Advertised && f.Evidence != browserconfig.NativeProfileLifecycle && f.Evidence != browserconfig.NativeRestartIntegrityRejected) {
			t.Fatal("report overstated verified support")
		}
	}
	if r.UILanguage.Evidence == browserconfig.NativeProfileLifecycle || r.UITheme.Evidence == browserconfig.NativeProfileLifecycle || r.UILanguage.Evidence == browserconfig.NativeRestartIntegrityRejected || r.UITheme.Evidence == browserconfig.NativeRestartIntegrityRejected {
		t.Fatal("runtime directory observation became browser preference evidence")
	}
	if !r.ArtifactReviewed && r.VersionObserved != "" {
		t.Fatal("unreviewed target inherited a reviewed version observation")
	}
	if r.ArtifactReviewed && r.VersionObserved == "" {
		t.Fatal("reviewed target lost static version evidence")
	}
	b, e := json.Marshal(r)
	if e != nil {
		t.Fatal(e)
	}
	for _, private := range []string{"PRIVATE", "/synthetic/", "executable", "assetName", "diagnostic", "dataDirId", "userAgent", "password", "proxy", "script", "arguments", "flags"} {
		if strings.Contains(string(b), private) {
			t.Fatal("unexpected native/identity/credential information in capability DTO")
		}
	}
	var root map[string]json.RawMessage
	if e = json.Unmarshal(b, &root); e != nil {
		t.Fatal(e)
	}
	wantFields := 5
	if r.ArtifactReviewed {
		wantFields++
	}
	if len(root) != wantFields || root["target"] == nil || root["artifactReviewed"] == nil ||
		root["managedProfileDirectory"] == nil || root["uiLanguage"] == nil || root["uiTheme"] == nil {
		t.Fatal("capability DTO not limited to static fields")
	}
	var wireTarget map[string]json.RawMessage
	if e = json.Unmarshal(root["target"], &wireTarget); e != nil || len(wireTarget) != 5 {
		t.Fatal("target DTO not limited to exact artifact identity", e)
	}
	for _, name := range []string{"kernel", "tag", "platform", "archiveSha256", "treeSha256"} {
		if wireTarget[name] == nil {
			t.Fatal("target DTO missing identity field", name)
		}
	}
	var wirePlatform map[string]json.RawMessage
	if e = json.Unmarshal(wireTarget["platform"], &wirePlatform); e != nil || len(wirePlatform) != 2 || wirePlatform["os"] == nil || wirePlatform["arch"] == nil {
		t.Fatal("platform DTO not limited to OS and architecture", e)
	}
}

func TestGetPreviewKernelCapabilitiesExactStaticEvidence(t *testing.T) {
	if !capabilityPlatformSupported(kernels.HostPlatform()) {
		t.Skip("preview does not support this host platform")
	}
	for _, tt := range []struct {
		id                 kernels.KernelID
		tag, archive, tree string
	}{
		{kernels.FingerprintChromium, "158.0.8127.107", "c2a1f0aae7e04b66a9e3603275399a15c56fc701658fd9a563e0e075c8050963", "c296e527fd6a53647aa75ab3c13acc7d7225f883c63f7265e367e7388b2c750d"},
		{kernels.Camoucat, "v159.0-beta.54", "120c0be0073fb6918fd4af8b0c643cc43454146e39546c59b9b2ae41881e4336", "714a52225b64f06c3728dca4e7ca0ce5fcfe737cb531b58f3f4852d1f2b2ef22"},
	} {
		t.Run(string(tt.id), func(t *testing.T) {
			ref := kernels.InstallRef{Kernel: tt.id, SHA256: tt.archive}
			installed := syntheticCapabilityInstalled(ref, tt.tag, tt.tree)
			f := &capabilityInventoryFixture{check: func(ctx context.Context, got kernels.InstallRef) (kernels.Installed, error) {
				deadline, ok := ctx.Deadline()
				if !ok || deadline.Before(time.Now()) || time.Until(deadline) > 10*time.Minute || got != ref {
					t.Fatal("verification was not bounded to the requested immutable reference")
				}
				return installed, nil
			}}
			a := capabilitiesAppFixture(t, f)
			report, e := a.GetPreviewKernelCapabilities(string(ref.Kernel), ref.SHA256)
			if e != nil || len(f.calls) != 1 || f.calls[0] != ref || f.ctx.Err() != context.Canceled {
				t.Fatal("exact capability verification not performed once with a canceled child context", e)
			}
			assertDisabledCapabilityReport(t, report, browserconfig.FromInstalled(installed))
			reviewedHost := kernels.HostPlatform() == (kernels.Platform{OS: "linux", Arch: "amd64"})
			if tt.id == kernels.FingerprintChromium && (report.ManagedProfileDirectory.Evidence == browserconfig.NativeRestartIntegrityRejected) != reviewedHost {
				t.Fatal("historical restart risk did not match the exact host target")
			}
			if report.ArtifactReviewed != reviewedHost {
				t.Fatal("exact artifact review inherited by a different platform")
			}
			// Same release/archive labels, another verified tree: the report
			// must explicitly remain unreviewed, with no inherited help or
			// documentation claims about adapter behavior.
			installed.TreeSHA256 = strings.Repeat("b", 64)
			report, e = a.GetPreviewKernelCapabilities(string(ref.Kernel), ref.SHA256)
			if e != nil || len(f.calls) != 2 || report.ArtifactReviewed || report.VersionObserved != "" {
				t.Fatal("same label transferred review to changed tree", e)
			}
			assertDisabledCapabilityReport(t, report, browserconfig.FromInstalled(installed))
			for _, feature := range []browserconfig.Capability{report.ManagedProfileDirectory, report.UILanguage, report.UITheme} {
				if feature.Evidence != browserconfig.None {
					t.Fatal("unreviewed tree inherited static evidence")
				}
			}
			if a.profiles.store != nil || a.processes.manager != nil || a.templates.store != nil || a.tasks.store != f || a.tasks.inventory != nil {
				t.Fatal("report initialized or changed unrelated services")
			}
		})
	}
}

func TestGetPreviewKernelCapabilitiesInvalidAndUnavailableNoInitialization(t *testing.T) {
	a := capabilitiesAppFixture(t, nil)
	digest := strings.Repeat("a", 64)
	for _, tt := range []struct{ kernel, digest string }{
		{"", digest}, {"https://synthetic.invalid", digest}, {" camoucat", digest},
		{"camoucat", ""}, {"camoucat", strings.Repeat("A", 64)}, {"camoucat", strings.Repeat("g", 64)},
		{"camoucat", digest + " "}, {"camoucat", strings.Repeat("a", 65)},
	} {
		if out, e := a.GetPreviewKernelCapabilities(tt.kernel, tt.digest); out != (browserconfig.Capabilities{}) || e != errPreviewCapabilitiesInvalid {
			t.Fatal("invalid renderer selection accepted or leaked", e)
		}
	}
	if capabilityPlatformSupported(kernels.HostPlatform()) {
		if out, e := a.GetPreviewKernelCapabilities("camoucat", digest); out != (browserconfig.Capabilities{}) || e != errPreviewCapabilitiesUnavailable {
			t.Fatal("missing store produced capability result", e)
		}
	}
	if a.tasks.store != nil || a.tasks.inventory != nil || a.processes.manager != nil || a.profiles.store != nil {
		t.Fatal("invalid or unavailable report initialized local store/network/browser services")
	}
	a.tasks.store = capabilityInventoryWithoutVerify{}
	if out, e := a.GetPreviewKernelCapabilities("camoucat", digest); out != (browserconfig.Capabilities{}) || e != errPreviewCapabilitiesUnsupported {
		t.Fatal("non-verifying service accepted", e)
	}
	if a.processes.manager != nil || a.profiles.store != nil || a.tasks.inventory != nil {
		t.Fatal("unsupported service initialized unrelated state")
	}
}

func TestGetPreviewKernelCapabilitiesRejectsInvalidVerifierResults(t *testing.T) {
	if !capabilityPlatformSupported(kernels.HostPlatform()) {
		t.Skip("preview does not support this host platform")
	}
	ref := kernels.InstallRef{Kernel: kernels.FingerprintChromium, SHA256: strings.Repeat("a", 64)}
	for _, tt := range []struct {
		name   string
		mutate func(*kernels.Installed)
	}{
		{"different digest", func(v *kernels.Installed) { v.Ref.SHA256 = strings.Repeat("b", 64) }},
		{"different kernel", func(v *kernels.Installed) { v.Ref.Kernel = kernels.Camoucat }},
		{"wrong OS", func(v *kernels.Installed) { v.Platform.OS = "PRIVATE /wrong" }},
		{"wrong architecture", func(v *kernels.Installed) { v.Platform.Arch = "wrong" }},
		{"corrupt", func(v *kernels.Installed) { v.Integrity = "corrupt" }},
		{"unverified", func(v *kernels.Installed) { v.Integrity = "unverified" }},
		{"missing integrity", func(v *kernels.Installed) { v.Integrity = "" }},
		{"missing tree digest", func(v *kernels.Installed) { v.TreeSHA256 = "" }},
		{"noncanonical tree digest", func(v *kernels.Installed) { v.TreeSHA256 = strings.Repeat("E", 64) }},
		{"oversized tree digest", func(v *kernels.Installed) { v.TreeSHA256 = strings.Repeat("e", 65) }},
		{"missing tag", func(v *kernels.Installed) { v.Tag = "" }},
		{"wrong family tag", func(v *kernels.Installed) { v.Tag = "v159.0-beta.54" }},
		{"nonrelease tag", func(v *kernels.Installed) { v.Tag = "latest" }},
		{"malformed tag", func(v *kernels.Installed) { v.Tag = "../../PRIVATE" }},
		{"oversized tag", func(v *kernels.Installed) { v.Tag = strings.Repeat("1", 65) }},
	} {
		t.Run(tt.name, func(t *testing.T) {
			f := &capabilityInventoryFixture{check: func(_ context.Context, got kernels.InstallRef) (kernels.Installed, error) {
				v := syntheticCapabilityInstalled(got, "158.0.0.1", strings.Repeat("e", 64))
				tt.mutate(&v)
				return v, nil
			}}
			a := capabilitiesAppFixture(t, f)
			out, e := a.GetPreviewKernelCapabilities(string(ref.Kernel), ref.SHA256)
			if out != (browserconfig.Capabilities{}) || e != errPreviewCapabilitiesUnverified || len(f.calls) != 1 || strings.Contains(e.Error(), "PRIVATE") {
				t.Fatal("invalid verifier output became a capability receipt", e)
			}
			if a.processes.manager != nil || a.profiles.store != nil || a.tasks.inventory != nil {
				t.Fatal("failed verification initialized browser services")
			}
		})
	}
}

func TestGetPreviewKernelCapabilitiesRedactsVerificationErrors(t *testing.T) {
	if !capabilityPlatformSupported(kernels.HostPlatform()) {
		t.Skip("preview does not support this host platform")
	}
	ref := kernels.InstallRef{Kernel: kernels.Camoucat, SHA256: strings.Repeat("a", 64)}
	for _, e := range []error{kernels.ErrIntegrity, kernels.ErrInstallPublicationUnconfirmed, kernels.ErrDurabilityUncertain,
		kernels.ErrReleaseIdentityConflict, browserconfig.ErrInvalid, browserconfig.ErrUnsupported,
		os.ErrNotExist, os.ErrPermission, context.Canceled, context.DeadlineExceeded, errors.New("synthetic unknown failure")} {
		t.Run(e.Error(), func(t *testing.T) {
			failure := fmt.Errorf("%w: PRIVATE /synthetic/selected/path", e)
			f := &capabilityInventoryFixture{check: func(_ context.Context, r kernels.InstallRef) (kernels.Installed, error) {
				// A nonzero verifier result alongside an error is not a
				// verified receipt, even for known durability uncertainty.
				return syntheticCapabilityInstalled(r, "v159.0-beta.54", strings.Repeat("e", 64)), failure
			}}
			a := capabilitiesAppFixture(t, f)
			out, got := a.GetPreviewKernelCapabilities(string(ref.Kernel), ref.SHA256)
			want := previewCapabilitiesBoundaryError(e)
			if out != (browserconfig.Capabilities{}) || got != want || got == nil || strings.Contains(got.Error(), "PRIVATE") || len(f.calls) != 1 {
				t.Fatal("verification error leaked or became a report", got)
			}
		})
	}
}

func syntheticCapabilityJob(ref kernels.InstallRef) *kernelJob {
	done := make(chan struct{})
	close(done)
	return &kernelJob{ref: ref, status: KernelInstallStatus{State: "installing"}, done: done}
}

func TestGetPreviewKernelCapabilitiesRejectsActiveOrUnconfirmedPublication(t *testing.T) {
	if !capabilityPlatformSupported(kernels.HostPlatform()) {
		t.Skip("preview does not support this host platform")
	}
	ref := kernels.InstallRef{Kernel: kernels.Camoucat, SHA256: strings.Repeat("a", 64)}
	other := kernels.InstallRef{Kernel: kernels.Camoucat, SHA256: strings.Repeat("b", 64)}
	var a *App
	var duringVerify func()
	f := &capabilityInventoryFixture{check: func(_ context.Context, got kernels.InstallRef) (kernels.Installed, error) {
		if duringVerify != nil {
			duringVerify()
		}
		return syntheticCapabilityInstalled(got, "v159.0-beta.54", strings.Repeat("e", 64)), nil
	}}
	a = capabilitiesAppFixture(t, f)
	a.tasks.blocked[ref] = struct{}{}
	if out, e := a.GetPreviewKernelCapabilities(string(ref.Kernel), ref.SHA256); out != (browserconfig.Capabilities{}) || e != kernels.ErrInstallPublicationUnconfirmed || len(f.calls) != 0 {
		t.Fatal("unconfirmed selected generation was verified/reported", e)
	}
	delete(a.tasks.blocked, ref)
	a.tasks.jobs["synthetic"] = syntheticCapabilityJob(ref)
	if out, e := a.GetPreviewKernelCapabilities(string(ref.Kernel), ref.SHA256); out != (browserconfig.Capabilities{}) || e != errPreviewCapabilitiesInstalling || len(f.calls) != 0 {
		t.Fatal("in-progress selected generation was verified/reported", e)
	}
	delete(a.tasks.jobs, "synthetic")
	a.tasks.blocked[other] = struct{}{}
	a.tasks.jobs["unrelated"] = syntheticCapabilityJob(other)
	if _, e := a.GetPreviewKernelCapabilities(string(ref.Kernel), ref.SHA256); e != nil || len(f.calls) != 1 {
		t.Fatal("unrelated installation blocked exact verified report", e)
	}
	duringVerify = func() {
		a.tasks.mu.Lock()
		defer a.tasks.mu.Unlock()
		a.tasks.blocked[ref] = struct{}{}
	}
	if out, e := a.GetPreviewKernelCapabilities(string(ref.Kernel), ref.SHA256); out != (browserconfig.Capabilities{}) || e != kernels.ErrInstallPublicationUnconfirmed || len(f.calls) != 2 {
		t.Fatal("publication becoming unconfirmed during verification yielded report", e)
	}
	delete(a.tasks.blocked, ref)
	duringVerify = func() {
		a.tasks.mu.Lock()
		defer a.tasks.mu.Unlock()
		a.tasks.jobs["synthetic"] = syntheticCapabilityJob(ref)
	}
	if out, e := a.GetPreviewKernelCapabilities(string(ref.Kernel), ref.SHA256); out != (browserconfig.Capabilities{}) || e != errPreviewCapabilitiesInstalling || len(f.calls) != 3 {
		t.Fatal("installation beginning during verification yielded report", e)
	}
	delete(a.tasks.jobs, "synthetic")
	duringVerify = a.cancel
	if out, e := a.GetPreviewKernelCapabilities(string(ref.Kernel), ref.SHA256); out != (browserconfig.Capabilities{}) || e != context.Canceled || len(f.calls) != 4 {
		t.Fatal("canceled verification yielded report", e)
	}
	if out, e := a.GetPreviewKernelCapabilities(string(ref.Kernel), ref.SHA256); out != (browserconfig.Capabilities{}) || e != context.Canceled || len(f.calls) != 4 {
		t.Fatal("canceled app attempted further verification", e)
	}
}
