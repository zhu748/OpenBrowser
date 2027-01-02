//go:build linux

package processes

import (
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// Linux retains its existing explicit signal-error semantics; no permission
// error is special-cased by the Linux subreaper.
func groupPermissionNeedsConfirmation(error) bool { return false }

const cleanupConfirmTimeout = 2 * time.Second
const adoptedChildGrace = 200 * time.Millisecond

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
// Some helpers move to their own process group before the browser exits.
// After a short grace period, stop them through verified child pidfds.
func confirmOwnedTreeGone(_ int) error {
	start := time.Now()
	var signalErr error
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
		elapsed := time.Since(start)
		if elapsed >= cleanupConfirmTimeout {
			return errors.Join(errors.New("owned browser descendants not confirmed exited"), signalErr)
		}
		if pid == 0 {
			if elapsed >= adoptedChildGrace {
				signalErr = signalAdoptedChildren()
			}
			time.Sleep(15 * time.Millisecond)
		}
	}
}

func signalAdoptedChildren() error {
	tasks, err := os.ReadDir("/proc/self/task")
	if err != nil {
		return fmt.Errorf("list watchdog threads: %w", err)
	}
	var errList []error
	childrenAvailable := false
	for _, task := range tasks {
		children, err := os.ReadFile("/proc/self/task/" + task.Name() + "/children")
		if errors.Is(err, os.ErrNotExist) {
			continue // The Go runtime may have retired the thread.
		}
		if err != nil {
			errList = append(errList, fmt.Errorf("read watchdog children: %w", err))
			continue
		}
		childrenAvailable = true
		for _, entry := range strings.Fields(string(children)) {
			pid, err := strconv.Atoi(entry)
			if err != nil || pid <= 0 {
				continue
			}
			if err := signalConfirmedChild(pid); err != nil {
				errList = append(errList, err)
			}
		}
	}
	if !childrenAvailable && len(errList) == 0 {
		return signalAdoptedChildrenFromProc()
	}
	return errors.Join(errList...)
}

// A procfs without task children files still exposes parent IDs in stat.
// Read parent IDs only in this fallback. Every signal still requires pidfd
// and waitid ownership proof, even if a stat entry races with PID reuse.
func signalAdoptedChildrenFromProc() error {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return fmt.Errorf("list processes for watchdog parent proof: %w", err)
	}
	self := strconv.Itoa(os.Getpid())
	var errList []error
	for _, entry := range entries {
		pid, err := strconv.Atoi(entry.Name())
		if err != nil || pid <= 0 {
			continue
		}
		stat, err := os.ReadFile("/proc/" + entry.Name() + "/stat")
		if err != nil {
			continue
		}
		// The command name in parentheses may itself contain spaces or
		// parentheses. The first two subsequent fields are state and PPID.
		end := strings.LastIndexByte(string(stat), ')')
		if end < 0 {
			continue
		}
		fields := strings.Fields(string(stat[end+1:]))
		if len(fields) >= 2 && fields[1] == self {
			if err := signalConfirmedChild(pid); err != nil {
				errList = append(errList, err)
			}
		}
	}
	return errors.Join(errList...)
}

func signalConfirmedChild(pid int) error {
	fd, err := unix.PidfdOpen(pid, 0)
	if errors.Is(err, unix.ESRCH) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("open watchdog child pidfd: %w", err)
	}
	defer unix.Close(fd)
	// /proc can race with exit and PID reuse. waitid on the opened
	// pidfd proves the exact process is still a child of this watchdog.
	var info unix.Siginfo
	err = unix.Waitid(unix.P_PIDFD, fd, &info, unix.WEXITED|unix.WNOHANG|unix.WNOWAIT, nil)
	if errors.Is(err, unix.ECHILD) || errors.Is(err, unix.ESRCH) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("confirm watchdog child ownership: %w", err)
	}
	if info.Signo != 0 {
		return nil // It exited and the main wait loop will reap it.
	}
	if err := unix.PidfdSendSignal(fd, unix.SIGKILL, nil, 0); err != nil && !errors.Is(err, unix.ESRCH) {
		return fmt.Errorf("stop adopted browser child: %w", err)
	}
	return nil
}
