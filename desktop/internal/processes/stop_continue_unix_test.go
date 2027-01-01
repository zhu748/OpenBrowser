//go:build darwin || linux

package processes

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// A stopped process has not exited. The process must survive a complete
// stop/continue cycle, particularly on macOS (Go issue #19314).
func TestStoppedBrowserIsNotMistakenForExit(t *testing.T) {
	e := setup(t)
	spec := e.spec(t, "pause", "heartbeat", Firefox)
	st, err := e.s.Start(t.Context(), spec)
	if err != nil {
		t.Fatal(err)
	}
	heartbeat := filepath.Join(spec.DataDir, "heartbeat")
	eventually(t, "running heartbeat", func() bool { _, err := os.Stat(heartbeat); return err == nil })
	if err := syscall.Kill(st.PID, syscall.SIGSTOP); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if now, ok := e.s.Status(spec.ProfileID); ok && now.State == Running {
			_ = syscall.Kill(st.PID, syscall.SIGCONT)
		}
	}()
	time.Sleep(120 * time.Millisecond)
	if now, ok := e.s.Status(spec.ProfileID); !ok || now.State != Running {
		t.Fatalf("stopped browser was reaped: %+v", now)
	}
	before, err := os.ReadFile(heartbeat)
	if err != nil {
		t.Fatal(err)
	}
	if err := syscall.Kill(st.PID, syscall.SIGCONT); err != nil {
		t.Fatal(err)
	}
	eventually(t, "heartbeat after resume", func() bool { after, err := os.ReadFile(heartbeat); return err == nil && len(after) > len(before) })
	if err := e.s.Stop(t.Context(), spec.ProfileID); err != nil {
		t.Fatal(err)
	}
}
