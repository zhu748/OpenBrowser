//go:build windows

package processes

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

var (
	kernel32       = syscall.NewLazyDLL("kernel32.dll") // registered system DLL in package syscall
	createJob      = kernel32.NewProc("CreateJobObjectW")
	setJob         = kernel32.NewProc("SetInformationJobObject")
	assignJob      = kernel32.NewProc("AssignProcessToJobObject")
	isProcessInJob = kernel32.NewProc("IsProcessInJob")
	queryJob       = kernel32.NewProc("QueryInformationJobObject")
	terminateJob   = kernel32.NewProc("TerminateJobObject")
	resumeThread   = kernel32.NewProc("ResumeThread")
	lockFileEx     = kernel32.NewProc("LockFileEx")
	systemDir      = kernel32.NewProc("GetSystemDirectoryW")
)

type child struct {
	id                 int
	mu                 sync.Mutex
	proc, job          syscall.Handle
	recoveryRoot       *os.Root
	diagnosticsEnabled bool
}

func (p *child) pid() int { return p.id }

func lockFile(f *os.File) error {
	var overlapped syscall.Overlapped
	ok, _, e := lockFileEx.Call(f.Fd(), 3, 0, 1, 0, uintptr(unsafe.Pointer(&overlapped))) // exclusive + immediate
	if ok != 0 {
		return nil
	}
	if errors.Is(e, syscall.Errno(33)) {
		return ErrBusy
	} // ERROR_LOCK_VIOLATION
	return e
}

func startupDiagnosticsSupported() bool { return false }

func spawn(ctx context.Context, req launchRequest, args []string, _ *os.File) (*child, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	exe := req.Spec.Executable
	app, err := syscall.UTF16PtrFromString(exe)
	if err != nil {
		return nil, err
	}
	cwd, err := syscall.UTF16PtrFromString(filepath.Dir(exe))
	if err != nil {
		return nil, err
	}
	argv := []string{syscall.EscapeArg(exe)}
	for _, a := range args {
		argv = append(argv, syscall.EscapeArg(a))
	}
	cmd, err := syscall.UTF16PtrFromString(strings.Join(argv, " "))
	if err != nil {
		return nil, err
	}
	j, _, je := createJob.Call(0, 0)
	if j == 0 {
		return nil, fmt.Errorf("create browser job: %w", je)
	}
	job := syscall.Handle(j)
	// JOBOBJECT_EXTENDED_LIMIT_INFORMATION has a fixed LimitFlags offset
	// (16); structure size differs between Win32 (112) and Win64 (144).
	var info struct {
		Times [2]int64
		Flags uint32
		Tail  [124]byte
	}
	info.Flags = 0x2000 // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	size := uintptr(144)
	if unsafe.Sizeof(uintptr(0)) == 4 {
		size = 112
	}
	ok, _, e := setJob.Call(j, 9, uintptr(unsafe.Pointer(&info)), size)
	if ok == 0 {
		return nil, errors.Join(fmt.Errorf("configure browser job: %w", e), syscall.CloseHandle(job))
	}
	// Record pending ownership before CreateProcess. On host death the
	// kernel requests job termination, but lease release and completion of
	// all asynchronous process termination are not one atomic operation.
	// A fresh manager/snapshot cannot simply assume the job already exited.
	root, err := os.OpenRoot(req.Spec.DataDir)
	if err != nil {
		return nil, errors.Join(err, syscall.CloseHandle(job))
	}
	if err := prepareRecovery(root); err != nil {
		return nil, errors.Join(err, root.Close(), syscall.CloseHandle(job))
	}
	if err := writeKernelPrefs(root, req.Spec.KernelPrefs, req.Spec.KernelPrefsReset); err != nil {
		return nil, errors.Join(err, root.Close(), syscall.CloseHandle(job))
	}
	if err := ctx.Err(); err != nil {
		return nil, errors.Join(err, confirmRecovery(root), root.Close(), syscall.CloseHandle(job))
	}
	var si syscall.StartupInfo
	si.Cb = uint32(unsafe.Sizeof(si))
	var pi syscall.ProcessInformation
	// Suspended launch is essential: starting normally and attaching a job
	// afterwards lets the browser create untracked children in that window.
	envBlock, err := windowsEnvBlock(req.Spec.KernelEnv)
	if err != nil {
		return nil, errors.Join(err, root.Close(), syscall.CloseHandle(job))
	}
	if err := syscall.CreateProcess(app, cmd, nil, nil, false, 0x4, envBlock, cwd, &si, &pi); err != nil {
		return nil, errors.Join(err, confirmRecovery(root), root.Close(), syscall.CloseHandle(job))
	}
	abort := func(cause error) (*child, error) {
		// TerminateProcess is asynchronous. Confirm the suspended child
		// exited before releasing process/job ownership and its profile lease.
		term := syscall.TerminateProcess(pi.Process, 1)
		result, waitErr := syscall.WaitForSingleObject(pi.Process, 2000)
		if waitErr == nil && result != syscall.WAIT_OBJECT_0 {
			waitErr = fmt.Errorf("aborted browser exit not confirmed (wait result %d)", result)
		}
		cleanupErr := errors.Join(term, waitErr, syscall.CloseHandle(pi.Thread), syscall.CloseHandle(pi.Process), terminateOwnedJob(job), syscall.CloseHandle(job))
		if cleanupErr == nil {
			cleanupErr = confirmRecovery(root)
		} else {
			cleanupErr = errors.Join(ErrRecoveryRequired, cleanupErr)
		}
		return nil, errors.Join(cause, cleanupErr, root.Close())
	}
	ok, _, e = assignJob.Call(j, uintptr(pi.Process))
	if ok == 0 {
		return abort(fmt.Errorf("assign suspended browser to job: %w", e))
	}
	ret, _, e := resumeThread.Call(uintptr(pi.Thread))
	if uint32(ret) == 0xffffffff {
		return abort(fmt.Errorf("resume browser thread: %w", e))
	}
	if err := syscall.CloseHandle(pi.Thread); err != nil {
		return abort(err)
	}
	return &child{id: int(pi.ProcessId), proc: pi.Process, job: job, recoveryRoot: root, diagnosticsEnabled: req.CaptureStartupDiagnostics}, nil
}

// Load User32 only from the system directory. One callback is shared for all
// stops; syscall.NewCallback resources cannot be reclaimed if created per run.
var loadWindowAPI = sync.OnceValues(func() (*syscall.LazyProc, error) {
	var path [syscall.MAX_PATH]uint16
	n, _, e := systemDir.Call(uintptr(unsafe.Pointer(&path[0])), uintptr(len(path)))
	if n == 0 || n >= uintptr(len(path)) {
		return nil, fmt.Errorf("locate system directory: %w", e)
	}
	user32 := syscall.NewLazyDLL(filepath.Join(syscall.UTF16ToString(path[:]), "user32.dll"))
	getWindowPID = user32.NewProc("GetWindowThreadProcessId")
	postWindowMessage = user32.NewProc("PostMessageW")
	enum := user32.NewProc("EnumWindows")
	for _, p := range []*syscall.LazyProc{enum, getWindowPID, postWindowMessage} {
		if e := p.Find(); e != nil {
			return nil, e
		}
	}
	return enum, nil
})
var getWindowPID, postWindowMessage *syscall.LazyProc

// Open a process handle rather than trusting the numeric PID. Only an
// actual current member of our still-owned job is eligible for WM_CLOSE;
// keep the process handle alive while inspecting/posting to its window.
func openOwnedWindowProcess(pid uint32, job syscall.Handle) (syscall.Handle, bool) {
	if pid == 0 || job == 0 {
		return 0, false
	}
	const processQueryLimitedInformation = 0x1000
	proc, err := syscall.OpenProcess(processQueryLimitedInformation, false, pid)
	if err != nil {
		return 0, false
	}
	var inJob uint32
	ok, _, _ := isProcessInJob.Call(uintptr(proc), uintptr(job), uintptr(unsafe.Pointer(&inJob)))
	if ok == 0 || inJob == 0 {
		_ = syscall.CloseHandle(proc)
		return 0, false
	}
	return proc, true
}

var closeWindowCallback = syscall.NewCallback(func(hwnd, job uintptr) uintptr {
	var pid uint32
	thread, _, _ := getWindowPID.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
	if thread == 0 {
		return 1
	}
	proc, ok := openOwnedWindowProcess(pid, syscall.Handle(job))
	if !ok {
		return 1
	}
	defer syscall.CloseHandle(proc)
	// A window could have disappeared/reused while opening its owner.
	// Verify that the window still belongs to the same process and thread
	// while the process handle remains pinned. Window-close remains best
	// effort; the bounded owned-job termination is the fallback.
	var currentPID uint32
	currentThread, _, _ := getWindowPID.Call(hwnd, uintptr(unsafe.Pointer(&currentPID)))
	if currentThread == thread && currentPID == pid {
		postWindowMessage.Call(hwnd, 0x10, 0, 0)
	}
	return 1
})

func (p *child) requestStop() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.job == 0 {
		return nil
	}
	enum, err := loadWindowAPI()
	if err != nil {
		return err
	}
	ok, _, e := enum.Call(closeWindowCallback, uintptr(p.job))
	if ok == 0 {
		return fmt.Errorf("enumerate browser windows: %w", e)
	}
	return nil
}
func (p *child) force() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.job == 0 {
		return nil
	}
	ok, _, e := terminateJob.Call(uintptr(p.job), 1)
	if ok == 0 {
		return fmt.Errorf("terminate browser job: %w", e)
	}
	return nil
}

// JobObjectBasicAccountingInformation is a fixed-layout Windows struct.
// Unlike process-ID enumeration, its ActiveProcesses count concerns only
// our job, and does not depend on stale PIDs or unrelated host processes.
type jobAccounting struct {
	Times                    [4]int64
	TotalPageFaultCount      uint32
	TotalProcesses           uint32
	ActiveProcesses          uint32
	TotalTerminatedProcesses uint32
}

func activeJobProcesses(job syscall.Handle) (uint32, error) {
	var info jobAccounting
	ok, _, err := queryJob.Call(uintptr(job), 1, uintptr(unsafe.Pointer(&info)), unsafe.Sizeof(info), 0)
	if ok == 0 {
		return 0, fmt.Errorf("query owned browser job: %w", err)
	}
	return info.ActiveProcesses, nil
}
func terminateOwnedJob(job syscall.Handle) error {
	n, err := activeJobProcesses(job)
	if err != nil {
		return err
	}
	if n == 0 {
		return nil
	}
	ok, _, termErr := terminateJob.Call(uintptr(job), 1)
	if ok == 0 {
		// The last process may have exited between querying and terminating.
		if n, qerr := activeJobProcesses(job); qerr == nil && n == 0 {
			return nil
		}
		return fmt.Errorf("terminate remaining browser job: %w", termErr)
	}
	deadline := time.Now().Add(3 * time.Second)
	for {
		n, err := activeJobProcesses(job)
		if err != nil {
			return err
		}
		if n == 0 {
			return nil
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("owned browser job still has %d active processes; cleanup not confirmed", n)
		}
		time.Sleep(15 * time.Millisecond)
	}
}
func (p *child) wait() (int, DiagnosticReport, error) {
	result, err := syscall.WaitForSingleObject(p.proc, syscall.INFINITE)
	p.mu.Lock()
	code := -1
	if err == nil && result == syscall.WAIT_OBJECT_0 {
		var c uint32
		if e := syscall.GetExitCodeProcess(p.proc, &c); e != nil {
			err = e
		} else {
			code = int(c)
		}
	} else if err == nil {
		err = fmt.Errorf("unexpected browser wait result %d", result)
	}
	// Transfer ownership of the handles to this waiter; stop requests no
	// longer need to target a numeric PID or wait on the cleanup mutex.
	proc, job := p.proc, p.job
	p.proc = 0
	p.job = 0
	p.mu.Unlock()
	// Windows decrements ActiveProcesses when the process exits AND all
	// references to it are released. Close our leader handle first, then
	// terminate remaining owned processes and confirm active count is zero.
	// Kill-on-close remains a last-resort safety net on failures/host crashes.
	err = errors.Join(err, syscall.CloseHandle(proc), terminateOwnedJob(job), syscall.CloseHandle(job))
	if err == nil {
		err = confirmRecovery(p.recoveryRoot)
	}
	err = errors.Join(err, p.recoveryRoot.Close())
	return code, DiagnosticReport{Enabled: p.diagnosticsEnabled, Supported: false}, err
}

// windowsEnvBlock builds the double-NUL terminated Unicode environment block
// CreateProcess expects, or returns nil to inherit the parent environment.
func windowsEnvBlock(extra []string) (*uint16, error) {
	merged := kernelEnv(extra)
	if merged == nil {
		return nil, nil
	}
	return syscall.UTF16PtrFromString(strings.Join(merged, "\x00") + "\x00")
}
