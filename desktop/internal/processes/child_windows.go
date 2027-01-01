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
	"unsafe"
)

var (
	kernel32     = syscall.NewLazyDLL("kernel32.dll") // registered system DLL in package syscall
	createJob    = kernel32.NewProc("CreateJobObjectW")
	setJob       = kernel32.NewProc("SetInformationJobObject")
	assignJob    = kernel32.NewProc("AssignProcessToJobObject")
	terminateJob = kernel32.NewProc("TerminateJobObject")
	resumeThread = kernel32.NewProc("ResumeThread")
	lockFileEx   = kernel32.NewProc("LockFileEx")
	systemDir    = kernel32.NewProc("GetSystemDirectoryW")
)

type child struct {
	id        int
	mu        sync.Mutex
	proc, job syscall.Handle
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
	var si syscall.StartupInfo
	si.Cb = uint32(unsafe.Sizeof(si))
	var pi syscall.ProcessInformation
	// Suspended launch is essential: starting normally and attaching a job
	// afterwards lets the browser create untracked children in that window.
	if err := syscall.CreateProcess(app, cmd, nil, nil, false, 0x4, nil, cwd, &si, &pi); err != nil {
		return nil, errors.Join(err, syscall.CloseHandle(job))
	}
	abort := func(cause error) (*child, error) {
		term := syscall.TerminateProcess(pi.Process, 1)
		return nil, errors.Join(cause, term, syscall.CloseHandle(pi.Thread), syscall.CloseHandle(pi.Process), syscall.CloseHandle(job))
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
		return nil, errors.Join(err, syscall.CloseHandle(job), syscall.CloseHandle(pi.Process))
	}
	return &child{id: int(pi.ProcessId), proc: pi.Process, job: job}, nil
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
var closeWindowCallback = syscall.NewCallback(func(hwnd, target uintptr) uintptr {
	var pid uint32
	getWindowPID.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
	if uintptr(pid) == target {
		postWindowMessage.Call(hwnd, 0x10, 0, 0)
	} // best-effort asynchronous WM_CLOSE
	return 1
})

func (p *child) requestStop() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.proc == 0 {
		return nil
	}
	enum, err := loadWindowAPI()
	if err != nil {
		return err
	}
	ok, _, e := enum.Call(closeWindowCallback, uintptr(p.id))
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
func (p *child) wait() (int, error) {
	result, err := syscall.WaitForSingleObject(p.proc, syscall.INFINITE)
	p.mu.Lock()
	defer p.mu.Unlock()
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
	// Closing the last job handle terminates descendants even when the
	// original process crashed. No PID scans or child command lines required.
	err = errors.Join(err, syscall.CloseHandle(p.job), syscall.CloseHandle(p.proc))
	p.job = 0
	p.proc = 0
	return code, err
}
