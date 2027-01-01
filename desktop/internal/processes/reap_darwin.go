//go:build darwin

package processes

import (
	"errors"
	"fmt"
	"syscall"
	"time"
)

func prepareOwnedTree() error {
	// macOS has no Linux child-subreaper equivalent here. Children in the
	// isolated group are killed while its leader is still reserved, then
	// reaped by their actual parent or launchd.
	return nil
}
func confirmOwnedTreeGone(group int) error {
	// The leader has been reaped, so a numeric group name is NO LONGER OWNED.
	// Only a zero-signal existence probe is permitted here; never terminate or
	// adopt anything by this number. A reused group can cause a conservative
	// false blocked recovery state, which is preferable to a wrong kill.
	deadline := time.Now().Add(2 * time.Second)
	for {
		err := syscall.Kill(-group, 0)
		if errors.Is(err, syscall.ESRCH) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("cannot confirm browser group disappeared: %w", err)
		}
		if time.Now().After(deadline) {
			return errors.New("browser group disappearance not confirmed")
		}
		time.Sleep(20 * time.Millisecond)
	}
}
