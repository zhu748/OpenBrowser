//go:build windows

package processes

import (
	"errors"
	"os"
	"syscall"
	"testing"
)

func TestWindowsRealHostElevationDetection(t *testing.T) {
	// Do not inject the fixture checker here; query the native process's
	// actual host token and verify the real admission decision.
	elevated, err := windowsHostElevated()
	if err != nil {
		t.Fatal(err)
	}
	decision := CheckBrowserLaunchHost(Firefox)
	t.Logf("native test host TokenElevation=%t", elevated)
	if elevated {
		if !errors.Is(decision, ErrElevatedBrowserHost) {
			t.Fatalf("elevated Firefox launcher not refused: %v", decision)
		}
	} else if decision != nil {
		t.Fatalf("non-elevated host refused: %v", decision)
	}
}
func TestWindowsWindowCloseMembershipOnlyOwnedJob(t *testing.T) {
	e := setup(t)
	spec := e.spec(t, "job-member", "", Chromium)
	state, err := e.s.Start(t.Context(), spec)
	if err != nil {
		t.Fatal(err)
	}
	e.s.mu.Lock()
	proc := e.s.active[spec.ProfileID].process
	e.s.mu.Unlock()
	proc.mu.Lock()
	job := proc.job
	proc.mu.Unlock()
	owned, ok := openOwnedWindowProcess(uint32(state.PID), job)
	if !ok {
		t.Fatal("owned process could not be verified in its job")
	}
	if err := syscall.CloseHandle(owned); err != nil {
		t.Fatal(err)
	}
	if unrelated, ok := openOwnedWindowProcess(uint32(os.Getpid()), job); ok {
		_ = syscall.CloseHandle(unrelated)
		t.Fatal("unrelated host would receive WM_CLOSE")
	}
	if err := e.s.Stop(t.Context(), spec.ProfileID); err != nil {
		t.Fatal(err)
	}
}
