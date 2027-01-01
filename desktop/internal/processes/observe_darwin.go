//go:build darwin

package processes

import (
	"errors"
	"fmt"
	"syscall"
)

// Kqueue NOTE_EXIT observes an actual exit without reaping. In particular a
// STOP/CONT notification must never trigger cleanup of a live browser group.
// See https://go.dev/issue/19314 (Darwin waitid WEXITED stop misreport).
func observeExit(pid int) error {
	syscall.ForkLock.RLock()
	kq, err := syscall.Kqueue()
	if err == nil {
		syscall.CloseOnExec(kq)
	}
	syscall.ForkLock.RUnlock()
	if err != nil {
		return err
	}
	defer syscall.Close(kq)
	change := []syscall.Kevent_t{{Ident: uint64(pid), Filter: syscall.EVFILT_PROC, Flags: syscall.EV_ADD | syscall.EV_ONESHOT, Fflags: syscall.NOTE_EXIT}}
	for {
		_, err = syscall.Kevent(kq, change, nil, nil)
		if errors.Is(err, syscall.EINTR) {
			continue
		}
		// No other code reaps this child: ESRCH on registration means it
		// already exited and remains a zombie with its numeric ID reserved.
		if errors.Is(err, syscall.ESRCH) {
			return nil
		}
		if err != nil {
			return err
		}
		break
	}
	var event [1]syscall.Kevent_t
	for {
		n, err := syscall.Kevent(kq, nil, event[:], nil)
		if errors.Is(err, syscall.EINTR) {
			continue
		}
		if err != nil {
			return err
		}
		if n == 0 {
			continue
		}
		ev := event[0]
		if ev.Flags&syscall.EV_ERROR != 0 && ev.Data != 0 {
			return syscall.Errno(ev.Data)
		}
		if ev.Ident != uint64(pid) || ev.Filter != syscall.EVFILT_PROC || ev.Fflags&syscall.NOTE_EXIT == 0 {
			return fmt.Errorf("unexpected kqueue process event")
		}
		return nil
	}
}
