//go:build darwin || linux

package processes

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"sync"
	"syscall"
	"time"
)

const watchdogArg = "--openbrowser-private-profile-watchdog"
const watchdogHandshakeTimeout = 12 * time.Second
const crashGrace = 3 * time.Second

type response struct {
	PID         int              `json:"pid,omitempty"`
	ExitCode    int              `json:"exitCode,omitempty"`
	Error       string           `json:"error,omitempty"`
	Final       bool             `json:"final,omitempty"`
	Diagnostics DiagnosticReport `json:"diagnostics,omitzero"`
}

// Implemented only for the ordinary Linux Chromium family. No public or
// renderer-supplied path, filesystem operation or launch flag is accepted.
type watchdogWorkingDirectory interface {
	Enter() error
	Cleanup() error
	Close() error
}

func stringify(e error) string {
	if e == nil {
		return ""
	}
	return e.Error()
}
func fromMessage(s string) error {
	if s == "" {
		return nil
	}
	return errors.New(s)
}

// On POSIX the watchdog, not the UI, is the actual parent of the browser.
// Its inherited read-only control pipe becomes EOF on UI termination; the
// inherited lease remains locked until the watchdog finishes cleanup.
type child struct {
	cmd        *exec.Cmd
	browserPID int
	control    *os.File
	read       *os.File
	decoder    *json.Decoder
	mu         sync.Mutex
	finished   bool
}

func (p *child) pid() int { return p.browserPID }
func (p *child) send(command byte) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.finished {
		return nil
	}
	_ = p.control.SetWriteDeadline(time.Now().Add(500 * time.Millisecond))
	_, err := p.control.Write([]byte{command})
	if errors.Is(err, syscall.EPIPE) || errors.Is(err, os.ErrClosed) {
		return nil
	}
	return err
}
func (p *child) requestStop() error { return p.send('S') }
func (p *child) force() error       { return p.send('K') }
func (p *child) wait() (int, DiagnosticReport, error) {
	var result response
	protocolErr := p.decoder.Decode(&result)
	// On an unexpected response or a final response, tell the watchdog we
	// are no longer interested. Close the write end as an unambiguous EOF.
	p.mu.Lock()
	p.finished = true
	_ = p.control.Close()
	p.mu.Unlock()
	waitErr := p.cmd.Wait()
	_ = p.read.Close()
	if protocolErr != nil {
		return -1, DiagnosticReport{}, errors.Join(fmt.Errorf("watchdog exit not confirmed: %w", protocolErr), waitErr)
	}
	if !result.Final {
		return -1, DiagnosticReport{}, errors.Join(errors.New("invalid final watchdog response"), waitErr)
	}
	return result.ExitCode, result.Diagnostics, errors.Join(fromMessage(result.Error), waitErr)
}
func spawn(ctx context.Context, req launchRequest, _ []string, lease *os.File) (*child, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	exe, err := os.Executable()
	if err != nil {
		return nil, err
	}
	commandRead, commandWrite, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	responseRead, responseWrite, err := os.Pipe()
	if err != nil {
		_ = commandRead.Close()
		_ = commandWrite.Close()
		return nil, err
	}
	cmd := exec.Command(exe, watchdogArg)
	// Separate session: desktop/terminal group termination cannot normally
	// kill the watchdog before it observes the host's pipe closing.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	cmd.ExtraFiles = []*os.File{commandRead, responseWrite, lease}
	if err := cmd.Start(); err != nil {
		for _, f := range []*os.File{commandRead, commandWrite, responseRead, responseWrite} {
			_ = f.Close()
		}
		return nil, err
	}
	_ = commandRead.Close()
	_ = responseWrite.Close()
	abort := func(cause error) (*child, error) {
		// Never forcibly kill the watchdog: it may already own a browser.
		// Closing the pipe requests cleanup; it holds the lease while doing so.
		_ = commandWrite.Close()
		_ = responseRead.Close()
		go func() { _ = cmd.Wait() }()
		return nil, cause
	}
	deadline := time.Now().Add(watchdogHandshakeTimeout)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	if err := commandWrite.SetWriteDeadline(deadline); err != nil {
		return abort(err)
	}
	if err := responseRead.SetReadDeadline(deadline); err != nil {
		return abort(err)
	}
	// Context cancellation must interrupt a pending handshake, not a browser
	// that has already started. Wait for the AfterFunc if it raced the return.
	canceled := make(chan struct{})
	stopCancel := context.AfterFunc(ctx, func() {
		_ = commandWrite.SetWriteDeadline(time.Now())
		_ = responseRead.SetReadDeadline(time.Now())
		close(canceled)
	})
	finishCancellation := func() {
		if !stopCancel() {
			<-canceled
		}
	}
	if err := json.NewEncoder(commandWrite).Encode(req); err != nil {
		finishCancellation()
		return abort(errors.Join(err, ctx.Err()))
	}
	dec := json.NewDecoder(responseRead)
	var ack response
	err = dec.Decode(&ack)
	finishCancellation()
	if err != nil {
		return abort(errors.Join(fmt.Errorf("watchdog start handshake: %w", err), ctx.Err()))
	}
	if ack.Error != "" || ack.PID <= 0 || ack.Final {
		return abort(errors.Join(errors.New("watchdog could not start browser"), fromMessage(ack.Error)))
	}
	if err := ctx.Err(); err != nil {
		return abort(err)
	}
	if err := responseRead.SetReadDeadline(time.Time{}); err != nil {
		return abort(err)
	}
	if err := commandWrite.SetWriteDeadline(time.Time{}); err != nil {
		return abort(err)
	}
	return &child{cmd: cmd, browserPID: ack.PID, control: commandWrite, read: responseRead, decoder: dec}, nil
}

// RunWatchdogIfRequested must be called at the process entry point *before*
// any GUI initialization. It is not a renderer binding or a public launcher.
// The secretless command-line sentinel alone is insufficient: the helper
// also requires both inherited pipe handles and the matching profile lease
// descriptor; never supply these via a generic app command interface.
func RunWatchdogIfRequested() bool {
	if len(os.Args) != 2 || os.Args[1] != watchdogArg {
		return false
	}
	// FD layouts are deliberately fixed, not caller-supplied numbers.
	// Stop descriptor inheritance before launching any child.
	for fd := 3; fd <= 5; fd++ {
		syscall.CloseOnExec(fd)
	}
	control := os.NewFile(3, "watchdog control")
	output := os.NewFile(4, "watchdog result")
	lease := os.NewFile(5, "watchdog profile lease")
	defer control.Close()
	defer output.Close()
	defer lease.Close()
	for _, f := range []*os.File{control, output} {
		fi, err := f.Stat()
		if err != nil || fi.Mode()&os.ModeNamedPipe == 0 {
			return true
		}
	}
	fi, err := lease.Stat()
	if err != nil || !fi.Mode().IsRegular() {
		return true
	}
	if err := runWatchdog(control, output, lease); err != nil {
		// Faults before the start acknowledgement are returned as a start
		// failure; host EOF or a lost reader are also handled safely.
		_ = json.NewEncoder(output).Encode(response{Error: err.Error(), Final: true, ExitCode: -1})
	}
	return true
}

// A deferred Darwin group permission error is resolved by the independent
// post-reap disappearance observation only. Any other cleanup error stays
// untouched; a continuing/unknown group retains the recovery marker.
func ownedGroupConfirmationResult(permissionPending bool, confirmation error) error {
	if permissionPending && confirmation != nil {
		return errors.Join(fmt.Errorf("owned browser group signal permission was not resolved: %w", syscall.EPERM), confirmation)
	}
	return confirmation
}

func runWatchdog(control, output, lease *os.File) error {
	// Parse exactly one bounded launch frame; subsequent bytes are only
	// fixed stop/force commands. A single decoder for both would over-read.
	reader := bufio.NewReaderSize(control, 64*1024)
	line, err := reader.ReadSlice('\n')
	if err != nil {
		return fmt.Errorf("watchdog request: %w", err)
	}
	var req launchRequest
	if err := json.Unmarshal(line, &req); err != nil {
		return err
	}
	s, err := New(req.KernelRoot, req.DataRoot)
	if err != nil {
		return err
	}
	exe, dir, args, err := s.resolve(req.Spec)
	if err != nil {
		return err
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer root.Close()
	f, err := root.Open(leaseName)
	if err != nil {
		return err
	}
	a, e := f.Stat()
	b, be := lease.Stat()
	_ = f.Close()
	if e != nil || be != nil || !os.SameFile(a, b) {
		return errors.New("watchdog lease does not match profile")
	}
	// On supported POSIX systems flock locks are tied to an open file
	// description. The inherited copy keeps the original lock held. A
	// descriptor without the inherited lock cannot race the owning manager.
	if err := lockFile(lease); err != nil {
		return err
	}
	if err := prepareOwnedTree(); err != nil {
		return err
	}
	if err := prepareRecovery(root); err != nil {
		return err
	}
	if err := writeKernelPrefs(root, req.Spec.KernelPrefs, req.Spec.KernelPrefsReset); err != nil {
		return err
	}
	workdir, err := prepareBrowserWorkingDirectory(root, dir, lease, req.Spec.Family)
	if err != nil {
		// Ownership or successful creation may be uncertain; preserve
		// the already durable recovery marker, never adopt or delete it.
		return err
	}
	if workdir != nil {
		defer workdir.Close()
		if err = workdir.Enter(); err != nil {
			return err
		}
	}
	browser, err := spawnDirect(exe, args, req.CaptureStartupDiagnostics, workdir != nil, req.Spec.KernelEnv)
	if err != nil {
		if workdir != nil {
			// Go has waited for a failed exec; require the independent
			// subreaper confirmation anyway before any scratch cleanup.
			confirm := confirmOwnedTreeGone(0)
			if confirm != nil {
				return errors.Join(err, confirm)
			}
			if clean := workdir.Cleanup(); clean != nil {
				return errors.Join(err, clean)
			}
		}
		return errors.Join(err, confirmRecovery(root))
	}

	// The waiter alone reaps the leader and cleans descendants, retaining
	// known ownership of its group number. Never persist any PID for recovery.
	finished := make(chan response, 1)
	go func() {
		code, diagnostics, err, permissionPending := browser.wait()
		confirmation := confirmOwnedTreeGone(browser.pid())
		err = errors.Join(err, ownedGroupConfirmationResult(permissionPending, confirmation))
		finished <- response{Final: true, ExitCode: code, Error: stringify(err), Diagnostics: diagnostics}
	}()

	// Lost host means EOF; malformed commands fail safe. The goroutine is
	// bounded by process exit and each command is strictly a single byte.
	commands := make(chan byte, 1)
	go func() {
		defer close(commands)
		for {
			b, err := reader.ReadByte()
			if err != nil {
				return
			}
			if b != 'S' && b != 'K' {
				return
			}
			commands <- b
		}
	}()
	var timer *time.Timer
	var deadline <-chan time.Time
	stopping := false
	var cleanupErr error
	stop := func() {
		if stopping {
			return
		}
		stopping = true
		cleanupErr = errors.Join(cleanupErr, browser.requestStop())
		timer = time.NewTimer(crashGrace)
		deadline = timer.C
	}
	if err := json.NewEncoder(output).Encode(response{PID: browser.pid()}); err != nil {
		// A closed pipe at this point probably means the host died during
		// startup. It does not mean we can leave the new browser unsupervised.
		stop()
	}
	for {
		select {
		case result := <-finished:
			if timer != nil {
				timer.Stop()
			}
			// Any uncertainty about descendant cleanup leaves a durable
			// blocked marker. A normal nonzero browser exit code is not a
			// cleanup failure in itself.
			if result.Error == "" {
				if workdir != nil {
					if cleanupErr == nil {
						cleanupErr = workdir.Cleanup()
					}
					if cleanupErr == nil {
						cleanupErr = confirmRecovery(root)
					}
				} else {
					// Preserve existing Darwin and Firefox behavior.
					cleanupErr = errors.Join(cleanupErr, confirmRecovery(root))
				}
			}
			result.Error = stringify(errors.Join(fromMessage(result.Error), cleanupErr))
			_ = json.NewEncoder(output).Encode(result)
			return nil
		case command, ok := <-commands:
			if !ok {
				commands = nil
				stop()
				continue
			}
			if command == 'S' {
				stop()
			} else {
				stop()
				cleanupErr = errors.Join(cleanupErr, browser.force())
			}
		case <-deadline:
			deadline = nil
			cleanupErr = errors.Join(cleanupErr, browser.force())
		}
	}
}
