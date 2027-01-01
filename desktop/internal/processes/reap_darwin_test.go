//go:build darwin

package processes

import (
	"errors"
	"os/exec"
	"syscall"
	"testing"
	"time"
)

func TestDarwinDisappearanceRequiresActualESRCH(t *testing.T) {
	for _, tc := range []struct {
		name    string
		states  []error
		success bool
	}{
		{"zombie-then-absent", []error{syscall.EPERM, syscall.ESRCH}, true},
		{"live-zombie-then-absent", []error{nil, syscall.EPERM, syscall.ESRCH}, true},
		{"permission-persisted", []error{syscall.EPERM}, false},
		{"live-persisted", []error{nil}, false},
		{"other-error", []error{syscall.EIO}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			err := waitDarwinGroupDisappearance(1234, 65*time.Millisecond, func(group int) error {
				if group != 1234 {
					t.Fatal("unexpected numeric group observation")
				}
				i := min(calls, len(tc.states)-1)
				calls++
				return tc.states[i]
			})
			if (err == nil) != tc.success {
				t.Fatalf("incorrect disappearance outcome: %v", err)
			}
			if tc.name == "permission-persisted" && !errors.Is(err, syscall.EPERM) {
				t.Fatalf("permission uncertainty lost: %v", err)
			}
			if tc.success && calls < len(tc.states) {
				t.Fatal("absence was inferred before actual ESRCH")
			}
			if tc.name == "other-error" && calls != 1 {
				t.Fatal("unexpected non-transient failure retried")
			}
		})
	}
	// A late observation may not extend the bounded confirmation window.
	if err := waitDarwinGroupDisappearance(1234, 5*time.Millisecond, func(int) error {
		time.Sleep(15 * time.Millisecond)
		return syscall.ESRCH
	}); err == nil {
		t.Fatal("late absence observation accepted")
	}
	if groupPermissionNeedsConfirmation(errors.Join(syscall.EPERM, syscall.EIO)) {
		t.Fatal("compound unexpected signal error was treated as deferrable")
	}
	if err := waitDarwinGroupDisappearance(1, time.Second, func(int) error { t.Fatal("unsafe group number observed"); return nil }); err == nil {
		t.Fatal("unsafe probe accepted")
	}
}

// An actual short-lived owned process is spawned into its own group, observed
// without reaping, then reaped normally. Whether this OS reports EPERM for a
// zombie-only group or an older compatible return value, the final check must
// observe disappearance, not simply classify permission as success.
func TestDarwinOwnedExitedLeaderGroupConfirmation(t *testing.T) {
	cmd := exec.Command("/usr/bin/true")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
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
	pid := cmd.Process.Pid
	if err := observeExit(pid); err != nil {
		t.Fatal(err)
	}
	probe := syscall.Kill(-pid, 0)
	if probe != nil && !errors.Is(probe, syscall.EPERM) && !errors.Is(probe, syscall.ESRCH) {
		t.Fatal("unexpected zero signal observation", probe)
	}
	t.Logf("owned exited unreaped group zero-signal result: %v", probe)
	if err := cmd.Wait(); err != nil {
		t.Fatal(err)
	}
	waited = true
	if err := confirmOwnedTreeGone(pid); err != nil {
		t.Fatal("reaped owned group not confirmed absent", err)
	}
}
