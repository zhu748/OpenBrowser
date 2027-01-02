//go:build linux || darwin

package processes

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"syscall"
	"time"
)

type directChild struct {
	cmd                    *exec.Cmd
	mu                     sync.Mutex
	groupSafe, reaped      bool
	groupPermissionPending bool
	capture                *stderrCapture
}

func startupDiagnosticsSupported() bool { return true }

func spawnDirect(exe string, args []string, captureDiagnostics bool, privateCwd bool, env []string) (*directChild, error) {
	cmd := exec.Command(exe, args...)
	cmd.Env = kernelEnv(env)
	cmd.Dir = filepath.Dir(exe)
	if privateCwd {
		// Only the dedicated Linux Chromium watchdog can opt into this
		// after changing cwd through its owned directory descriptor.
		cmd.Dir = "."
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	var capture *stderrCapture
	if captureDiagnostics {
		capture = &stderrCapture{}
		cmd.Stderr = capture
		// Diagnostics must not hold the process waiter open if an escaped
		// descendant inherited stderr. Closing a diagnostic pipe is not
		// evidence of failed process cleanup; the watchdog verifies the
		// owned process group/tree separately.
		cmd.WaitDelay = 300 * time.Millisecond
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	return &directChild{cmd: cmd, groupSafe: true, capture: capture}, nil
}
func (p *directChild) pid() int { return p.cmd.Process.Pid }
func lockFile(f *os.File) error {
	err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
	if errors.Is(err, syscall.EWOULDBLOCK) {
		return ErrBusy
	}
	return err
}

func (p *directChild) signal(sig syscall.Signal, group bool) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.reaped {
		return nil
	}
	var err error
	if group && p.groupSafe {
		err = syscall.Kill(-p.pid(), sig)
		if sig == syscall.SIGKILL && groupPermissionNeedsConfirmation(err) {
			// A Darwin group with only exited members can return EPERM.
			// Defer this error to the waiter's independent disappearance
			// observation; it is not evidence of successful cleanup.
			p.groupPermissionPending = true
			return nil
		}
	} else {
		err = p.cmd.Process.Signal(sig)
	}
	if errors.Is(err, syscall.ESRCH) || errors.Is(err, os.ErrProcessDone) {
		return nil
	}
	return err
}
func (p *directChild) requestStop() error { return p.signal(syscall.SIGTERM, false) }
func (p *directChild) force() error       { return p.signal(syscall.SIGKILL, true) }

func (p *directChild) wait() (int, DiagnosticReport, error, bool) {
	// Observe exit without freeing the pid. Never signal a numeric process
	// group after its leader has been reaped: its ID may have been reused.
	observeErr := observeExit(p.pid())
	p.mu.Lock()
	var cleanErr error
	if observeErr == nil {
		cleanErr = syscall.Kill(-p.pid(), syscall.SIGKILL)
		if errors.Is(cleanErr, syscall.ESRCH) {
			cleanErr = nil
		} else if groupPermissionNeedsConfirmation(cleanErr) {
			p.groupPermissionPending = true
			cleanErr = nil
		}
		// The observed leader is already dead. No further signals are needed.
		p.reaped = true
	} else {
		// If the OS rejected observation, do not kill a potentially healthy
		// browser or send a signal to a possibly reused group number. A later
		// explicit stop can still signal the owned os.Process handle.
		observeErr = fmt.Errorf("cannot confirm process group cleanup: %w", observeErr)
	}
	p.groupSafe = false
	p.mu.Unlock()
	err := p.cmd.Wait()
	drainIncomplete := errors.Is(err, exec.ErrWaitDelay)
	if drainIncomplete {
		err = nil
	}
	p.mu.Lock()
	p.reaped = true
	permissionPending := p.groupPermissionPending
	p.mu.Unlock()
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		err = nil
	}
	code := -1
	if p.cmd.ProcessState != nil {
		code = p.cmd.ProcessState.ExitCode()
	}
	var report DiagnosticReport
	if p.capture != nil {
		signal := 0
		if p.cmd.ProcessState != nil {
			if st, ok := p.cmd.ProcessState.Sys().(syscall.WaitStatus); ok && st.Signaled() {
				signal = int(st.Signal())
			}
		}
		report = p.capture.finish(signal, drainIncomplete)
	}
	return code, report, errors.Join(observeErr, cleanErr, err), permissionPending
}
