// Package processes owns local browser processes launched by the Go desktop
// host. This is a backend-only interface: adapters resolve trusted executable
// and profile paths, not the renderer. No shell or arbitrary flags are exposed.
package processes

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernelcfg"
)

type Family string

const (
	Chromium Family = "chromium"
	Firefox  Family = "firefox"
)

var (
	ErrClosed              = errors.New("process supervisor is shutting down")
	ErrBusy                = errors.New("profile or data directory already in use")
	ErrUnknown             = errors.New("profile has no known process")
	ErrRecoveryRequired    = errors.New("previous browser cleanup was not confirmed; profile recovery required")
	ErrElevatedBrowserHost = errors.New("Windows Firefox/Camoucat requires a non-elevated OpenBrowser host; reopen normally, not as administrator")
	// ErrHostResources reports that the host cannot afford another browser
	// process tree right now. Launching anyway would make the kernel crash on
	// its first thread creation, so admission refuses instead. The check is
	// implemented per platform (see host_budget_*.go); hosts without a
	// readable budget never return it.
	ErrHostResources = errors.New("insufficient host resources to launch another browser")
)

type LaunchSpec struct {
	ProfileID  string
	Family     Family
	Executable string
	DataDir    string
	// OpenBlankPage allows only the fixed local about:blank launch request.
	// The default leaves browser-native startup settings untouched.
	OpenBlankPage bool
	// KernelArgs, KernelEnv and KernelPrefs carry the kernel-public launch
	// plan produced by the kernelcfg layer from the profile's stored identity.
	// They are composed by the trusted backend only; the renderer never
	// supplies them, and resolve refuses supervisor-owned switches.
	KernelArgs  []string         `json:"kernelArgs,omitempty"`
	KernelEnv   []string         `json:"kernelEnv,omitempty"`
	KernelPrefs []kernelcfg.Pref `json:"kernelPrefs,omitempty"`
	// KernelPrefsReset removes a stale managed user.js when a profile has no
	// identity so earlier preferences cannot outlive a cleared configuration.
	KernelPrefsReset bool `json:"kernelPrefsReset,omitempty"`
	// Automation enables the kernel's local automation endpoint (Chromium
	// DevTools, Firefox-family WebDriver BiDi). It is set by the trusted
	// backend for tab and cookie management.
	Automation bool `json:"automation,omitempty"`
	// DebugPort is the loopback port the supervisor reserved for a
	// Firefox-family automation endpoint before resolving the launch. The
	// watchdog resolves the same spec, so the kernel receives one port.
	DebugPort int `json:"debugPort,omitempty"`
	// Extensions lists content directories of committed packages inside
	// ExtensionRoot that a Chromium-family kernel loads through its public
	// DevTools commands once its endpoint is up. The trusted backend
	// verifies the packages; the renderer never supplies a path.
	Extensions    []string `json:"extensions,omitempty"`
	ExtensionRoot string   `json:"extensionRoot,omitempty"`
}

type launchRequest struct {
	KernelRoot                string
	DataRoot                  string
	Spec                      LaunchSpec
	CaptureStartupDiagnostics bool
}

type State string

const (
	Running  State = "running"
	Stopping State = "stopping"
	Exited   State = "exited"
	Failed   State = "failed"
)

type Status struct {
	ProfileID string    `json:"profileId"`
	Family    Family    `json:"family"`
	State     State     `json:"state"`
	PID       int       `json:"pid"`
	StartedAt time.Time `json:"startedAt"`
	EndedAt   time.Time `json:"endedAt,omitzero"`
	// ExitCode is meaningful only in a terminal state; -1 denotes a signal or an unknown exit code.
	ExitCode int    `json:"exitCode"`
	Detail   string `json:"detail,omitempty"`
	// CleanupUnconfirmed means ownership could not be safely resolved; a failed
	// exit code alone does not set this flag. Do not present it as stopped.
	CleanupUnconfirmed bool `json:"cleanupUnconfirmed,omitempty"`
	// DebugPort is the loopback automation port: Chromium publishes it in its
	// profile directory, a Firefox-family kernel answers on the port the
	// supervisor reserved. Zero until the endpoint was observed or when
	// automation is off.
	DebugPort int `json:"debugPort,omitempty"`
	// ExtensionsLoaded counts assigned packages the kernel listed as
	// enabled after reconciliation; ExtensionFailures names (by store id
	// prefix) the packages it refused, never an absolute path.
	ExtensionsLoaded  int      `json:"extensionsLoaded,omitempty"`
	ExtensionFailures []string `json:"extensionFailures,omitempty"`
	// StartupDiagnostics is opt-in backend/test evidence only; it is never
	// serialized in renderer status or exposed as arbitrary browser output.
	StartupDiagnostics DiagnosticReport `json:"-"`
}

type Event struct {
	Sequence uint64 `json:"sequence"`
	Status   Status `json:"status"`
}

type run struct {
	status Status
	// reserve is the host thread budget held while this run is active.
	reserve   int
	process   *child
	lock      *os.File
	done      chan struct{}
	stopTimer *time.Timer
	stopErr   error
	dir       string
	// bidi is the WebDriver session handle of a Firefox-family run with
	// automation; created lazily and closed when the run ends.
	bidi *biDiHandle
}

type unresolvedRun struct {
	status Status
	dir    string
}

const recentLimit = 128

type Supervisor struct {
	admission                 context.Context
	stopAdmission             context.CancelFunc
	mu                        sync.Mutex
	kernelRoot, dataRoot      string
	grace                     time.Duration
	captureStartupDiagnostics bool
	// hostBudget refuses launches the host thread table cannot hold; the
	// synthetic fixtures clear it because their children are tiny.
	hostBudget       func(Family, int) error
	checkBrowserHost func(Family) error
	closed           bool
	active           map[string]*run
	unresolved       map[string]unresolvedRun
	recent           []Status
	subs             map[chan Event]struct{}
	sequence         uint64
}

func New(kernelRoot, dataRoot string) (*Supervisor, error) {
	k, err := canon(kernelRoot, true)
	if err != nil {
		return nil, fmt.Errorf("kernel root: %w", err)
	}
	d, err := canon(dataRoot, true)
	if err != nil {
		return nil, fmt.Errorf("data root: %w", err)
	}
	if within(k, d) || within(d, k) || samePath(k, d) {
		return nil, errors.New("kernel and user data roots must be disjoint")
	}
	admission, stopAdmission := context.WithCancel(context.Background())
	return &Supervisor{admission: admission, stopAdmission: stopAdmission, kernelRoot: k, dataRoot: d, grace: 3 * time.Second, checkBrowserHost: CheckBrowserLaunchHost, hostBudget: checkHostThreadBudget, active: map[string]*run{}, unresolved: map[string]unresolvedRun{}, subs: map[chan Event]struct{}{}}, nil
}

// NewWithStartupDiagnostics enables bounded, nonpersisted startup stderr
// classification for trusted diagnostics or disposable integration tests.
// The normal application constructor never captures browser stderr.
func NewWithStartupDiagnostics(kernelRoot, dataRoot string) (*Supervisor, error) {
	s, err := New(kernelRoot, dataRoot)
	if err != nil {
		return nil, err
	}
	s.captureStartupDiagnostics = true
	return s, nil
}

func canon(path string, dir bool) (string, error) {
	if !filepath.IsAbs(path) {
		return "", errors.New("absolute path required")
	}
	p, err := filepath.EvalSymlinks(path)
	if err != nil {
		return "", err
	}
	fi, err := os.Stat(p)
	if err != nil {
		return "", err
	}
	if dir && !fi.IsDir() {
		return "", errors.New("not a directory")
	}
	if !dir && (!fi.Mode().IsRegular() || (runtime.GOOS != "windows" && fi.Mode().Perm()&0111 == 0) || (runtime.GOOS == "windows" && !strings.EqualFold(filepath.Ext(p), ".exe"))) {
		return "", errors.New("not a browser executable")
	}
	return filepath.Clean(p), nil
}

func samePath(a, b string) bool {
	if runtime.GOOS == "windows" {
		return strings.EqualFold(a, b)
	}
	return a == b
}

func within(root, p string) bool {
	rel, err := filepath.Rel(root, p)
	return err == nil && rel != "." && rel != ".." && !filepath.IsAbs(rel) && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func (s *Supervisor) resolve(spec LaunchSpec) (string, string, []string, error) {
	if strings.TrimSpace(spec.ProfileID) == "" || len(spec.ProfileID) > 256 || strings.ContainsAny(spec.ProfileID, "\x00\r\n") {
		return "", "", nil, errors.New("invalid profile ID")
	}
	exe, e := canon(spec.Executable, false)
	if e != nil {
		return "", "", nil, fmt.Errorf("executable: %w", e)
	}
	dir, e := canon(spec.DataDir, true)
	if e != nil {
		return "", "", nil, fmt.Errorf("data directory: %w", e)
	}
	if !within(s.kernelRoot, exe) || !within(s.dataRoot, dir) {
		return "", "", nil, errors.New("launch paths outside managed roots")
	}
	var args []string
	switch spec.Family {
	case Chromium:
		args = []string{"--user-data-dir=" + dir}
	case Firefox:
		args = []string{"--no-remote", "--profile", dir}
		if runtime.GOOS == "windows" {
			// Mozilla's Windows launcher otherwise returns after its child
			// starts. Keep the owned launcher waiting for the actual browser.
			// The host elevation check below is mandatory: this option can
			// prohibit an elevated Mozilla launcher from shell de-elevation.
			args = append(args, "-wait-for-browser")
		}
	default:
		return "", "", nil, errors.New("unsupported browser family")
	}
	if spec.Automation {
		switch spec.Family {
		case Chromium:
			// Port 0 lets the kernel pick a free loopback port; it writes the
			// chosen port to DevToolsActivePort, which the supervisor reads.
			args = append(args, "--remote-debugging-port=0")
		case Firefox:
			// Firefox publishes no port file: the supervisor reserves a
			// loopback port and the kernel binds it with WebDriver BiDi.
			if spec.DebugPort < 1 || spec.DebugPort > 65535 {
				return "", "", nil, fmt.Errorf("%w: missing automation port", ErrInvalidLaunch)
			}
			args = append(args, "--remote-debugging-port="+strconv.Itoa(spec.DebugPort))
		}
	}
	if spec.OpenBlankPage {
		args = append(args, "about:blank")
	}
	args, e = kernelcfg.MergeArgs(args, spec.KernelArgs)
	if e != nil {
		return "", "", nil, e
	}
	if e = validateKernelEnv(spec.KernelEnv); e != nil {
		return "", "", nil, e
	}
	for _, p := range spec.KernelPrefs {
		if p.Name == "" || strings.ContainsAny(p.Name, "\r\n") || !validPrefLiteral(p.Value) {
			return "", "", nil, fmt.Errorf("%w: invalid managed preference", ErrInvalidLaunch)
		}
	}
	if len(spec.Extensions) > 0 && (spec.Family != Chromium || !spec.Automation) {
		return "", "", nil, fmt.Errorf("%w: extensions need the Chromium automation endpoint", ErrInvalidLaunch)
	}
	if err := validateExtensionDirs(spec.ExtensionRoot, spec.Extensions); err != nil {
		return "", "", nil, fmt.Errorf("%w: %v", ErrInvalidLaunch, err)
	}
	return exe, dir, args, nil
}

// Start admits an already installed browser from trusted private storage. The
// admission context does not own the lifetime of a successfully started browser.
func (s *Supervisor) Start(ctx context.Context, spec LaunchSpec) (Status, error) {
	if s.admission.Err() != nil {
		return Status{}, ErrClosed
	}
	if err := ctx.Err(); err != nil {
		return Status{}, err
	}
	if spec.Automation && spec.Family == Firefox && spec.DebugPort == 0 {
		port, err := reserveLoopbackPort()
		if err != nil {
			return Status{}, err
		}
		spec.DebugPort = port
	}
	exe, dir, args, err := s.resolve(spec)
	if err != nil {
		return Status{}, err
	}
	// Real launch paths must use the platform admission check established by
	// New. Only package-native synthetic tests inject a private checker.
	if err := s.checkBrowserHost(spec.Family); err != nil {
		return Status{}, err
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.admission.Err() != nil {
		return Status{}, ErrClosed
	}
	if _, ok := s.active[spec.ProfileID]; ok {
		return Status{}, ErrBusy
	}
	for _, r := range s.active {
		if samePath(r.dir, dir) || within(dir, r.dir) || within(r.dir, dir) {
			return Status{}, ErrBusy
		}
	}
	// Admitted browsers reserve thread budget until they exit, because a
	// kernel creates most of its threads shortly after admission.
	reserved := 0
	for _, r := range s.active {
		reserved += r.reserve
	}
	if s.hostBudget != nil {
		if err := s.hostBudget(spec.Family, reserved); err != nil {
			return Status{}, err
		}
	}
	for id, r := range s.unresolved {
		if id == spec.ProfileID || samePath(r.dir, dir) || within(dir, r.dir) || within(r.dir, dir) {
			return Status{}, ErrRecoveryRequired
		}
	}
	lock, err := lease(dir)
	if err != nil {
		return Status{}, err
	}
	if err := checkRecovery(dir); err != nil {
		return Status{}, errors.Join(err, lock.Close())
	}
	// A port file left by an earlier run must never be mistaken for the
	// endpoint of this launch; the kernel writes a new one when it listens.
	if err := os.Remove(filepath.Join(dir, DevToolsActivePortFile)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return Status{}, errors.Join(err, lock.Close())
	}
	if err := ctx.Err(); err != nil {
		_ = lock.Close()
		return Status{}, err
	}
	// Shutdown cancels an in-progress watchdog handshake before waiting
	// for the admission mutex; a GUI quit need not wait for the handshake
	// timeout. A successful browser start survives the admission context.
	spawnCtx, cancelSpawn := context.WithCancel(ctx)
	stopCancel := context.AfterFunc(s.admission, cancelSpawn)
	defer func() { stopCancel(); cancelSpawn() }()
	proc, err := spawn(spawnCtx, launchRequest{KernelRoot: s.kernelRoot, DataRoot: s.dataRoot, CaptureStartupDiagnostics: s.captureStartupDiagnostics, Spec: LaunchSpec{ProfileID: spec.ProfileID, Family: spec.Family, Executable: exe, DataDir: dir, OpenBlankPage: spec.OpenBlankPage,
		KernelArgs: spec.KernelArgs, KernelEnv: spec.KernelEnv, KernelPrefs: spec.KernelPrefs, KernelPrefsReset: spec.KernelPrefsReset,
		Automation: spec.Automation, DebugPort: spec.DebugPort, Extensions: spec.Extensions, ExtensionRoot: spec.ExtensionRoot}}, args, lock)
	if err != nil {
		return Status{}, errors.Join(fmt.Errorf("launch browser: %w", err), lock.Close())
	}
	r := &run{status: Status{ProfileID: spec.ProfileID, Family: spec.Family, State: Running, PID: proc.pid(), StartedAt: time.Now().UTC(), StartupDiagnostics: DiagnosticReport{Enabled: s.captureStartupDiagnostics, Supported: startupDiagnosticsSupported()}}, process: proc, lock: lock, done: make(chan struct{}), dir: dir, reserve: threadReserve(spec.Family)}
	for i, st := range s.recent {
		if st.ProfileID == spec.ProfileID {
			s.recent = append(s.recent[:i], s.recent[i+1:]...)
			break
		}
	}
	s.active[spec.ProfileID] = r
	s.emit(r.status)
	if spec.Automation {
		switch spec.Family {
		case Chromium:
			go s.watchDebugPort(r, spec.ExtensionRoot, spec.Extensions)
		case Firefox:
			go s.watchBiDiPort(r, spec.DebugPort)
		}
	}
	go s.reap(r)
	return r.status, nil
}

func (s *Supervisor) reap(r *run) {
	code, diagnostics, waitErr := r.process.wait()
	s.mu.Lock()
	defer s.mu.Unlock()
	if r.stopTimer != nil {
		r.stopTimer.Stop()
	}
	leaseErr := r.lock.Close()
	r.status.CleanupUnconfirmed = waitErr != nil || leaseErr != nil
	r.stopErr = errors.Join(r.stopErr, waitErr, leaseErr)
	if r.status.CleanupUnconfirmed {
		r.stopErr = errors.Join(ErrRecoveryRequired, r.stopErr)
	}
	if r.bidi != nil {
		r.bidi.close()
	}
	r.status.ExitCode = code
	if r.status.StartupDiagnostics.Enabled {
		if diagnostics.Enabled {
			r.status.StartupDiagnostics = diagnostics
		} else {
			r.status.StartupDiagnostics.DrainIncomplete = true
		}
	}
	r.status.EndedAt = time.Now().UTC()
	expected := r.status.State == Stopping
	r.status.State = Exited
	if r.stopErr != nil {
		r.status.State = Failed
		r.status.Detail = r.stopErr.Error()
	} else if code != 0 && !expected {
		r.status.State = Failed
		r.status.Detail = fmt.Sprintf("browser exited with code %d", code)
	}
	delete(s.active, r.status.ProfileID)
	if r.status.CleanupUnconfirmed {
		// Unresolved ownership is not ordinary bounded status history. Do
		// not evict the admission gate or report an idempotent successful Stop.
		s.unresolved[r.status.ProfileID] = unresolvedRun{status: r.status, dir: r.dir}
	} else {
		if len(s.recent) == recentLimit {
			s.recent = append(s.recent[:0], s.recent[1:]...)
		}
		s.recent = append(s.recent, r.status)
	}
	s.emit(r.status)
	close(r.done)
	s.finishSubscriptions()
}

func (s *Supervisor) beginStop(r *run) {
	if r.status.State == Stopping {
		return
	}
	r.status.State = Stopping
	s.emit(r.status)
	r.stopErr = errors.Join(r.stopErr, r.process.requestStop())
	r.stopTimer = time.AfterFunc(s.grace, func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.active[r.status.ProfileID] == r {
			r.stopErr = errors.Join(r.stopErr, r.process.force())
		}
	})
}

func (s *Supervisor) waitStop(ctx context.Context, r *run) error {
	select {
	case <-r.done:
		return r.stopErr
	case <-ctx.Done():
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.active[r.status.ProfileID] != r {
			return r.stopErr
		}
		r.stopErr = errors.Join(r.stopErr, r.process.force())
		return errors.Join(ctx.Err(), r.stopErr)
	}
}

// Stop first requests a graceful exit. After the grace period or an earlier
// deadline, it forces termination of the owned process group/job. A context
// error means that cleanup was requested but has not yet been confirmed.
func (s *Supervisor) Stop(ctx context.Context, id string) error {
	s.mu.Lock()
	r := s.active[id]
	if r == nil {
		defer s.mu.Unlock()
		if pending, ok := s.unresolved[id]; ok {
			return errors.Join(ErrRecoveryRequired, errors.New(pending.status.Detail))
		}
		for _, st := range s.recent {
			if st.ProfileID == id {
				return nil
			}
		}
		return ErrUnknown
	}
	s.beginStop(r)
	s.mu.Unlock()
	return s.waitStop(ctx, r)
}

// Shutdown closes admission before requesting shutdown of all active browsers
// concurrently. A second call can wait for cleanup after an earlier timeout.
func (s *Supervisor) Shutdown(ctx context.Context) error {
	// Interrupt starting watchdogs even while their admission holds mu.
	s.stopAdmission()
	s.mu.Lock()
	s.closed = true
	var errs []error
	for id := range s.unresolved {
		errs = append(errs, fmt.Errorf("%s: %w", id, ErrRecoveryRequired))
	}
	runs := make([]*run, 0, len(s.active))
	for _, r := range s.active {
		runs = append(runs, r)
		s.beginStop(r)
	}
	s.finishSubscriptions()
	s.mu.Unlock()
	for _, r := range runs {
		if err := s.waitStop(ctx, r); err != nil {
			errs = append(errs, fmt.Errorf("%s: %w", r.status.ProfileID, err))
		}
	}
	return errors.Join(errs...)
}

func (s *Supervisor) Status(id string) (Status, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if r := s.active[id]; r != nil {
		return r.status, true
	}
	if r, ok := s.unresolved[id]; ok {
		return r.status, true
	}
	for _, st := range s.recent {
		if st.ProfileID == id {
			return st, true
		}
	}
	return Status{}, false
}

// List returns active processes, unresolved ownership and up to 128 recently finished profiles.
func (s *Supervisor) List() []Status {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]Status, 0, len(s.recent)+len(s.active)+len(s.unresolved))
	out = append(out, s.recent...)
	for _, r := range s.unresolved {
		out = append(out, r.status)
	}
	for _, r := range s.active {
		out = append(out, r.status)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ProfileID < out[j].ProfileID })
	return out
}

// Subscribe never blocks a browser on a slow observer. The oldest buffered
// event is replaced on overflow; gaps in Sequence tell a client to refresh List.
func (s *Supervisor) Subscribe(buffer int) (<-chan Event, func()) {
	if buffer < 1 {
		buffer = 1
	} else if buffer > 1024 {
		buffer = 1024
	}
	ch := make(chan Event, buffer)
	s.mu.Lock()
	if s.closed {
		close(ch)
	} else {
		s.subs[ch] = struct{}{}
	}
	s.mu.Unlock()
	return ch, func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if _, ok := s.subs[ch]; ok {
			delete(s.subs, ch)
			close(ch)
		}
	}
}

func (s *Supervisor) emit(st Status) {
	s.sequence++
	e := Event{s.sequence, st}
	for ch := range s.subs {
		select {
		case ch <- e:
		default:
			select {
			case <-ch:
			default:
			}
			ch <- e
		}
	}
}
func (s *Supervisor) finishSubscriptions() {
	if s.closed && len(s.active) == 0 {
		for ch := range s.subs {
			delete(s.subs, ch)
			close(ch)
		}
	}
}
