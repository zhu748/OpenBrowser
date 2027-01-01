//go:build linux && amd64

package integration_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

func syntheticSharedIsolation() sharedIsolationSnapshot {
	return sharedIsolationSnapshot{
		namespaces: []sharedNS{{"net", "net:[1]", "net:[2]", "net:[2]"}, {"pid", "pid:[3]", "pid:[4]", "pid:[4]"}, {"mnt", "mnt:[5]", "mnt:[6]", "mnt:[6]"}},
		uid:        1000, euid: 1000, groups: []int{}, runtimePrivate: true,
		capabilities: map[string]string{"CapEff": "0000", "CapInh": "0000", "CapAmb": "0000", "CapPrm": "0000"},
		interfaces:   []sharedInterface{{"lo", true, true, []string{"127.0.0.1/8", "::1/128"}}},
		mounts:       []sharedMount{{"/tmp", "0:4"}, {"/run", "0:5"}},
		mountInfo:    []string{"20 10 0:4 / /tmp rw - tmpfs tmpfs rw", "21 10 0:5 / /run rw - tmpfs tmpfs rw"},
	}
}
func TestSharedGenerationIsolationRequiresAllActualGates(t *testing.T) {
	if err := verifySharedIsolation(syntheticSharedIsolation()); err != nil {
		t.Fatal(err)
	}
	cases := map[string]func(*sharedIsolationSnapshot){
		"root":                         func(s *sharedIsolationSnapshot) { s.uid = 0; s.euid = 0 },
		"mismatched uid":               func(s *sharedIsolationSnapshot) { s.euid = 1001 },
		"supplementary groups":         func(s *sharedIsolationSnapshot) { s.groups = []int{0} },
		"capability effective":         func(s *sharedIsolationSnapshot) { s.capabilities["CapEff"] = "1" },
		"capability inherited missing": func(s *sharedIsolationSnapshot) { delete(s.capabilities, "CapInh") },
		"host namespace": func(s *sharedIsolationSnapshot) {
			s.namespaces[0].isolated = s.namespaces[0].host
			s.namespaces[0].observed = s.namespaces[0].host
		},
		"unexpected namespace":     func(s *sharedIsolationSnapshot) { s.namespaces[1].observed = "pid:[999]" },
		"missing mount namespace":  func(s *sharedIsolationSnapshot) { s.namespaces = s.namespaces[:2] },
		"duplicate namespace kind": func(s *sharedIsolationSnapshot) { s.namespaces[1] = s.namespaces[0] },
		"extra down interface":     func(s *sharedIsolationSnapshot) { s.interfaces = append(s.interfaces, sharedInterface{name: "eth0"}) },
		"external address": func(s *sharedIsolationSnapshot) {
			s.interfaces[0].addresses = append(s.interfaces[0].addresses, "10.0.0.1/24")
		},
		"loopback down":         func(s *sharedIsolationSnapshot) { s.interfaces[0].up = false },
		"missing ipv4 loopback": func(s *sharedIsolationSnapshot) { s.interfaces[0].addresses = []string{"::1/128"} },
		"default route4":        func(s *sharedIsolationSnapshot) { s.defaultRoute4 = true },
		"default route6":        func(s *sharedIsolationSnapshot) { s.defaultRoute6 = true },
		"wrong tmpfs device":    func(s *sharedIsolationSnapshot) { s.mounts[0].device = "0:99" },
		"missing run mount":     func(s *sharedIsolationSnapshot) { s.mounts = s.mounts[:1] },
		"host IPC filesystem":   func(s *sharedIsolationSnapshot) { s.mountInfo[1] = "21 10 0:5 / /run rw - ext4 /dev/root rw" },
		"ambient desktop":       func(s *sharedIsolationSnapshot) { s.runtimePrivate = false },
	}
	for name, modify := range cases {
		t.Run(name, func(t *testing.T) {
			s := syntheticSharedIsolation()
			modify(&s)
			if err := verifySharedIsolation(s); !errors.Is(err, errSharedIsolation) {
				t.Fatal("unsafe observation was accepted")
			}
		})
	}
}

func syntheticSharedVersion() kernels.Version {
	return kernels.Version{Kernel: kernels.Camoucat, Tag: sharedTag, Prerelease: true, Asset: kernels.Asset{Name: sharedAssetName, URL: sharedAssetURL, Size: sharedAssetBytes, SHA256: sharedArchiveSHA, Format: "zip"}}
}
func TestSharedGenerationNeverSubstitutesAnotherReleaseOrTree(t *testing.T) {
	v := syntheticSharedVersion()
	if got, err := selectSharedVersion([]kernels.Version{v}); err != nil || !matchesSharedVersion(got) {
		t.Fatal(err)
	}
	for _, mutate := range []func(*kernels.Version){
		func(v *kernels.Version) { v.Kernel = kernels.FingerprintChromium }, func(v *kernels.Version) { v.Tag = "v1.0" },
		func(v *kernels.Version) { v.Prerelease = false }, func(v *kernels.Version) { v.Asset.Size++ },
		func(v *kernels.Version) { v.Asset.SHA256 = "different" }, func(v *kernels.Version) { v.Asset.URL = "https://example.invalid" },
		func(v *kernels.Version) { v.Asset.Name = "other.zip" }, func(v *kernels.Version) { v.Asset.Format = "tar.xz" },
	} {
		changed := v
		mutate(&changed)
		if _, err := selectSharedVersion([]kernels.Version{changed}); !errors.Is(err, errSharedArtifact) {
			t.Fatal("unsafe replacement eligible")
		}
	}
	if _, err := selectSharedVersion([]kernels.Version{v, v}); !errors.Is(err, errSharedArtifact) {
		t.Fatal("ambiguous exact release eligible")
	}
	m := kernels.Installed{Ref: sharedRef, Tag: sharedTag, Platform: sharedPlatform, Executable: sharedExecutable,
		AssetName: sharedAssetName, TreeSHA256: sharedTreeSHA, PrereleaseKnown: true, Prerelease: true, Integrity: "verified"}
	if !matchesSharedInstalled(m) {
		t.Fatal("expected target did not validate")
	}
	m.TreeSHA256 = "different"
	if matchesSharedInstalled(m) {
		t.Fatal("changed installed tree accepted")
	}
}

type fakeSharedLifecycle struct {
	fail                            string
	states                          [2]processes.Status
	starts                          []sharedLabel
	stops                           []sharedLabel
	peak, shutdowns, closes, guards int
}

func (f *fakeSharedLifecycle) Guard(context.Context) error {
	f.guards++
	if f.fail == "initial_guard" || f.fail == "after_a_guard" && len(f.starts) == 1 || f.fail == "postflight" && f.shutdowns > 0 {
		return errSharedIsolation
	}
	return nil
}
func (f *fakeSharedLifecycle) Prepare(context.Context) error {
	if f.fail == "prepare" {
		return errSharedArtifact
	}
	return nil
}
func (f *fakeSharedLifecycle) Start(_ context.Context, l sharedLabel) (processes.Status, error) {
	// Harmless synthetic instance state only; no actual subprocess.
	f.starts = append(f.starts, l)
	if f.fail == "start_b" && l == sharedB {
		return processes.Status{}, errSharedLifecycle
	}
	base := time.Unix(100, 0)
	name := "A"
	pid := 101
	if l == sharedB {
		name = "B"
		pid = 102
	}
	if f.fail == "same_pid" && l == sharedB {
		pid = 101
	}
	st := processes.Status{ProfileID: name, PID: pid, Family: processes.Firefox, State: processes.Running, StartedAt: base.Add(time.Duration(len(f.starts)) * time.Second)}
	if f.fail == "restart_old_instance" && len(f.starts) == 3 {
		st.StartedAt = base.Add(time.Second)
	}
	f.states[l] = st
	live := 0
	for _, status := range f.states {
		if status.State == processes.Running {
			live++
		}
	}
	if live > f.peak {
		f.peak = live
	}
	return st, nil
}
func (f *fakeSharedLifecycle) Status(l sharedLabel) (processes.Status, bool) {
	return f.states[l], f.states[l].ProfileID != ""
}
func (f *fakeSharedLifecycle) Stop(_ context.Context, l sharedLabel) error {
	f.stops = append(f.stops, l)
	if f.fail == "stop_a" && l == sharedA {
		return errSharedLifecycle
	}
	st := f.states[l]
	st.State = processes.Exited
	st.EndedAt = st.StartedAt.Add(time.Second)
	if f.fail == "uncertain_cleanup" && l == sharedA {
		st.CleanupUnconfirmed = true
	}
	f.states[l] = st
	if f.fail == "b_died_after_a_stop" && l == sharedA {
		f.states[sharedB].State = processes.Exited
	}
	if f.fail == "b_replaced_after_a_stop" && l == sharedA {
		f.states[sharedB].StartedAt = f.states[sharedB].StartedAt.Add(time.Second)
	}
	return nil
}
func (f *fakeSharedLifecycle) ActiveLease(sharedLabel) error {
	if f.fail == "active_lease" {
		return errSharedLifecycle
	}
	return nil
}
func (f *fakeSharedLifecycle) StoppedLease(sharedLabel) error {
	if f.fail == "stopped_lease" {
		return errSharedLifecycle
	}
	return nil
}
func (f *fakeSharedLifecycle) HasBrowserEntries(sharedLabel) error {
	if f.fail == "no_browser_entries" {
		return errSharedLifecycle
	}
	return nil
}
func (f *fakeSharedLifecycle) VerifyFinal(context.Context) error {
	if f.fail == "tree_changed" {
		return errSharedArtifact
	}
	return nil
}
func (f *fakeSharedLifecycle) Shutdown(context.Context) error {
	f.shutdowns++
	if f.fail == "shutdown" {
		return errSharedLifecycle
	}
	for i, st := range f.states {
		if st.State == processes.Running {
			st.State = processes.Exited
			st.EndedAt = st.StartedAt.Add(time.Second)
			f.states[i] = st
		}
	}
	return nil
}
func (f *fakeSharedLifecycle) Close() error { f.closes++; return nil }
func executeFakeShared(t *testing.T, f *fakeSharedLifecycle) ([]sharedPhase, error) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	var phases []sharedPhase
	err := runSharedLifecycle(ctx, f, sharedTiming{both: time.Millisecond, peer: time.Millisecond, poll: time.Millisecond}, func(p sharedPhase) error {
		phases = append(phases, p)
		return nil
	})
	return phases, err
}
func TestSharedGenerationLifecycleTwoOwnedProcessesAndRestart(t *testing.T) {
	f := &fakeSharedLifecycle{}
	phases, err := executeFakeShared(t, f)
	if err != nil || !completeSharedPhases(phases) {
		t.Fatal(phases, err)
	}
	if len(f.starts) != 3 || f.starts[0] != sharedA || f.starts[1] != sharedB || f.starts[2] != sharedA || f.peak != 2 {
		t.Fatal("incorrect bounded start sequence", f.starts, f.peak)
	}
	if len(f.stops) != 3 || f.stops[0] != sharedA || f.stops[1] != sharedB || f.stops[2] != sharedA || f.shutdowns != 1 || f.closes != 1 {
		t.Fatal("incorrect stop/cleanup sequence", f.stops, f.shutdowns, f.closes)
	}
	// Fake A deliberately reuses the earlier dead PID, but a new start
	// receipt identity is valid; only simultaneous PID reuse is refused.
}
func TestSharedGenerationLifecycleFailsClosedWithoutNextLaunchOrUnownedCleanup(t *testing.T) {
	cases := map[string]int{"initial_guard": 0, "prepare": 0, "after_a_guard": 1, "start_b": 2, "same_pid": 2,
		"no_browser_entries": 2, "active_lease": 2, "stop_a": 2, "uncertain_cleanup": 2, "stopped_lease": 2,
		"b_died_after_a_stop": 2, "b_replaced_after_a_stop": 2, "restart_old_instance": 3, "tree_changed": 3, "shutdown": 3, "postflight": 3}
	for failure, wantStarts := range cases {
		t.Run(failure, func(t *testing.T) {
			f := &fakeSharedLifecycle{fail: failure}
			phases, err := executeFakeShared(t, f)
			if err == nil || completeSharedPhases(phases) {
				t.Fatal("reported unsafe lifecycle as complete", phases)
			}
			if len(f.starts) != wantStarts || f.peak > 2 || f.shutdowns != 1 || f.closes != 1 {
				t.Fatal("retried launch or missed bounded cleanup", f.starts, f.peak, f.shutdowns, f.closes)
			}
		})
	}
}
func TestSharedGenerationReceiptExactAndBounded(t *testing.T) {
	root := t.TempDir()
	// Test-owned fresh directory only: match the dedicated runner's private mode.
	if err := os.Chmod(root, 0700); err != nil {
		t.Fatal(err)
	}
	want := sharedIdentity{Commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", BinarySHA256: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", Target: exactSharedTarget}
	receipt := sharedReadyReceipt{sharedReadySchema, "verified", want}
	if err := writeSharedJSON(root, sharedReadyFile, receipt, true); err != nil {
		t.Fatal(err)
	}
	if err := readSharedReady(root, want); err != nil {
		t.Fatal(err)
	}
	wrong := want
	wrong.Commit = "cccccccccccccccccccccccccccccccccccccccc"
	if err := readSharedReady(root, wrong); !errors.Is(err, errSharedArtifact) {
		t.Fatal("mismatched prepared receipt accepted")
	}
	if err := writeSharedJSON(root, sharedReadyFile, receipt, true); !errors.Is(err, errSharedWorkspace) {
		t.Fatal("overwrote existing ready receipt")
	}
	if err := os.WriteFile(filepath.Join(root, sharedReadyFile), make([]byte, 8193), 0600); err != nil {
		t.Fatal(err)
	}
	if err := readSharedReady(root, want); !errors.Is(err, errSharedArtifact) {
		t.Fatal("oversized prepared receipt accepted")
	}
}

func TestSharedGenerationDistinctPersistedProfilesAndBoundedDirectoryObservation(t *testing.T) {
	p, err := profiledb.Open(filepath.Join(t.TempDir(), "profiles"))
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	s := &sharedNativeSession{profiles: p, profileDataRoot: p.DataRoot()}
	for i, name := range []string{"Fixture A", "Fixture B"} {
		row, err := p.CreateProfile(profiledb.ProfileDraft{Name: name, Family: profiledb.Firefox, Version: sharedTag, KernelDigest: sharedArchiveSHA})
		if err != nil {
			t.Fatal(err)
		}
		dir, err := p.PrepareDataDir(row.ID, row.Revision)
		if err != nil {
			t.Fatal(err)
		}
		info, err := os.Lstat(dir)
		if err != nil {
			t.Fatal(err)
		}
		s.rows[i], s.dirs[i], s.infos[i] = row, dir, info
	}
	if s.rows[0].ID == s.rows[1].ID || s.rows[0].DataDirID == s.rows[1].DataDirID ||
		os.SameFile(s.infos[0], s.infos[1]) || s.rows[0].Pin() != s.rows[1].Pin() {
		t.Fatal("distinct exact pin fixture failed")
	}
	if err := s.verifyProfile(sharedA); err != nil {
		t.Fatal(err)
	}
	if err := s.StoppedLease(sharedA); err != nil {
		t.Fatal(err)
	}
	if err := s.HasBrowserEntries(sharedA); !errors.Is(err, errSharedLifecycle) {
		t.Fatal("supervisor lease alone counted as browser activity")
	}
	if err := os.WriteFile(filepath.Join(s.dirs[0], "synthetic-only-entry"), []byte("not browser data"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := s.HasBrowserEntries(sharedA); err != nil {
		t.Fatal("bounded local entry presence missing", err)
	}
	if err := s.HasBrowserEntries(sharedB); !errors.Is(err, errSharedLifecycle) {
		t.Fatal("cross-directory entry invented")
	}
	if err := os.Rename(s.dirs[0], s.dirs[0]+".detached"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(s.dirs[0], 0700); err != nil {
		t.Fatal(err)
	}
	if err := s.verifyProfile(sharedA); err == nil {
		t.Fatal("replaced managed directory accepted")
	}
}

func TestSharedGenerationReleaseSelectionFailureClassification(t *testing.T) {
	v := syntheticSharedVersion()
	cases := []struct {
		name string
		rows []kernels.Version
		obs  kernels.CatalogObservation
		err  error
		want string
	}{
		{name: "invalid observation", want: "catalog_observation_unconfirmed"},
		{name: "actual empty pages", obs: kernels.CatalogObservation{Pages: 1}, want: "catalog_empty_release_pages"},
		{name: "filtered rows", obs: kernels.CatalogObservation{Pages: 1, ReleaseRows: 5}, want: "catalog_no_eligible_versions"},
		{name: "rate limited", err: kernels.ErrCatalogRateLimited, want: "catalog_rate_limited"},
		{name: "conflicting official pages", err: kernels.ErrCatalogReleaseChanged, want: "catalog_release_changed"},
		{name: "unclassified transport text", err: errors.New("catalog_rate_limited https://secret.invalid/token"), want: "catalog_unclassified"},
		{name: "duplicate tag", rows: []kernels.Version{v, v}, want: "exact_tag_ambiguous"},
		{name: "exact success", rows: []kernels.Version{v}, want: ""},
	}
	for _, m := range []struct {
		code   string
		mutate func(*kernels.Version)
	}{
		{"exact_tag_not_in_selected_catalog", func(v *kernels.Version) { v.Tag = "v159.0-beta.53" }},
		{"exact_release_identity_mismatch", func(v *kernels.Version) { v.Prerelease = false }},
		{"exact_asset_name_or_format_mismatch", func(v *kernels.Version) { v.Asset.Name = "private/secret.zip" }},
		{"exact_asset_url_mismatch", func(v *kernels.Version) { v.Asset.URL = "https://secret.invalid/token" }},
		{"exact_asset_size_mismatch", func(v *kernels.Version) { v.Asset.Size++ }},
		{"exact_asset_sha256_mismatch", func(v *kernels.Version) { v.Asset.SHA256 = "invalid" }},
	} {
		changed := v
		m.mutate(&changed)
		cases = append(cases, struct {
			name string
			rows []kernels.Version
			obs  kernels.CatalogObservation
			err  error
			want string
		}{name: m.code, rows: []kernels.Version{changed}, want: m.code})
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			observation := tc.obs
			if len(tc.rows) > 0 && observation.Pages == 0 {
				observation = kernels.CatalogObservation{Pages: 1, ReleaseRows: len(tc.rows), EligibleRows: len(tc.rows)}
			}
			selected, code, err := observeSharedReleaseSelection(tc.rows, observation, tc.err)
			if code != tc.want {
				t.Fatalf("got %q, expected %q", code, tc.want)
			}
			if tc.want == "" {
				if err != nil || !matchesSharedVersion(selected) {
					t.Fatal("valid pinned release not selected")
				}
			} else if err == nil || selected != (kernels.Version{}) {
				t.Fatal("failed selection was accepted")
			}
		})
	}
}

// A short test must be selected by its exact isolated test selector. A
// wildcard, prefix, another mode, or unset selector grants no short opt-in.
func TestSharedGenerationFixedShortSelectors(t *testing.T) {
	for _, name := range []string{"TestLiveWebsiteAppearance", "TestLiveNativeAbnormalExitRecovery", "TestLiveNativeTabs"} {
		if !fixedSharedShortSelector("^"+name+"$", name) {
			t.Fatal("exact native selector rejected")
		}
		for _, value := range []string{"", ".*", name, "^TestLive", "^" + name, "^" + name + "$|.*"} {
			if fixedSharedShortSelector(value, name) {
				t.Fatal("ambiguous short selector accepted")
			}
		}
	}
	if fixedSharedShortSelector("^Other$", "Other") {
		t.Fatal("unknown short selector accepted")
	}
}
