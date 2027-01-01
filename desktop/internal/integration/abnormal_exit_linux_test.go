//go:build linux && amd64

package integration_test

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
	"golang.org/x/sys/unix"
)

var errAbnormalOwnership = errors.New("owned browser birth and pidfd proof unconfirmed")

type abnormalProc struct {
	pid, parent, group, session int
	birth                       uint64
	state                       byte
}

// /proc/<pid>/stat's command field may contain spaces and ')' characters.
// Parse the first '(' and last ')' only; no executable name or raw data is retained.
func parseAbnormalStat(raw string, pid int) (abnormalProc, error) {
	var p abnormalProc
	begin, end := strings.IndexByte(raw, '('), strings.LastIndexByte(raw, ')')
	if begin < 2 || end <= begin || end+1 >= len(raw) || raw[begin-1] != ' ' {
		return p, errAbnormalOwnership
	}
	got, e := strconv.Atoi(strings.TrimSpace(raw[:begin]))
	if e != nil || got != pid || pid <= 1 {
		return p, errAbnormalOwnership
	}
	fields := strings.Fields(raw[end+1:])
	if len(fields) < 20 || len(fields[0]) != 1 {
		return p, errAbnormalOwnership
	}
	p.pid, p.state = pid, fields[0][0]
	for i, to := range []*int{&p.parent, &p.group, &p.session} {
		n, e := strconv.Atoi(fields[i+1])
		if e != nil || n <= 0 {
			return abnormalProc{}, errAbnormalOwnership
		}
		*to = n
	}
	birth, e := strconv.ParseUint(fields[19], 10, 64)
	if e != nil || birth == 0 {
		return abnormalProc{}, errAbnormalOwnership
	}
	p.birth = birth
	return p, nil
}
func abnormalLive(p abnormalProc) bool {
	return p.state == 'R' || p.state == 'S' || p.state == 'D' || p.state == 'I'
}
func abnormalSame(a, b abnormalProc) bool {
	return a.pid == b.pid && a.parent == b.parent && a.group == b.group && a.session == b.session && a.birth == b.birth && abnormalLive(a) && abnormalLive(b)
}
func abnormalRelation(browser, watchdog abnormalProc, manager int) bool {
	return manager > 1 && browser.pid > 1 && watchdog.pid > 1 && browser.pid != watchdog.pid && watchdog.pid != manager && browser.pid != manager && abnormalLive(browser) && abnormalLive(watchdog) && browser.parent == watchdog.pid && browser.group == browser.pid && browser.session == watchdog.pid && watchdog.parent == manager && watchdog.group == watchdog.pid && watchdog.session == watchdog.pid && browser.birth >= watchdog.birth
}
func ownedAbnormalProc(pid int) (abnormalProc, error) {
	if pid <= 1 || pid == os.Getpid() {
		return abnormalProc{}, errAbnormalOwnership
	}
	base := "/proc/" + strconv.Itoa(pid)
	st, err := os.Stat(base)
	if err != nil || !st.IsDir() {
		return abnormalProc{}, errAbnormalOwnership
	}
	native, ok := st.Sys().(*syscall.Stat_t)
	if !ok || native.Uid != uint32(os.Getuid()) || os.Getuid() <= 0 || os.Getuid() != os.Geteuid() {
		return abnormalProc{}, errAbnormalOwnership
	}
	raw, err := boundedReadShared(base+"/stat", 8192)
	if err != nil {
		return abnormalProc{}, errAbnormalOwnership
	}
	return parseAbnormalStat(string(raw), pid)
}
func abnormalSameFile(path string, want os.FileInfo) bool {
	info, e := os.Stat(path)
	return e == nil && want != nil && info.Mode().IsRegular() && os.SameFile(info, want)
}

// The retained pidfds are data-independent kernel references, not numeric
// PID kill targets. Only the fixed test mode creates one proof after Start.
type abnormalProof struct {
	browser, watchdog              abnormalProc
	browserFD, watchdogFD          int
	browserExe, watchdogExe, lease os.FileInfo
	injected                       bool
}

func (p *abnormalProof) close() {
	if p.browserFD >= 0 {
		_ = unix.Close(p.browserFD)
		p.browserFD = -1
	}
	if p.watchdogFD >= 0 {
		_ = unix.Close(p.watchdogFD)
		p.watchdogFD = -1
	}
}
func abnormalFDState(fd int, exited bool) bool {
	if fd < 0 {
		return false
	}
	rows := []unix.PollFd{{Fd: int32(fd), Events: unix.POLLIN}}
	n, err := unix.Poll(rows, 0)
	if err != nil {
		return false
	}
	if exited {
		return n == 1 && rows[0].Revents&unix.POLLIN != 0 && rows[0].Revents&(unix.POLLERR|unix.POLLNVAL) == 0
	}
	return n == 0 && rows[0].Revents == 0
}

// The kernel's own pidfd metadata must also name the exact observed process
// in our private PID namespace. A dead handle or ordinary FD cannot qualify.
func abnormalFDInfoMatches(raw string, expected int) bool {
	if expected <= 1 {
		return false
	}
	count := 0
	for _, line := range strings.Split(raw, "\n") {
		key, value, ok := strings.Cut(line, ":")
		if !ok || key != "Pid" {
			continue
		}
		count++
		pid, err := strconv.Atoi(strings.TrimSpace(value))
		if err != nil || pid != expected {
			return false
		}
	}
	return count == 1
}
func abnormalFDMatches(fd, expected int) bool {
	if !abnormalFDState(fd, false) {
		return false
	}
	raw, err := boundedReadShared("/proc/self/fdinfo/"+strconv.Itoa(fd), 4096)
	return err == nil && abnormalFDInfoMatches(string(raw), expected) && abnormalFDState(fd, false)
}
func abnormalActive(ctx context.Context, s *sharedNativeSession, start processes.Status) error {
	if err := s.Guard(ctx); err != nil {
		return err
	}
	actual, ok := s.Status(sharedA)
	if !ok || !sharedRunning(actual) || !sharedSameInstance(start, actual) || s.manager == nil || len(s.manager.List()) != 1 {
		return errAbnormalOwnership
	}
	rows, err := s.profiles.ListProfiles()
	if err != nil || len(rows) != 1 || rows[0] != s.rows[0] || s.infos[1] != nil {
		return errAbnormalOwnership
	}
	return s.ActiveLease(sharedA)
}
func (p *abnormalProof) confirm(ctx context.Context, s *sharedNativeSession, start processes.Status) error {
	if p == nil || p.injected || start.PID != p.browser.pid || !abnormalFDMatches(p.browserFD, p.browser.pid) || !abnormalFDMatches(p.watchdogFD, p.watchdog.pid) {
		return errAbnormalOwnership
	}
	if err := abnormalActive(ctx, s, start); err != nil {
		return err
	}
	b, err := ownedAbnormalProc(p.browser.pid)
	if err != nil {
		return err
	}
	w, err := ownedAbnormalProc(p.watchdog.pid)
	if err != nil {
		return err
	}
	if !abnormalSame(b, p.browser) || !abnormalSame(w, p.watchdog) || !abnormalRelation(b, w, os.Getpid()) {
		return errAbnormalOwnership
	}
	browserBase, watchdogBase := "/proc/"+strconv.Itoa(b.pid), "/proc/"+strconv.Itoa(w.pid)
	if !abnormalSameFile(s.exe, p.browserExe) || !abnormalSameFile(browserBase+"/exe", p.browserExe) || !abnormalSameFile(watchdogBase+"/exe", p.watchdogExe) || !abnormalSameFile(filepath.Join(s.dirs[0], ".openbrowser-supervisor.lock"), p.lease) || !abnormalSameFile(watchdogBase+"/fd/5", p.lease) {
		return errAbnormalOwnership
	}
	// Recheck both currently live pidfds after the inode and lineage observations.
	if !abnormalFDMatches(p.browserFD, p.browser.pid) || !abnormalFDMatches(p.watchdogFD, p.watchdog.pid) {
		return errAbnormalOwnership
	}
	return nil
}
func captureAbnormalProof(ctx context.Context, s *sharedNativeSession, start processes.Status) (*abnormalProof, error) {
	if err := abnormalActive(ctx, s, start); err != nil {
		return nil, err
	}
	b, err := ownedAbnormalProc(start.PID)
	if err != nil {
		return nil, err
	}
	w, err := ownedAbnormalProc(b.parent)
	if err != nil || !abnormalRelation(b, w, os.Getpid()) {
		return nil, errAbnormalOwnership
	}
	self, err := os.Executable()
	if err != nil {
		return nil, errAbnormalOwnership
	}
	exe, err := os.Stat(s.exe)
	if err != nil {
		return nil, errAbnormalOwnership
	}
	watchdogExe, err := os.Stat(self)
	if err != nil {
		return nil, errAbnormalOwnership
	}
	lease, err := os.Lstat(filepath.Join(s.dirs[0], ".openbrowser-supervisor.lock"))
	if err != nil || !lease.Mode().IsRegular() {
		return nil, errAbnormalOwnership
	}
	p := &abnormalProof{browser: b, watchdog: w, browserFD: -1, watchdogFD: -1, browserExe: exe, watchdogExe: watchdogExe, lease: lease}
	p.browserFD, err = unix.PidfdOpen(b.pid, 0)
	if err != nil {
		p.browserFD = -1
		p.close()
		return nil, errAbnormalOwnership
	}
	p.watchdogFD, err = unix.PidfdOpen(w.pid, 0)
	if err != nil {
		p.watchdogFD = -1
		p.close()
		return nil, errAbnormalOwnership
	}
	if err := p.confirm(ctx, s, start); err != nil {
		p.close()
		return nil, err
	}
	return p, nil
}
func (p *abnormalProof) inject(ctx context.Context, s *sharedNativeSession, start processes.Status) error {
	if err := p.confirm(ctx, s, start); err != nil {
		return err
	}
	// One controlled SIGKILL only to the retained browser-leader pidfd. Never
	// address a group, watchdog, descendant, unrelated PID, or generic command.
	p.injected = true
	if err := unix.PidfdSendSignal(p.browserFD, unix.SIGKILL, nil, 0); err != nil {
		return errors.New("controlled leader signal unconfirmed")
	}
	return nil
}
func (p *abnormalProof) observeCleanup(ctx context.Context, s *sharedNativeSession, start processes.Status) error {
	if p == nil || !p.injected {
		return errAbnormalOwnership
	}
	wait, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	tick := time.NewTicker(150 * time.Millisecond)
	defer tick.Stop()
	for {
		actual, ok := s.Status(sharedA)
		if ok && actual.State != processes.Running && actual.State != processes.Stopping {
			if !sharedSameInstance(start, actual) || actual.State != processes.Failed || actual.CleanupUnconfirmed || actual.ExitCode != -1 || actual.EndedAt.IsZero() || actual.EndedAt.Before(start.StartedAt) || !actual.StartupDiagnostics.Enabled || !actual.StartupDiagnostics.Supported || actual.StartupDiagnostics.Signal != int(unix.SIGKILL) || !abnormalFDState(p.browserFD, true) || !abnormalFDState(p.watchdogFD, true) {
				return errSharedLifecycle
			}
			if err := s.Guard(ctx); err != nil {
				return err
			}
			if err := s.StoppedLease(sharedA); err != nil {
				return err
			}
			return s.verifyProfile(sharedA)
		}
		select {
		case <-wait.Done():
			return errSharedLifecycle
		case <-tick.C:
		}
	}
}
func (s *sharedNativeSession) verifySingleFinal(ctx context.Context) (result error) {
	a, err := s.stoppedLease(sharedA)
	if err != nil {
		return err
	}
	defer func() { result = errors.Join(result, a.Close()) }()
	if err = s.verifyProfile(sharedA); err != nil {
		return err
	}
	rows, err := s.profiles.ListProfiles()
	if err != nil || len(rows) != 1 || rows[0] != s.rows[0] || s.infos[1] != nil {
		return errSharedWorkspace
	}
	m, err := s.kernels.Verify(ctx, sharedRef)
	if err != nil || !matchesSharedInstalled(m) {
		return errSharedArtifact
	}
	return a.Validate()
}

func TestLiveNativeAbnormalExitRecovery(t *testing.T) {
	if !sharedShortModeSelected("TestLiveNativeAbnormalExitRecovery") {
		t.Skip("explicit fixed single browser abnormal-exit opt-in")
	}
	if os.Getenv("OPENBROWSER_SHARED_GEN_RUNTIME") != "1" || os.Getenv("OPENBROWSER_SHARED_GEN_ALLOW_PINNED_BETA") != "1" || os.Getenv("OPENBROWSER_SHARED_GEN_PREPARE") != "" || kernels.HostPlatform() != sharedPlatform {
		t.Fatal("isolated prerequisites unconfirmed")
	}
	root, reportDir, err := sharedWorkspace()
	if err != nil {
		t.Fatal("disposable workspace unconfirmed")
	}
	identity, err := sharedBinaryIdentity()
	if err != nil {
		t.Fatal("exact build unconfirmed")
	}
	report := struct {
		Schema                 string         `json:"schema"`
		Status                 string         `json:"status"`
		Identity               sharedIdentity `json:"identity"`
		Phases                 []sharedPhase  `json:"phases"`
		ProfilesMaximum        int            `json:"profilesMaximum"`
		ControlledLeaderSignal string         `json:"controlledLeaderSignal"`
		ObservedUnexpectedExit bool           `json:"observedUnexpectedExit"`
	}{"ob-native-abnormal-exit-v1", "incomplete", identity, []sharedPhase{}, 1, "", false}
	const filename = "abnormal-exit.json"
	if err = writeSharedJSON(reportDir, filename, report, true); err != nil {
		t.Fatal("create sanitized report failed")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	s := &sharedNativeSession{prepared: root, identity: identity}
	phase := func(name string, action func() error) bool {
		start := time.Now()
		e := action()
		report.Phases = append(report.Phases, sharedPhase{name, e == nil, time.Since(start).Milliseconds()})
		if err := writeSharedJSON(reportDir, filename, report, false); err != nil {
			t.Error("receipt write failed")
			return false
		}
		if e != nil {
			t.Errorf("abnormal-exit phase %s unconfirmed", name)
			return false
		}
		return true
	}
	defer func() {
		cleanup, stop := context.WithTimeout(context.Background(), 25*time.Second)
		defer stop()
		phase("owned_shutdown", func() error { return s.Shutdown(cleanup) })
		phase("isolation_postflight", func() error { return s.Guard(cleanup) })
		phase("profile_store_closed", s.Close)
		if !t.Failed() {
			report.Status = "succeeded"
		}
		if err := writeSharedJSON(reportDir, filename, report, false); err != nil {
			t.Error("final receipt write failed")
		}
	}()
	if !phase("single_profile_artifact_isolation_verified", func() error { return s.prepareProfiles(ctx, 1) }) {
		return
	}
	var first, next processes.Status
	var proof *abnormalProof
	if !phase("start_first", func() error { var e error; first, e = s.Start(ctx, sharedA); return e }) || !phase("leader_pidfds_birth_ancestry_lease_verified", func() error { var e error; proof, e = captureAbnormalProof(ctx, s, first); return e }) {
		return
	}
	defer proof.close()
	if !phase("initial_owned_browser_live", func() error {
		return errors.Join(observeShared(ctx, s, sharedNativeTiming.both, sharedNativeTiming.poll, sharedExpected{sharedA, first}), s.HasBrowserEntries(sharedA))
	}) {
		return
	}
	if !phase("controlled_single_leader_pidfd_sigkill", func() error {
		e := proof.inject(ctx, s, first)
		if e == nil {
			report.ControlledLeaderSignal = "SIGKILL"
		}
		return e
	}) {
		return
	}
	if !phase("manager_observed_unexpected_signal_and_confirmed_tree_lease_cleanup", func() error {
		e := proof.observeCleanup(ctx, s, first)
		if e == nil {
			report.ObservedUnexpectedExit = true
		}
		return e
	}) {
		return
	}
	if !phase("reopen_same_verified_profile", func() error {
		var e error
		next, e = s.Start(ctx, sharedA)
		if e != nil {
			return e
		}
		if !sharedRunning(next) || next.ProfileID != first.ProfileID || !next.StartedAt.After(first.StartedAt) || !abnormalFDState(proof.browserFD, true) || !abnormalFDState(proof.watchdogFD, true) {
			return errSharedLifecycle
		}
		return s.verifyProfile(sharedA)
	}) {
		return
	}
	if !phase("reopened_owned_browser_live", func() error {
		return errors.Join(observeShared(ctx, s, sharedNativeTiming.both, sharedNativeTiming.poll, sharedExpected{sharedA, next}), s.ActiveLease(sharedA), s.HasBrowserEntries(sharedA))
	}) {
		return
	}
	if !phase("normal_stop_reopened_browser", func() error {
		if e := s.Stop(ctx, sharedA); e != nil {
			return e
		}
		actual, ok := s.Status(sharedA)
		if !ok || !sharedExited(next, actual) {
			return errSharedLifecycle
		}
		return s.StoppedLease(sharedA)
	}) {
		return
	}
	if !phase("immutable_tree_and_single_profile_unchanged", func() error { return s.verifySingleFinal(ctx) }) {
		return
	}
	t.Log("controlled single owned leader SIGKILL, unexpected signal recorded, manager-confirmed cleanup, same exact synthetic profile reopened and normal Stop verified; not random application crash")
}

func TestAbnormalExitOwnershipContract(t *testing.T) {
	// No signals or processes are created here. Exercise the exact parser and
	// lineage predicate against controlled field-only fixtures.
	raw := func(pid, parent, group, session int, birth uint64, state string) string {
		return fmt.Sprintf("%d (name with ) parens) %s %d %d %d %s %d", pid, state, parent, group, session, strings.TrimSpace(strings.Repeat("0 ", 15)), birth)
	}
	b, e := parseAbnormalStat(raw(41, 40, 41, 40, 12, "S"), 41)
	if e != nil {
		t.Fatal(e)
	}
	w, e := parseAbnormalStat(raw(40, 39, 40, 40, 11, "R"), 40)
	if e != nil || !abnormalRelation(b, w, 39) {
		t.Fatal("expected lineage rejected")
	}
	for _, mutate := range []func(*abnormalProc, *abnormalProc){func(b, w *abnormalProc) { b.parent = 39 }, func(b, w *abnormalProc) { b.group = 40 }, func(b, w *abnormalProc) { b.session = 39 }, func(b, w *abnormalProc) { w.parent = 1 }, func(b, w *abnormalProc) { w.session = 39 }, func(b, w *abnormalProc) { b.birth = 10 }, func(b, w *abnormalProc) { b.state = 'Z' }} {
		x, y := b, w
		mutate(&x, &y)
		if abnormalRelation(x, y, 39) {
			t.Fatal("unowned lineage accepted")
		}
	}
	for _, bad := range []string{"", raw(42, 40, 42, 40, 12, "S"), raw(41, 40, 41, 40, 0, "S"), "41 (x) S 40 41 40"} {
		if _, err := parseAbnormalStat(bad, 41); err == nil {
			t.Fatal("bad stat accepted")
		}
	}
	if !abnormalFDInfoMatches("pos:\t0\nPid:\t41\nNSpid:\t41\n", 41) {
		t.Fatal("exact kernel pidfd metadata rejected")
	}
	for _, raw := range []string{"Pid: -1", "Pid: 42", "Pid: 41\nPid: 41", "NSpid: 41", "Pid: invalid"} {
		if abnormalFDInfoMatches(raw, 41) {
			t.Fatal("unconfirmed pidfd metadata accepted")
		}
	}
	reused := b
	reused.birth++
	if abnormalSame(b, reused) || abnormalFDState(-1, false) || abnormalFDState(-1, true) {
		t.Fatal("reused birth or invalid pidfd accepted")
	}
}
