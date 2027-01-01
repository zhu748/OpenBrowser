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
)

type directChild struct {
	cmd               *exec.Cmd
	mu                sync.Mutex
	groupSafe, reaped bool
}

func spawnDirect(exe string, args []string) (*directChild, error) {
	cmd := exec.Command(exe, args...)
	cmd.Dir = filepath.Dir(exe)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	return &directChild{cmd: cmd, groupSafe: true}, nil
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

func (p *directChild) wait() (int, error) {
	// Observe exit without freeing the pid. Never signal a numeric process
	// group after its leader has been reaped: its ID may have been reused.
	observeErr := observeExit(p.pid())
	p.mu.Lock()
	var cleanErr error
	if observeErr == nil {
		cleanErr = syscall.Kill(-p.pid(), syscall.SIGKILL)
		if errors.Is(cleanErr, syscall.ESRCH) {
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
	p.mu.Lock()
	p.reaped = true
	p.mu.Unlock()
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		err = nil
	}
	code := -1
	if p.cmd.ProcessState != nil {
		code = p.cmd.ProcessState.ExitCode()
	}
	return code, errors.Join(observeErr, cleanErr, err)
}
