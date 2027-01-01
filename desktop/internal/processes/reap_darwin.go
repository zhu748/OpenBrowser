//go:build darwin

package processes

import (
	"errors"
	"fmt"
	"math"
	"syscall"
	"time"
)

func prepareOwnedTree() error {
	// macOS has no Linux child-subreaper equivalent here. Children in the
	// isolated group are killed while its leader is still reserved, then
	// reaped by their actual parent or launchd.
	return nil
}

// XNU's POSIX group-signal path can return EPERM when the group exists
// but has no signalable members, including a zombie-only group. It also
// returns EPERM for real permission failures. Never interpret EPERM itself
// as evidence that the group is gone.
// Source: https://github.com/apple-oss-distributions/xnu/blob/main/bsd/kern/kern_sig.c (killpg1).
func groupPermissionNeedsConfirmation(err error) bool {
	return err == syscall.EPERM
}

func confirmOwnedTreeGone(group int) error {
	// The leader has been reaped, so a numeric group name is NO LONGER OWNED.
	// Only a zero-signal existence probe is permitted here; never terminate or
	// adopt anything by this number. Keep polling a transient zombie-only
	// EPERM, but accept only the original strict disappearance proof (ESRCH).
	return waitDarwinGroupDisappearance(group, 2*time.Second, func(id int) error {
		return syscall.Kill(-id, 0)
	})
}

func waitDarwinGroupDisappearance(group int, timeout time.Duration, probe func(int) error) error {
	if group <= 1 || group > math.MaxInt32 || timeout <= 0 || probe == nil {
		return errors.New("invalid browser group disappearance observation")
	}
	deadline := time.Now().Add(timeout)
	var last error
	timedOut := func() error {
		if last != nil {
			return fmt.Errorf("browser group disappearance not confirmed: %w", last)
		}
		return errors.New("browser group disappearance not confirmed")
	}
	for {
		if time.Until(deadline) <= 0 {
			return timedOut()
		}
		err := probe(group)
		// A result that arrives after the deadline does not extend the
		// confirmation budget, even if it would otherwise indicate absence.
		if time.Until(deadline) <= 0 {
			if err != nil && !errors.Is(err, syscall.ESRCH) {
				last = err
			}
			return timedOut()
		}
		if errors.Is(err, syscall.ESRCH) {
			return nil
		}
		if err != nil && !errors.Is(err, syscall.EPERM) {
			return fmt.Errorf("cannot confirm browser group disappeared: %w", err)
		}
		last = err
		time.Sleep(min(20*time.Millisecond, time.Until(deadline)))
	}
}
