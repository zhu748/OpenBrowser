//go:build linux && amd64

package integration_test

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
)

const (
	jammyTag     = "158.0.8127.107"
	jammyAsset   = "ungoogled-chromium-158.0.8127.107-1-x86_64_linux.tar.xz"
	jammyURL     = "https://github.com/adryfish/fingerprint-chromium/releases/download/" + jammyTag + "/" + jammyAsset
	jammyBytes   = int64(167293320)
	jammyArchive = "c2a1f0aae7e04b66a9e3603275399a15c56fc701658fd9a563e0e075c8050963"
	jammyTree    = "c296e527fd6a53647aa75ab3c13acc7d7225f883c63f7265e367e7388b2c750d"
)

var jammyRef = kernels.InstallRef{Kernel: kernels.FingerprintChromium, SHA256: jammyArchive}
var jammyTarget = sharedTarget{string(kernels.FingerprintChromium), jammyTag, "linux", "amd64", jammyAsset, jammyBytes, jammyArchive, jammyTree, false}

func selectJammyExact(vs []kernels.Version) (kernels.Version, error) {
	var found kernels.Version
	n := 0
	for _, v := range vs {
		if v.Tag == jammyTag {
			found = v
			n++
		}
	}
	if n != 1 || found.Kernel != jammyRef.Kernel || found.Prerelease || found.Asset.Name != jammyAsset ||
		found.Asset.URL != jammyURL || found.Asset.Size != jammyBytes || found.Asset.SHA256 != jammyArchive || found.Asset.Format != "tar.xz" {
		return kernels.Version{}, errors.New("exact official Chromium archive unavailable or changed")
	}
	return found, nil
}

func verifyJammyManifest(m kernels.Installed) bool {
	return m.Ref == jammyRef && m.Tag == jammyTag && m.Platform == sharedPlatform && m.AssetName == jammyAsset &&
		m.TreeSHA256 == jammyTree && m.Integrity == "verified" && m.PrereleaseKnown && !m.Prerelease &&
		filepath.Base(m.Executable) == "chrome"
}

func jammyIdentity() (sharedIdentity, error) {
	id, err := sharedBinaryIdentity()
	id.Target = jammyTarget
	return id, err
}

func jammyWorkspace() (string, string, error) {
	root, report, err := sharedWorkspace()
	if err != nil || !strings.HasPrefix(filepath.Base(filepath.Dir(root)), "ob-shared-generation-chromium-") {
		return "", "", errSharedWorkspace
	}
	return root, report, nil
}

type jammyReceipt struct {
	Schema           string             `json:"schema"`
	Status           string             `json:"status"`
	Identity         sharedIdentity     `json:"identity"`
	Phases           []sharedPhase      `json:"phases"`
	CyclesStarted    int                `json:"cyclesStarted"`
	CyclesCompleted  int                `json:"cyclesCompleted"`
	FailurePhase     string             `json:"failurePhase,omitempty"`
	Diagnostics      []sharedDiagnostic `json:"diagnostics,omitempty"`
	CleanupConfirmed bool               `json:"cleanupConfirmed"`
}

// Write only controlled phase names and allowlisted diagnostics, even on failure.
func jammyRecorder(t *testing.T, dir, name, schema string, id sharedIdentity) (*jammyReceipt, func(string, func() error)) {
	t.Helper()
	r := &jammyReceipt{Schema: schema, Status: "incomplete", Identity: id, Phases: []sharedPhase{}}
	if err := writeSharedJSON(dir, name, r, true); err != nil {
		t.Fatal("cannot reserve sanitized Chromium receipt")
	}
	t.Cleanup(func() {
		if err := writeSharedJSON(dir, name, r, false); err != nil {
			t.Error("cannot finish sanitized Chromium receipt")
		}
	})
	return r, func(namePhase string, f func() error) {
		t.Helper()
		start := time.Now()
		err := f()
		r.Phases = append(r.Phases, sharedPhase{namePhase, err == nil, time.Since(start).Milliseconds()})
		if err != nil {
			r.FailurePhase = namePhase
		}
		if e := writeSharedJSON(dir, name, r, false); e != nil {
			t.Fatal("cannot update sanitized Chromium receipt")
		}
		if err != nil {
			t.Fatalf("Chromium short gate incomplete: %s", namePhase)
		}
	}
}

func TestPrepareChromiumJammyShort(t *testing.T) {
	if os.Getenv("OPENBROWSER_CHROMIUM_JAMMY_PREPARE") != "1" {
		t.Skip("explicit fixed Chromium preparation")
	}
	if os.Getuid() == 0 || os.Getuid() != os.Geteuid() || os.Getenv("OPENBROWSER_SHARED_GEN_RUNTIME") != "" || kernels.HostPlatform() != sharedPlatform {
		t.Fatal("invalid preparation host")
	}
	root, out, err := jammyWorkspace()
	if err != nil {
		t.Fatal("private preparation workspace unconfirmed")
	}
	id, err := jammyIdentity()
	if err != nil {
		t.Fatal("binary identity unconfirmed")
	}
	r, phase := jammyRecorder(t, out, "chromium-prep.json", "ob-chromium-jammy-prep-v1", id)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Minute)
	defer cancel()
	phase("fresh_disposable_storage", func() error {
		if e := sharedDiskAtLeast(filepath.Dir(root), 8<<30); e != nil {
			return e
		}
		if e := os.Mkdir(root, 0700); e != nil {
			return e
		}
		if !privateSharedDir(root) {
			return errSharedWorkspace
		}
		return nil
	})
	var selected kernels.Version
	phase("exact_official_release", func() error {
		vs, e := kernels.NewCatalog().List(ctx, kernels.FingerprintChromium, sharedPlatform)
		if e != nil {
			return e
		}
		selected, e = selectJammyExact(vs)
		return e
	})
	var store *kernels.Store
	phase("install_verified_archive", func() error {
		cache, e := kernels.NewCache(filepath.Join(root, "cache"))
		if e != nil {
			return e
		}
		store, e = kernels.NewStore(filepath.Join(root, "kernels"), cache)
		if e != nil {
			return e
		}
		m, e := store.Install(ctx, selected, nil)
		if e != nil || !verifyJammyManifest(m) {
			return errSharedArtifact
		}
		return nil
	})
	phase("reverify_exact_tree", func() error {
		m, e := store.Verify(ctx, jammyRef)
		if e != nil || !verifyJammyManifest(m) {
			return errSharedArtifact
		}
		_, e = store.CheckedExecutable(ctx, jammyRef)
		return e
	})
	phase("seal_prepared_receipt", func() error {
		return writeSharedJSON(root, sharedReadyFile, sharedReadyReceipt{sharedReadySchema, "verified", id}, true)
	})
	r.Status = "verified"
}

// Run a real nested namespace creation under the ordinary non-root runner;
// do not edit sysctl, AppArmor, sandbox helpers or process flags.
func jammyNamespacePreflight(ctx context.Context) error {
	c, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	return exec.CommandContext(c, "/usr/bin/unshare", "--user", "--map-root-user", "--mount", "--net", "--pid", "--fork", "/usr/bin/true").Run()
}

func jammyDependencyPreflight(ctx context.Context, exe string) error {
	c, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	// ldd only on the exact manifest-verified ELF, inside isolated runtime.
	out, e := exec.CommandContext(c, "/usr/bin/ldd", exe).Output()
	if e != nil || len(out) == 0 || len(out) > 1<<20 || strings.Contains(string(out), "not found") || !strings.Contains(string(out), "libc.so") {
		return errors.New("native loader prerequisites incomplete")
	}
	return nil
}

func jammyRunning(s processes.Status) bool {
	return s.PID > 1 && s.ProfileID == "chromium-jammy-owned" && s.Family == processes.Chromium &&
		s.State == processes.Running && !s.CleanupUnconfirmed && !s.StartedAt.IsZero()
}

func (r *jammyReceipt) observeDiagnostics(cycle int, s processes.Status) {
	d := s.StartupDiagnostics
	r.Diagnostics = append(r.Diagnostics, sharedDiagnostic{fmt.Sprintf("cycle_%d", cycle), d.Codes(), d.StderrBytes, d.Signal, d.Truncated, d.DrainIncomplete})
}

func jammyExactProcess(exe string, s processes.Status) bool {
	if !jammyRunning(s) {
		return false
	}
	expected, e := os.Stat(exe)
	if e != nil {
		return false
	}
	observed, e := os.Stat(fmt.Sprintf("/proc/%d/exe", s.PID))
	return e == nil && os.SameFile(expected, observed)
}

func TestLiveChromiumJammyShort(t *testing.T) {
	if os.Getenv("OPENBROWSER_SHARED_GEN_RUNTIME") != "1" {
		t.Skip("explicit fixed Chromium runtime")
	}
	root, out, err := jammyWorkspace()
	if err != nil {
		t.Fatal("dedicated Chromium workspace unconfirmed")
	}
	id, err := jammyIdentity()
	if err != nil {
		t.Fatal("binary identity unconfirmed")
	}
	r, phase := jammyRecorder(t, out, "chromium-runtime.json", "ob-chromium-jammy-runtime-v1", id)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	phase("isolation_preflight", func() error { return guardSharedIsolation(ctx) })
	phase("native_nested_namespace_preflight", func() error { return jammyNamespacePreflight(ctx) })
	runtimeRoot := os.Getenv("OB_SHARED_PRIVATE_RUNTIME")
	var store *kernels.Store
	var exe string
	storeDir := filepath.Join(root, "kernels")
	phase("exact_prepared_generation", func() error {
		if e := readSharedReady(root, id); e != nil {
			return e
		}
		for _, p := range []string{storeDir, filepath.Join(storeDir, "versions"), filepath.Join(storeDir, "pins"), filepath.Join(storeDir, "locks")} {
			if !privateSharedDir(p) {
				return errSharedWorkspace
			}
		}
		entries, e := os.ReadDir(filepath.Join(storeDir, "versions"))
		if e != nil || len(entries) != 1 || !entries[0].IsDir() || entries[0].Name() != string(jammyRef.Kernel)+"-"+jammyArchive {
			return errSharedArtifact
		}
		cache, e := kernels.NewCache(filepath.Join(runtimeRoot, "unused-cache"))
		if e != nil {
			return e
		}
		store, e = kernels.NewStore(storeDir, cache)
		if e != nil {
			return e
		}
		m, e := store.Verify(ctx, jammyRef)
		if e != nil || !verifyJammyManifest(m) {
			return errSharedArtifact
		}
		exe, e = store.CheckedExecutable(ctx, jammyRef)
		return e
	})
	phase("native_loader_dependencies", func() error { return jammyDependencyPreflight(ctx, exe) })
	var manager *processes.Supervisor
	dataRoot := filepath.Join(runtimeRoot, "profiles")
	dir := filepath.Join(dataRoot, "owned")
	var original os.FileInfo
	phase("fresh_owned_profile", func() error {
		if e := sharedDiskAtLeast(runtimeRoot, 2<<30); e != nil {
			return e
		}
		if e := os.Mkdir(dataRoot, 0700); e != nil {
			return e
		}
		if e := os.Mkdir(dir, 0700); e != nil {
			return e
		}
		if !privateSharedDir(dataRoot) || !privateSharedDir(dir) {
			return errSharedWorkspace
		}
		var e error
		original, e = os.Lstat(dir)
		return e
	})
	phase("owned_supervisor", func() error {
		var e error
		manager, e = processes.NewWithStartupDiagnostics(filepath.Join(storeDir, "versions"), dataRoot)
		return e
	})
	shutdownDone := false
	defer func() {
		if shutdownDone {
			return
		}
		c, done := context.WithTimeout(context.Background(), 20*time.Second)
		defer done()
		if e := manager.Shutdown(c); e != nil {
			t.Error("owned cleanup not confirmed")
		}
	}()
	identity := func() error {
		fi, e := os.Lstat(dir)
		if e != nil || !privateSharedDir(dir) || !os.SameFile(fi, original) {
			return errSharedWorkspace
		}
		return nil
	}
	profileID := "chromium-jammy-owned"
	var previous processes.Status
	for i := 1; i <= 2; i++ {
		var started processes.Status
		phase(fmt.Sprintf("cycle_%d_start", i), func() error {
			if e := guardSharedIsolation(ctx); e != nil {
				return e
			}
			if e := identity(); e != nil {
				return e
			}
			m, e := store.CheckedExecutable(ctx, jammyRef)
			if e != nil || m != exe {
				return errSharedArtifact
			}
			c, done := context.WithTimeout(ctx, 30*time.Second)
			defer done()
			started, e = manager.Start(c, processes.LaunchSpec{ProfileID: profileID, Family: processes.Chromium, Executable: exe, DataDir: dir, OpenBlankPage: true})
			if e != nil {
				if status, ok := manager.Status(profileID); ok && status.ProfileID == profileID && status.Family == processes.Chromium && status.StartedAt.After(previous.StartedAt) {
					r.observeDiagnostics(i, status)
				}
				return e
			}
			r.CyclesStarted++
			if !jammyRunning(started) || !started.StartedAt.After(previous.StartedAt) || started.PID == previous.PID {
				return errSharedLifecycle
			}
			return nil
		})
		phase(fmt.Sprintf("cycle_%d_observed_owned_live", i), func() error {
			end := time.Now().Add(7 * time.Second)
			// Observe the exact executable inode in the owned leader throughout.
			for {
				s, ok := manager.Status(profileID)
				if !ok || !sharedSameInstance(started, s) || !jammyExactProcess(exe, s) {
					if ok && sharedSameInstance(started, s) {
						r.observeDiagnostics(i, s)
					}
					return errSharedLifecycle
				}
				if !time.Now().Before(end) {
					return guardSharedIsolation(ctx)
				}
				select {
				case <-ctx.Done():
					return ctx.Err()
				case <-time.After(250 * time.Millisecond):
				}
			}
		})
		phase(fmt.Sprintf("cycle_%d_confirm_owned_stop", i), func() error {
			c, done := context.WithTimeout(ctx, 20*time.Second)
			defer done()
			if e := manager.Stop(c, profileID); e != nil {
				return e
			}
			s, ok := manager.Status(profileID)
			if !ok || !sharedExited(started, s) {
				return errSharedLifecycle
			}
			r.observeDiagnostics(i, s)
			if e := identity(); e != nil {
				return e
			}
			lease, e := processes.AcquireStoppedDataLease(dataRoot, dir)
			if e != nil {
				return e
			}
			e = errors.Join(lease.Validate(), lease.Close())
			if e != nil {
				return e
			}
			entries, e := os.ReadDir(dir)
			if e != nil || len(entries) == 0 {
				return errSharedLifecycle
			}
			r.CyclesCompleted++
			previous = started
			return nil
		})
	}
	phase("exact_tree_reverified", func() error {
		m, e := store.Verify(ctx, jammyRef)
		if e != nil || !verifyJammyManifest(m) {
			return errSharedArtifact
		}
		return nil
	})
	phase("owned_shutdown", func() error {
		c, done := context.WithTimeout(ctx, 20*time.Second)
		defer done()
		err := manager.Shutdown(c)
		shutdownDone = err == nil
		return err
	})
	r.CleanupConfirmed = true
	phase("isolation_postflight", func() error { return guardSharedIsolation(ctx) })
	r.Status = "passed"
}

func TestChromiumJammyExactSelection(t *testing.T) {
	good := kernels.Version{Kernel: jammyRef.Kernel, Tag: jammyTag, Asset: kernels.Asset{Name: jammyAsset, URL: jammyURL, Size: jammyBytes, SHA256: jammyArchive, Format: "tar.xz"}}
	if _, e := selectJammyExact([]kernels.Version{good}); e != nil {
		t.Fatal(e)
	}
	for _, mutate := range []func(*kernels.Version){
		func(v *kernels.Version) { v.Asset.SHA256 = "changed" }, func(v *kernels.Version) { v.Asset.URL = "https://example.invalid" }, func(v *kernels.Version) { v.Prerelease = true },
		func(v *kernels.Version) { v.Kernel = kernels.Camoucat }, func(v *kernels.Version) { v.Asset.Size++ }, func(v *kernels.Version) { v.Tag = "150.0.1.0" },
	} {
		v := good
		mutate(&v)
		if _, e := selectJammyExact([]kernels.Version{v}); e == nil {
			t.Fatal("accepted altered generation")
		}
	}
	if _, e := selectJammyExact([]kernels.Version{good, good}); e == nil {
		t.Fatal("accepted ambiguous generation")
	}
	m := kernels.Installed{Ref: jammyRef, Tag: jammyTag, Platform: sharedPlatform, AssetName: jammyAsset, TreeSHA256: jammyTree, Executable: "chrome", Integrity: "verified", PrereleaseKnown: true}
	if !verifyJammyManifest(m) {
		t.Fatal("rejected exact manifest")
	}
	m.TreeSHA256 = "changed"
	if verifyJammyManifest(m) {
		t.Fatal("accepted changed tree")
	}
}

func TestChromiumJammyOwnedLiveObservation(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	s := processes.Status{ProfileID: "chromium-jammy-owned", Family: processes.Chromium, State: processes.Running, PID: os.Getpid(), StartedAt: time.Now()}
	if !jammyExactProcess(exe, s) {
		t.Fatal("exact live self executable could not be observed")
	}
	for _, mutate := range []func(*processes.Status){
		func(s *processes.Status) { s.State = processes.Exited }, func(s *processes.Status) { s.ProfileID = "other" }, func(s *processes.Status) { s.CleanupUnconfirmed = true },
		func(s *processes.Status) { s.PID = 0 }, func(s *processes.Status) { s.Family = processes.Firefox },
	} {
		x := s
		mutate(&x)
		if jammyExactProcess(exe, x) {
			t.Fatal("accepted invalid owned observation")
		}
	}
	if jammyExactProcess("/usr/bin/true", s) {
		t.Fatal("accepted substituted executable")
	}
}
