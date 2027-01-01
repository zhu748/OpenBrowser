//go:build linux && amd64

package integration_test

import (
	"context"
	"errors"
	"fmt"
	"io"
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
	Schema            string               `json:"schema"`
	Status            string               `json:"status"`
	Identity          sharedIdentity       `json:"identity"`
	Phases            []sharedPhase        `json:"phases"`
	CyclesStarted     int                  `json:"cyclesStarted"`
	CyclesCompleted   int                  `json:"cyclesCompleted"`
	FailurePhase      string               `json:"failurePhase,omitempty"`
	FailureCode       string               `json:"failureCode,omitempty"`
	Diagnostics       []sharedDiagnostic   `json:"diagnostics,omitempty"`
	CleanupConfirmed  bool                 `json:"cleanupConfirmed"`
	FailureCleanup    *jammyFailureCleanup `json:"failureCleanup,omitempty"`
	PayloadDifference *jammyTreeDiff       `json:"payloadDifference,omitempty"`
}

// These are three separate observations, not the two-cycle acceptance gate.
// A successful supervisor shutdown alone does not prove a possibly incomplete
// admission's watchdog lost ownership. The stopped lease adds a point-in-time
// owner check; the postflight separately re-observes the isolated environment.
type jammyFailureCleanup struct {
	SupervisorShutdownReturnedNil bool `json:"supervisorShutdownReturnedNil"`
	StoppedLeaseConfirmed         bool `json:"stoppedLeaseConfirmed"`
	IsolationPostflightConfirmed  bool `json:"isolationPostflightConfirmed"`
}

var errJammyExecutablePath = errors.New("Chromium expected executable path differs")
var errJammyPreviousStatus = errors.New("Chromium previous owned lifecycle receipt unconfirmed")
var errJammyProfileIdentity = errors.New("Chromium owned profile identity unconfirmed")
var errJammyStartReceipt = errors.New("Chromium native start receipt unconfirmed")

// Fixed typed classifications only. No raw path, browser text, error string,
// URL, process ID or per-file name is ever serialized or printed.
func jammyFailureCode(err error) string {
	switch {
	case err == nil:
		return ""
	case errors.Is(err, kernels.ErrIntegrity):
		return "kernel_integrity_rejected"
	case errors.Is(err, kernels.ErrLaunchPathTooLong):
		return "kernel_launch_path_rejected"
	case errors.Is(err, errJammyExecutablePath):
		return "expected_executable_path_mismatch"
	case errors.Is(err, errJammyPreviousStatus):
		return "previous_owned_status_unconfirmed"
	case errors.Is(err, errJammyProfileIdentity):
		return "profile_identity_unconfirmed"
	case errors.Is(err, errJammyStartReceipt):
		return "supervisor_start_receipt_unconfirmed"
	case errors.Is(err, errJammyTreeSnapshot):
		return "readonly_payload_observation_unconfirmed"
	case errors.Is(err, processes.ErrRecoveryRequired):
		return "supervisor_recovery_required"
	case errors.Is(err, processes.ErrBusy):
		return "supervisor_busy"
	case errors.Is(err, processes.ErrClosed):
		return "supervisor_closed"
	case errors.Is(err, processes.ErrUnknown):
		return "supervisor_unknown"
	case errors.Is(err, processes.ErrElevatedBrowserHost):
		return "supervisor_host_rejected"
	case errors.Is(err, context.DeadlineExceeded):
		return "deadline_exceeded"
	case errors.Is(err, context.Canceled):
		return "context_canceled"
	case errors.Is(err, os.ErrPermission):
		return "permission_denied"
	case errors.Is(err, os.ErrNotExist):
		return "required_entry_missing"
	case errors.Is(err, errSharedIsolation):
		return "isolation_unproved"
	case errors.Is(err, errSharedCapacity):
		return "capacity_insufficient"
	case errors.Is(err, errSharedWorkspace):
		return "workspace_unconfirmed"
	case errors.Is(err, errSharedArtifact):
		return "artifact_unconfirmed"
	case errors.Is(err, errSharedLifecycle):
		return "owned_lifecycle_unconfirmed"
	default:
		return "unclassified"
	}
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
			r.FailureCode = jammyFailureCode(err)
		}
		if e := writeSharedJSON(dir, name, r, false); e != nil {
			t.Fatal("cannot update sanitized Chromium receipt")
		}
		if err != nil {
			t.Fatalf("Chromium short gate incomplete: %s (%s)", namePhase, r.FailureCode)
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
		if e != nil {
			return e
		}
		if !verifyJammyManifest(m) {
			return errSharedArtifact
		}
		return nil
	})
	phase("reverify_exact_tree", func() error {
		m, e := store.Verify(ctx, jammyRef)
		if e != nil {
			return e
		}
		if !verifyJammyManifest(m) {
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

// Observe only the exact supervised PID's cwd path/inode. Never log it.
// The native main process must be in its unique managed child, not the
// original verified executable directory or an existing profile directory.
func jammyOwnedCwd(status processes.Status, profile string) (string, os.FileInfo, error) {
	if !jammyRunning(status) {
		return "", nil, errSharedLifecycle
	}
	proc := fmt.Sprintf("/proc/%d/cwd", status.PID)
	name, e := os.Readlink(proc)
	if e != nil || !filepath.IsAbs(name) || filepath.Dir(name) != profile || !processes.IsReservedSupervisorWorkdir(filepath.Base(name)) || !privateSharedDir(name) {
		return "", nil, errSharedWorkspace
	}
	visible, e := os.Lstat(name)
	held, h := os.Stat(proc)
	if e != nil || h != nil || !visible.IsDir() || !os.SameFile(visible, held) {
		return "", nil, errSharedWorkspace
	}
	return name, visible, nil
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
	r, phase := jammyRecorder(t, out, "chromium-runtime.json", "ob-chromium-jammy-runtime-v4", id)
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
		if e != nil {
			return e
		}
		if !verifyJammyManifest(m) {
			return errSharedArtifact
		}
		exe, e = store.CheckedExecutable(ctx, jammyRef)
		return e
	})
	phase("native_loader_dependencies", func() error { return jammyDependencyPreflight(ctx, exe) })
	payload := filepath.Join(storeDir, "versions", string(jammyRef.Kernel)+"-"+jammyArchive, "payload")
	var baseline *jammyTreeSnapshot
	phase("readonly_payload_baseline", func() error {
		if !sharedPathWithin(payload, exe) {
			return errJammyTreeSnapshot
		}
		rel, e := filepath.Rel(payload, exe)
		if e != nil {
			return errJammyTreeSnapshot
		}
		c, done := context.WithTimeout(ctx, 12*time.Second)
		defer done()
		baseline, e = openJammyTreeSnapshot(c, payload, filepath.ToSlash(filepath.Dir(rel)), jammyTree)
		return e
	})
	defer baseline.root.Close()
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
	identity := func() error {
		fi, e := os.Lstat(dir)
		if e != nil || !privateSharedDir(dir) || !os.SameFile(fi, original) {
			return errJammyProfileIdentity
		}
		return nil
	}
	stoppedLease := func() error {
		if e := identity(); e != nil {
			return e
		}
		lease, e := processes.AcquireStoppedDataLease(dataRoot, dir)
		if e != nil {
			return e
		}
		f, e := lease.Root().Stat(".")
		if e != nil || !os.SameFile(f, original) {
			return errors.Join(errJammyProfileIdentity, lease.Close())
		}
		return errors.Join(lease.Validate(), lease.Close())
	}
	shutdownDone := false
	defer func() {
		if r.Status == "passed" {
			return
		}
		// Independent best effort even on an early phase failure. Do not
		// change the failed phase or elevate this to complete acceptance.
		c, done := context.WithTimeout(context.Background(), 20*time.Second)
		defer done()
		if !shutdownDone {
			shutdownDone = manager.Shutdown(c) == nil
		}
		r.FailureCleanup = &jammyFailureCleanup{SupervisorShutdownReturnedNil: shutdownDone}
		if shutdownDone {
			r.FailureCleanup.StoppedLeaseConfirmed = stoppedLease() == nil
		}
		post, cancelPost := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancelPost()
		r.FailureCleanup.IsolationPostflightConfirmed = guardSharedIsolation(post) == nil
		allKnown := r.FailureCleanup.SupervisorShutdownReturnedNil && r.FailureCleanup.StoppedLeaseConfirmed && r.FailureCleanup.IsolationPostflightConfirmed
		if !allKnown {
			t.Error("independent failure cleanup or isolation observation unconfirmed")
		}
		// A rejected verified tree stays rejected. Only observe its read-only
		// difference after owned cleanup and isolated state were confirmed.
		if r.FailureCode == "kernel_integrity_rejected" {
			if !allKnown {
				r.PayloadDifference = &jammyTreeDiff{Status: "cleanup_or_isolation_unconfirmed", BaselineDigest: baseline.digest, BeforeEntries: len(baseline.entries), Details: []jammyTreeChange{}}
			} else {
				diffCtx, cancelDiff := context.WithTimeout(context.Background(), 12*time.Second)
				defer cancelDiff()
				diff := baseline.diff(diffCtx, payload)
				r.PayloadDifference = &diff
			}
		}
	}()
	profileID := "chromium-jammy-owned"
	var previous processes.Status
	var previousCwd string
	for i := 1; i <= 2; i++ {
		var started processes.Status
		var workdir string
		var workInfo os.FileInfo
		phase(fmt.Sprintf("cycle_%d_isolation_preflight", i), func() error { return guardSharedIsolation(ctx) })
		phase(fmt.Sprintf("cycle_%d_previous_owned_status", i), func() error {
			current, ok := manager.Status(profileID)
			if i == 1 {
				if ok {
					return errJammyPreviousStatus
				}
				return nil
			}
			if !ok || !sharedExited(previous, current) {
				return errJammyPreviousStatus
			}
			return nil
		})
		phase(fmt.Sprintf("cycle_%d_profile_identity", i), identity)
		var candidate string
		phase(fmt.Sprintf("cycle_%d_executable_verification", i), func() error {
			// CheckedExecutable already performs full store.Verify followed by
			// checked installed launch-path validation (no duplicate tree scan).
			var e error
			candidate, e = store.CheckedExecutable(ctx, jammyRef)
			return e
		})
		phase(fmt.Sprintf("cycle_%d_expected_executable_path", i), func() error {
			if candidate != exe {
				return errJammyExecutablePath
			}
			return nil
		})
		phase(fmt.Sprintf("cycle_%d_start", i), func() error {
			c, done := context.WithTimeout(ctx, 30*time.Second)
			defer done()
			var e error
			started, e = manager.Start(c, processes.LaunchSpec{ProfileID: profileID, Family: processes.Chromium, Executable: exe, DataDir: dir, OpenBlankPage: true})
			if e != nil {
				if status, ok := manager.Status(profileID); ok && status.ProfileID == profileID && status.Family == processes.Chromium && status.StartedAt.After(previous.StartedAt) {
					r.observeDiagnostics(i, status)
				}
				return e
			}
			r.CyclesStarted++
			if !jammyRunning(started) || !started.StartedAt.After(previous.StartedAt) || started.PID == previous.PID {
				return errJammyStartReceipt
			}
			return nil
		})
		phase(fmt.Sprintf("cycle_%d_owned_private_cwd", i), func() error {
			s, ok := manager.Status(profileID)
			if !ok || !sharedSameInstance(started, s) {
				return errSharedLifecycle
			}
			var e error
			workdir, workInfo, e = jammyOwnedCwd(s, dir)
			// A new unique pathname each launch, proven against the live pid.
			// Inodes may be reused after a confirmed deletion; don't require
			// numeric inode uniqueness beyond simultaneously held identities.
			if e != nil || workdir == previousCwd {
				return errSharedWorkspace
			}
			if previousCwd != "" {
				if _, err := os.Lstat(previousCwd); !errors.Is(err, os.ErrNotExist) {
					return errSharedWorkspace
				}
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
				cwd, info, e := jammyOwnedCwd(s, dir)
				if e != nil || cwd != workdir || !os.SameFile(info, workInfo) {
					return errSharedWorkspace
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
			if e := stoppedLease(); e != nil {
				return e
			}
			entries, e := os.ReadDir(dir)
			if e != nil || len(entries) == 0 {
				return errSharedLifecycle
			}
			return nil
		})
		phase(fmt.Sprintf("cycle_%d_owned_cwd_cleanup", i), func() error {
			if e := identity(); e != nil {
				return e
			}
			l, e := processes.AcquireStoppedDataLease(dataRoot, dir)
			if e != nil {
				return e
			}
			defer l.Close()
			held, e := l.Root().Stat(".")
			if e != nil || !os.SameFile(held, original) {
				return errJammyProfileIdentity
			}
			if _, e = l.Root().Lstat(filepath.Base(workdir)); !errors.Is(e, os.ErrNotExist) {
				return errSharedLifecycle
			}
			f, e := l.Root().Open(".")
			if e != nil {
				return e
			}
			count := 0
			for {
				names, re := f.Readdirnames(min(64, 257-count))
				count += len(names)
				if count > 256 || re != nil && !errors.Is(re, io.EOF) {
					_ = f.Close()
					return errSharedLifecycle
				}
				for _, name := range names {
					if processes.IsReservedSupervisorWorkdir(name) {
						_ = f.Close()
						return errSharedLifecycle
					}
				}
				if errors.Is(re, io.EOF) {
					break
				}
				if len(names) == 0 {
					_ = f.Close()
					return errSharedLifecycle
				}
			}
			if e = errors.Join(f.Close(), l.Validate(), l.Close()); e != nil {
				return e
			}
			r.CyclesCompleted++
			previous = started
			previousCwd = workdir
			return nil
		})
	}
	phase("exact_tree_reverified", func() error {
		m, e := store.Verify(ctx, jammyRef)
		if e != nil {
			return e
		}
		if !verifyJammyManifest(m) {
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
	phase("readonly_payload_unchanged_postflight", func() error {
		c, done := context.WithTimeout(ctx, 12*time.Second)
		defer done()
		diff := baseline.diff(c, payload)
		r.PayloadDifference = &diff
		if !jammyTreeUnchanged(diff) {
			return errJammyTreeSnapshot
		}
		return nil
	})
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

func TestChromiumJammyFailureCodes(t *testing.T) {
	for _, tc := range []struct {
		err  error
		want string
	}{
		{nil, ""},
		{errors.Join(kernels.ErrIntegrity, errors.New("fixture-private-path")), "kernel_integrity_rejected"},
		{kernels.ErrLaunchPathTooLong, "kernel_launch_path_rejected"},
		{errJammyExecutablePath, "expected_executable_path_mismatch"},
		{errJammyProfileIdentity, "profile_identity_unconfirmed"},
		{errJammyPreviousStatus, "previous_owned_status_unconfirmed"},
		{errJammyStartReceipt, "supervisor_start_receipt_unconfirmed"},
		{errors.Join(processes.ErrRecoveryRequired, os.ErrPermission), "supervisor_recovery_required"},
		{processes.ErrBusy, "supervisor_busy"},
		{context.DeadlineExceeded, "deadline_exceeded"},
		{os.ErrPermission, "permission_denied"},
		{errSharedIsolation, "isolation_unproved"},
		{errors.New("fixture-private-path"), "unclassified"},
	} {
		if got := jammyFailureCode(tc.err); got != tc.want {
			t.Fatalf("wanted fixed code %q, got %q", tc.want, got)
		}
	}
}
