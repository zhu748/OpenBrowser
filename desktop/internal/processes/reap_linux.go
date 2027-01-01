//go:build linux

package processes

import (
	"fmt"
	"syscall"
	"time"
)

// Linux retains its existing explicit signal-error semantics; no permission
// error is special-cased by the Linux subreaper.
func groupPermissionNeedsConfirmation(error) bool { return false }

const cleanupConfirmTimeout = 2 * time.Second

// This is called only in the isolated, per-browser watchdog before it starts
// any subprocess. Linux reparents the browser's orphaned descendants here,
// instead of to init. The watchdog can therefore reap and confirm that its
// own children are gone, without scanning the host or trusting stored PIDs.
func prepareOwnedTree() error {
	const prSetChildSubreaper = 36
	_, _, errno := syscall.Syscall6(syscall.SYS_PRCTL, prSetChildSubreaper, 1, 0, 0, 0, 0)
	if errno != 0 {
		return fmt.Errorf("configure owned browser subreaper: %w", errno)
	}
	return nil
}

// The original leader has already been reaped by Cmd.Wait. Any remaining
// children here are owned descendants adopted by this dedicated watchdog.
// Do not send signals by PID to adopted descendants outside our group.
func confirmOwnedTreeGone(_ int) error {
	deadline := time.Now().Add(cleanupConfirmTimeout)
	for {
		var state syscall.WaitStatus
		pid, err := syscall.Wait4(-1, &state, syscall.WNOHANG, nil)
		if err == syscall.EINTR {
			continue
		}
		if err == syscall.ECHILD {
			return nil
		}
		if err != nil {
			return fmt.Errorf("reap browser descendant: %w", err)
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("owned browser descendants not confirmed exited")
		}
		if pid == 0 {
			time.Sleep(15 * time.Millisecond)
		}
	}
}
