//go:build windows

package processes

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

// A confirmed browser is already in its kill-on-close Job Object. Killing
// the owning host must not permit a new profile launch/snapshot to race the
// OS's asynchronous termination of the job.
func TestWindowsHostCrashJobTerminationAndPersistentRecoveryGate(t *testing.T) {
	e := setup(t)
	spec := e.spec(t, "windows-crash", "tree", Chromium)
	host, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	manager := exec.Command(host, "--openbrowser-test-crash-host", e.k, e.d, e.exe, spec.DataDir)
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
	eventually(t, "owned job fixture started", func() bool {
		_, a := os.Stat(filepath.Join(spec.DataDir, "host.ready"))
		_, b := os.Stat(filepath.Join(spec.DataDir, "helper.ready"))
		return a == nil && b == nil
	})
	if _, err := os.Stat(filepath.Join(spec.DataDir, pendingMarker)); err != nil {
		t.Fatalf("Windows spawn was not journalled: %v", err)
	}
	if _, err := AcquireStoppedDataLease(e.d, spec.DataDir); !errors.Is(err, ErrBusy) {
		t.Fatalf("snapshot allowed during live Windows job: %v", err)
	}
	if err := manager.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	_ = manager.Wait()
	waited = true
	// The new manager cannot presume cleanup even though the Job Object
	// should initiate process termination on the original host handle close.
	eventually(t, "crashed host lease released but marker still gates profile", func() bool {
		guard, err := AcquireStoppedDataLease(e.d, spec.DataDir)
		if guard != nil {
			_ = guard.Close()
			t.Fatal("snapshot acquired uncertain profile")
		}
		return errors.Is(err, ErrRecoveryRequired)
	})
	if _, err := e.s.Start(t.Context(), spec); !errors.Is(err, ErrRecoveryRequired) {
		t.Fatalf("restart raced uncertain Windows cleanup: %v", err)
	}
	f, err := os.OpenFile(filepath.Join(spec.DataDir, "helper.lease"), os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	eventually(t, "Job Object terminated its descendants on host crash", func() bool { return lockFile(f) == nil })
	// Normal restart remains explicitly gated until manual verification.
	if _, err := e.s.Start(t.Context(), spec); !errors.Is(err, ErrRecoveryRequired) {
		t.Fatalf("recovery gate was silently removed: %v", err)
	}
}
