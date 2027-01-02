//go:build linux || darwin

package processes

import (
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestHostCrashWatchdogCleansDescendantsAndUnblocksProfile(t *testing.T) {
	e := setup(t)
	spec := e.spec(t, "orphaned-host", "tree", Chromium)
	peer := e.spec(t, "unrelated", "heartbeat", Firefox)
	if _, err := e.s.Start(t.Context(), peer); err != nil {
		t.Fatal(err)
	}
	hostExe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	manager := exec.Command(hostExe, "--openbrowser-test-crash-host", e.k, e.d, e.exe, spec.DataDir)
	if err := manager.Start(); err != nil {
		t.Fatal(err)
	}
	waited := false
	t.Cleanup(func() {
		if !waited {
			_ = manager.Process.Kill()
			_ = manager.Wait()
		}
	})
	eventually(t, "manager and watchdog child tree started", func() bool {
		_, a := os.Stat(filepath.Join(spec.DataDir, "host.ready"))
		_, b := os.Stat(filepath.Join(spec.DataDir, "helper.ready"))
		return a == nil && b == nil
	})
	path := filepath.Join(spec.DataDir, pendingMarker)
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("missing pending marker: %v", err)
	}
	if _, err := e.s.Start(t.Context(), spec); !errors.Is(err, ErrBusy) {
		t.Fatalf("concurrent launch: %v", err)
	}
	// Only the explicitly created fixture manager is killed; no process list,
	// stale browser PID, or unrelated profile is ever targeted by this test.
	if err := manager.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	_ = manager.Wait()
	waited = true

	f, err := os.OpenFile(filepath.Join(spec.DataDir, "helper.lease"), os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	eventually(t, "watchdog cleans child and releases marker", func() bool {
		if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
			return false
		}
		return lockFile(f) == nil
	})
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	// The watchdog holds the OS lease until it is finished. Account for the
	// brief interval between marker removal and closing the inherited FD.
	eventually(t, "new manager can acquire the crashed profile", func() bool {
		lease, err := lease(spec.DataDir)
		if err != nil {
			return false
		}
		_ = lease.Close()
		return true
	})
	if _, err := e.s.Start(t.Context(), spec); err != nil {
		t.Fatalf("restart after verified cleanup: %v", err)
	}
	if st, ok := e.s.Status(peer.ProfileID); !ok || st.State != Running {
		t.Fatalf("unrelated process affected: %+v", st)
	}
}

func TestWatchdogCrashLeavesPersistentAdmissionGate(t *testing.T) {
	e := setup(t)
	spec := e.spec(t, "watchdog-crash", "recovery-gate", Firefox)
	// If the watchdog is deliberately killed the fixture exits cooperatively.
	// This avoids ever signalling an unowned/potentially reused browser PID.
	t.Cleanup(func() { _ = os.WriteFile(filepath.Join(spec.DataDir, "allow-exit"), nil, 0600) })
	if _, err := e.s.Start(t.Context(), spec); err != nil {
		t.Fatal(err)
	}
	eventually(t, "child is running", func() bool { _, err := os.Stat(filepath.Join(spec.DataDir, "helper.ready")); return err == nil })
	e.s.mu.Lock()
	watchdog := e.s.active[spec.ProfileID].process.cmd.Process
	e.s.mu.Unlock()
	if err := watchdog.Kill(); err != nil {
		t.Fatal(err)
	}
	e.expectRecoveryOnShutdown = true
	eventually(t, "supervisor notes lost caregiver", func() bool { st, _ := e.s.Status(spec.ProfileID); return st.State == Failed && st.CleanupUnconfirmed })
	liveLease, err := os.OpenFile(filepath.Join(spec.DataDir, "helper.lease"), os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	leaseErr := lockFile(liveLease)
	_ = liveLease.Close()
	if !errors.Is(leaseErr, ErrBusy) {
		t.Fatalf("expected live fixture after watchdog loss, got %v", leaseErr)
	}
	if err := e.s.Stop(t.Context(), spec.ProfileID); !errors.Is(err, ErrRecoveryRequired) {
		t.Fatalf("Stop falsely claimed unknown browser was stopped: %v", err)
	}
	if _, err := e.s.Start(t.Context(), spec); !errors.Is(err, ErrRecoveryRequired) {
		t.Fatalf("manager permitted duplicate after uncertain cleanup: %v", err)
	}
	if err := e.s.Shutdown(t.Context()); !errors.Is(err, ErrRecoveryRequired) {
		t.Fatalf("Shutdown falsely claimed cleanup: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(spec.DataDir, pendingMarker)); err != nil {
		t.Fatalf("uncertain cleanup did not persist marker: %v", err)
	}
	another, err := New(e.k, e.d)
	if err != nil {
		t.Fatal(err)
	}
	another.hostBudget = nil // synthetic child
	if _, err := another.Start(t.Context(), spec); !errors.Is(err, ErrRecoveryRequired) {
		t.Fatalf("new manager should fail closed: %v", err)
	}
	if err := os.WriteFile(filepath.Join(spec.DataDir, "allow-exit"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	f, err := os.OpenFile(filepath.Join(spec.DataDir, "helper.lease"), os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	eventually(t, "disposable browser cooperatively exits", func() bool { return lockFile(f) == nil })
	// Even when the process later exits on its own, the marker is not
	// silently cleared based on a PID or speculative process scan.
	if _, err := another.Start(t.Context(), spec); !errors.Is(err, ErrRecoveryRequired) {
		t.Fatalf("marker was unexpectedly cleared: %v", err)
	}
}

func TestCrashMarkerSurvivesRestartAndNoPIDIsUsed(t *testing.T) {
	e := setup(t)
	spec := e.spec(t, "verify-marker", "", Chromium)
	// Treat even malformed legacy content as an unconfirmed cleanup marker;
	// its contents must never be interpreted as a process to kill.
	if err := os.WriteFile(filepath.Join(spec.DataDir, pendingMarker), []byte("1\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := e.s.Start(t.Context(), spec); !errors.Is(err, ErrRecoveryRequired) {
		t.Fatalf("persistent admission gate not applied: %v", err)
	}
	if _, err := os.Stat(filepath.Join(spec.DataDir, "args.json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("browser launched despite uncertain cleanup: %v", err)
	}
}

func TestPrivateWatchdogFlagWithoutDescriptorsDoesNotLaunch(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	// No inherited command, response, or lease descriptors. Not a usable
	// public exec interface, even with the private command-line sentinel.
	cmd := exec.Command(exe, watchdogArg)
	if err := cmd.Run(); err != nil {
		t.Fatal(err)
	}
}

// A sentinel with ordinary file descriptors is not enough: the watchdog
// verifies both the managed roots and the inherited profile lease.
func TestWatchdogRejectsMismatchedLeaseAndOutsideExecutable(t *testing.T) {
	e := setup(t)
	spec := e.spec(t, "bad-handshake", "", Firefox)
	host, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name       string
		spec       LaunchSpec
		validLease bool
	}{
		{"wrong-lease", spec, false},
		{"outside-executable", LaunchSpec{ProfileID: spec.ProfileID, Family: spec.Family, Executable: host, DataDir: spec.DataDir}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var f *os.File
			var err error
			if tc.validLease {
				f, err = lease(spec.DataDir)
			} else {
				f, err = os.CreateTemp(e.d, "unrelated")
			}
			if err != nil {
				t.Fatal(err)
			}
			defer f.Close()
			cr, cw, err := os.Pipe()
			if err != nil {
				t.Fatal(err)
			}
			defer cr.Close()
			defer cw.Close()
			rr, rw, err := os.Pipe()
			if err != nil {
				t.Fatal(err)
			}
			defer rr.Close()
			defer rw.Close()
			cmd := exec.Command(host, watchdogArg)
			cmd.ExtraFiles = []*os.File{cr, rw, f}
			if err := cmd.Start(); err != nil {
				t.Fatal(err)
			}
			waited := false
			defer func() {
				if !waited {
					_ = cmd.Process.Kill()
					_ = cmd.Wait()
				}
			}()
			_ = cr.Close()
			_ = rw.Close()
			if err := json.NewEncoder(cw).Encode(launchRequest{KernelRoot: e.k, DataRoot: e.d, Spec: tc.spec}); err != nil {
				t.Fatal(err)
			}
			_ = cw.Close()
			var result response
			if err := json.NewDecoder(rr).Decode(&result); err != nil {
				t.Fatal(err)
			}
			if result.PID != 0 || result.Error == "" || !result.Final {
				t.Fatalf("unexpected accepted request: %+v", result)
			}
			_ = cmd.Wait()
			waited = true
			for _, name := range []string{"args.json", pendingMarker} {
				if _, err := os.Stat(filepath.Join(spec.DataDir, name)); !errors.Is(err, os.ErrNotExist) {
					t.Fatalf("rejected request modified profile: %s: %v", name, err)
				}
			}
		})
	}
}
