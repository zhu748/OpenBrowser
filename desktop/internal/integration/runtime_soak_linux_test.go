//go:build linux && amd64

package integration_test

import (
	"context"
	"errors"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
	"golang.org/x/sys/unix"
)

const soakSchema = "ob-camoucat-native-soak-v1"

var errSoakObservation = errors.New("continuous native soak observation incomplete")

type soakClock interface {
	Now() time.Time
	Wait(context.Context, time.Duration) error
}
type nativeSoakClock struct{}

func (nativeSoakClock) Now() time.Time { return time.Now() }
func (nativeSoakClock) Wait(ctx context.Context, d time.Duration) error {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

type soakProcessSample struct {
	StartTicks uint64
	CPUTicks   uint64
	RSSBytes   uint64
}
type soakSample struct {
	Browser, Harness soakProcessSample
}
type soakProcessSummary struct {
	InitialCPUTicks uint64 `json:"initialCpuTicks"`
	FinalCPUTicks   uint64 `json:"finalCpuTicks"`
	PeakRSSBytes    uint64 `json:"peakRssBytes"`
	FirstRSSBytes   uint64 `json:"firstRssBytes"`
	LastRSSBytes    uint64 `json:"lastRssBytes"`
}
type soakObservation struct {
	Samples       uint64             `json:"samples"`
	ElapsedMs     int64              `json:"elapsedMs"`
	WallElapsedMs int64              `json:"wallElapsedMs"`
	MaximumGapMs  int64              `json:"maximumGapMs"`
	BrowserLeader soakProcessSummary `json:"browserLeader"`
	TestHarness   soakProcessSummary `json:"testHarness"`
}

func (summary *soakProcessSummary) update(sample soakProcessSample, first bool) error {
	if sample.StartTicks == 0 || sample.RSSBytes == 0 {
		return errSoakObservation
	}
	if first {
		summary.InitialCPUTicks = sample.CPUTicks
		summary.FirstRSSBytes = sample.RSSBytes
	} else if sample.CPUTicks < summary.FinalCPUTicks {
		return errSoakObservation
	}
	summary.FinalCPUTicks = sample.CPUTicks
	summary.LastRSSBytes = sample.RSSBytes
	if sample.RSSBytes > summary.PeakRSSBytes {
		summary.PeakRSSBytes = sample.RSSBytes
	}
	return nil
}

// Measure one continuous, same-instance interval, never the sum of cycles.
// No observation gap longer than maxGap is admissible, including a delayed
// endpoint or a wall-time jump. The initial observation, periodic samples and
// endpoint must all succeed with unchanged process birth identities.
func observeSoak(ctx context.Context, clock soakClock, target, poll, maxGap time.Duration,
	sample func(context.Context) (soakSample, error), checkpoint func(soakObservation) error) (soakObservation, error) {
	var observation soakObservation
	if target <= 0 || poll <= 0 || maxGap < poll || maxGap > target {
		return observation, errSoakObservation
	}
	var first, last time.Time
	var browserStart, harnessStart uint64
	for {
		if err := ctx.Err(); err != nil {
			return observation, err
		}
		before := clock.Now()
		if observation.Samples > 0 {
			// Check both before and after collection: a stalled sampler cannot
			// conceal a gap by suddenly returning a successful final sample.
			if gap := before.Sub(last); gap <= 0 || gap > maxGap || before.Round(0).Sub(last.Round(0)) > maxGap {
				return observation, errSoakObservation
			}
		}
		got, err := sample(ctx)
		if err != nil {
			return observation, err
		}
		now := clock.Now()
		if now.Before(before) || now.Sub(before) > maxGap || now.Round(0).Sub(before.Round(0)) > maxGap {
			return observation, errSoakObservation
		}
		if observation.Samples == 0 {
			first, last = now, now
			browserStart, harnessStart = got.Browser.StartTicks, got.Harness.StartTicks
		} else {
			gap := now.Sub(last)
			wallGap := now.Round(0).Sub(last.Round(0))
			if gap <= 0 || gap > maxGap || wallGap <= 0 || wallGap > maxGap ||
				browserStart != got.Browser.StartTicks || harnessStart != got.Harness.StartTicks {
				return observation, errSoakObservation
			}
			if wallGap > gap {
				gap = wallGap
			}
			if gap.Milliseconds() > observation.MaximumGapMs {
				observation.MaximumGapMs = gap.Milliseconds()
			}
			last = now
		}
		if err = errors.Join(observation.BrowserLeader.update(got.Browser, observation.Samples == 0),
			observation.TestHarness.update(got.Harness, observation.Samples == 0)); err != nil {
			return observation, err
		}
		observation.Samples++
		elapsed := now.Sub(first)
		wallElapsed := now.Round(0).Sub(first.Round(0))
		observation.ElapsedMs = elapsed.Milliseconds()
		observation.WallElapsedMs = wallElapsed.Milliseconds()
		if err = checkpoint(observation); err != nil {
			return observation, err
		}
		if elapsed >= target && wallElapsed >= target {
			return observation, nil
		}
		next := poll
		// If one clock already reached target, continue polling until both do.
		if remaining := target - elapsed; remaining > 0 && remaining < next {
			next = remaining
		}
		if remaining := target - wallElapsed; remaining > 0 && remaining < next {
			next = remaining
		}
		if err = clock.Wait(ctx, next); err != nil {
			return observation, err
		}
	}
}

// A stat record contains a parenthesized command name that may contain spaces
// or right parentheses. Parse only fixed numeric fields after the final ')';
// never persist the name, path, PID or raw process metadata.
func parseSoakProcStat(raw string, pageSize uint64) (soakProcessSample, error) {
	var sample soakProcessSample
	end := strings.LastIndex(raw, ")")
	if end < 0 || end+2 > len(raw) || pageSize == 0 {
		return sample, errSoakObservation
	}
	fields := strings.Fields(raw[end+1:])
	if len(fields) < 22 || len(fields[0]) != 1 || fields[0] == "Z" || fields[0] == "X" || fields[0] == "x" {
		return sample, errSoakObservation
	}
	u, e1 := strconv.ParseUint(fields[11], 10, 64)
	s, e2 := strconv.ParseUint(fields[12], 10, 64)
	birth, e3 := strconv.ParseUint(fields[19], 10, 64)
	pages, e4 := strconv.ParseUint(fields[21], 10, 64)
	if e1 != nil || e2 != nil || e3 != nil || e4 != nil || birth == 0 || pages == 0 ||
		u > math.MaxUint64-s || pages > math.MaxUint64/pageSize {
		return sample, errSoakObservation
	}
	return soakProcessSample{birth, u + s, pages * pageSize}, nil
}
func readSoakProcSample(pid int) (soakProcessSample, error) {
	if pid <= 0 {
		return soakProcessSample{}, errSoakObservation
	}
	raw, err := boundedReadShared(fmt.Sprintf("/proc/%d/stat", pid), 4096)
	if err != nil {
		return soakProcessSample{}, errSoakObservation
	}
	return parseSoakProcStat(string(raw), uint64(os.Getpagesize()))
}
func soakTickRate(ctx context.Context) (uint64, error) {
	// Explicit fixed operating-system query, not caller-controlled argv.
	path, err := exec.LookPath("getconf")
	if err != nil {
		return 0, errSoakObservation
	}
	path, err = filepath.EvalSymlinks(path)
	if err != nil || (path != "/usr/bin/getconf" && path != "/bin/getconf") {
		return 0, errSoakObservation
	}
	call, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	raw, err := exec.CommandContext(call, path, "CLK_TCK").Output()
	if err != nil || len(raw) > 16 {
		return 0, errSoakObservation
	}
	ticks, err := strconv.ParseUint(strings.TrimSpace(string(raw)), 10, 64)
	if err != nil || ticks == 0 || ticks > 100000 {
		return 0, errSoakObservation
	}
	return ticks, nil
}

// Independent and conservative dedicated-host capacity preflight. Require
// verifiable cgroup v2 memory headroom through its ancestry, not host-wide
// MemAvailable alone. No settings are changed. A host without these signals
// cannot certify this optional soak.
func soakCapacity(runtimeRoot string) error {
	if runtime.NumCPU() < 2 || runtime.GOMAXPROCS(0) < 2 {
		return errSharedCapacity
	}
	if err := sharedDiskAtLeast(runtimeRoot, 512<<20); err != nil {
		return err
	}
	raw, err := boundedReadShared("/proc/meminfo", 64<<10)
	if err != nil {
		return errSharedCapacity
	}
	var available uint64
	for _, line := range strings.Split(string(raw), "\n") {
		fields := strings.Fields(line)
		if len(fields) == 3 && fields[0] == "MemAvailable:" && fields[2] == "kB" {
			available, err = strconv.ParseUint(fields[1], 10, 64)
			if err != nil {
				return errSharedCapacity
			}
			break
		}
	}
	if available < 2*1024*1024 {
		return errSharedCapacity
	}
	groups, err := boundedReadShared("/proc/self/cgroup", 16<<10)
	if err != nil {
		return errSharedCapacity
	}
	var path string
	for _, line := range strings.Split(string(groups), "\n") {
		if strings.HasPrefix(line, "0::") {
			path = strings.TrimPrefix(line, "0::")
			break
		}
	}
	if !filepath.IsAbs(path) || filepath.Clean(path) != path {
		return errSharedCapacity
	}
	const base = "/sys/fs/cgroup"
	var fs unix.Statfs_t
	if err = unix.Statfs(base, &fs); err != nil || fs.Type != unix.CGROUP2_SUPER_MAGIC {
		return errSharedCapacity
	}
	dir := filepath.Join(base, path)
	if dir != base && !sharedPathWithin(base, dir) {
		return errSharedCapacity
	}
	for {
		// The global hierarchy root may omit memory controller files; every
		// non-root cgroup must expose both. A missing hierarchy is a failure.
		max, me := boundedReadShared(filepath.Join(dir, "memory.max"), 128)
		current, ce := boundedReadShared(filepath.Join(dir, "memory.current"), 128)
		if me != nil || ce != nil {
			if dir != base || !errors.Is(me, os.ErrNotExist) || !errors.Is(ce, os.ErrNotExist) {
				return errSharedCapacity
			}
			if info, e := os.Stat(base); e != nil || !info.IsDir() {
				return errSharedCapacity
			}
		} else {
			used, e := strconv.ParseUint(strings.TrimSpace(string(current)), 10, 64)
			if e != nil {
				return errSharedCapacity
			}
			limit := strings.TrimSpace(string(max))
			if limit != "max" {
				bytes, e := strconv.ParseUint(limit, 10, 64)
				if e != nil || used > bytes || bytes-used < 1<<30 {
					return errSharedCapacity
				}
			}
		}
		if dir == base {
			return nil
		}
		dir = filepath.Dir(dir)
	}
}

type soakReport struct {
	Schema            string             `json:"schema"`
	Status            string             `json:"status"`
	Identity          sharedIdentity     `json:"identity"`
	RequestedHours    int                `json:"requestedHours"`
	CPUTicksPerSecond uint64             `json:"cpuTicksPerSecond"`
	Observation       soakObservation    `json:"observation"`
	Phases            []sharedPhase      `json:"phases"`
	FailureStage      string             `json:"failureStage,omitempty"`
	Diagnostics       []sharedDiagnostic `json:"diagnostics,omitempty"`
}

func nativeSoak(t *testing.T, hours int) {
	t.Helper()
	if os.Getenv("OPENBROWSER_SHARED_GEN_RUNTIME") != "1" {
		t.Skip("opt-in dedicated isolated native soak")
	}
	if hours != 8 && hours != 24 || os.Getenv("OPENBROWSER_SHARED_GEN_PREPARE") != "" ||
		os.Getenv("OPENBROWSER_SHARED_GEN_ALLOW_PINNED_BETA") != "1" || kernels.HostPlatform() != sharedPlatform {
		t.Fatal("dedicated native soak prerequisites not satisfied")
	}
	root, reportDir, err := sharedWorkspace()
	if err != nil {
		t.Fatal("dedicated native soak workspace not verified")
	}
	identity, err := sharedBinaryIdentity()
	if err != nil {
		t.Fatal("exact native soak test binary not verified")
	}
	name := fmt.Sprintf("soak-%dh-runtime.json", hours)
	report := soakReport{Schema: soakSchema, Status: "incomplete", Identity: identity, RequestedHours: hours, Phases: []sharedPhase{}}
	if err = writeSharedJSON(reportDir, name, report, true); err != nil {
		t.Fatal("could not initialize sanitized soak report")
	}
	session := &sharedNativeSession{prepared: root, identity: identity}
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(hours)*time.Hour+4*time.Minute)
	defer cancel()
	run := func(namePhase string, action func() error) error {
		start := time.Now()
		e := action()
		report.Phases = append(report.Phases, sharedPhase{namePhase, e == nil, time.Since(start).Milliseconds()})
		if e != nil && report.FailureStage == "" {
			report.FailureStage = namePhase
		}
		return errors.Join(e, writeSharedJSON(reportDir, name, report, false))
	}
	mainErr := func() error {
		if e := run("isolation_capacity_preflight", func() error {
			if e := session.Guard(ctx); e != nil {
				return e
			}
			if e := soakCapacity(os.Getenv("OB_SHARED_PRIVATE_RUNTIME")); e != nil {
				return e
			}
			report.CPUTicksPerSecond, err = soakTickRate(ctx)
			return err
		}); e != nil {
			return e
		}
		if e := run("artifact_and_profiles_verified", func() error { return session.Prepare(ctx) }); e != nil {
			return e
		}
		var instance processes.Status
		if e := run("start_one_synthetic_profile", func() error {
			var e error
			instance, e = session.Start(ctx, sharedA)
			if e != nil {
				return e
			}
			if !sharedRunning(instance) {
				return errSoakObservation
			}
			return errors.Join(session.ActiveLease(sharedA),
				observeShared(ctx, session, sharedNativeTiming.both, sharedNativeTiming.poll, sharedExpected{sharedA, instance}),
				session.HasBrowserEntries(sharedA))
		}); e != nil {
			return e
		}
		if e := run("continuous_owned_liveness_and_metrics", func() error {
			obs, e := observeSoak(ctx, nativeSoakClock{}, time.Duration(hours)*time.Hour, 5*time.Second, 20*time.Second,
				func(ctx context.Context) (soakSample, error) {
					if err := session.Guard(ctx); err != nil {
						return soakSample{}, err
					}
					if err := soakCapacity(os.Getenv("OB_SHARED_PRIVATE_RUNTIME")); err != nil {
						return soakSample{}, err
					}
					have, ok := session.Status(sharedA)
					if !ok || !sharedRunning(have) || !sharedSameInstance(instance, have) {
						return soakSample{}, errSoakObservation
					}
					b, err := readSoakProcSample(instance.PID)
					if err != nil {
						return soakSample{}, err
					}
					h, err := readSoakProcSample(os.Getpid())
					if err != nil {
						return soakSample{}, err
					}
					have, ok = session.Status(sharedA)
					if !ok || !sharedRunning(have) || !sharedSameInstance(instance, have) {
						return soakSample{}, errSoakObservation
					}
					return soakSample{b, h}, nil
				}, func(o soakObservation) error {
					report.Observation = o
					// Periodic bounded receipt survives early timeout without
					// writing a long raw process sample series or excessive I/O.
					// The endpoint is also saved by the enclosing phase.
					if o.Samples == 1 || o.Samples%12 == 0 {
						return writeSharedJSON(reportDir, name, report, false)
					}
					return nil
				})
			report.Observation = obs
			return e
		}); e != nil {
			return e
		}
		if e := run("owned_stop_and_stopped_lease", func() error {
			have, ok := session.Status(sharedA)
			if !ok || !sharedRunning(have) || !sharedSameInstance(instance, have) {
				return errSoakObservation
			}
			stop, cancel := context.WithTimeout(ctx, 20*time.Second)
			defer cancel()
			if e := session.Stop(stop, sharedA); e != nil {
				return e
			}
			have, ok = session.Status(sharedA)
			if !ok || !sharedExited(instance, have) {
				return errSoakObservation
			}
			return session.StoppedLease(sharedA)
		}); e != nil {
			return e
		}
		return run("kernel_tree_and_profile_pins_unchanged", func() error { return session.VerifyFinal(ctx) })
	}()
	cleanup, finish := context.WithTimeout(context.Background(), 25*time.Second)
	defer finish()
	mainErr = errors.Join(mainErr,
		run("owned_shutdown", func() error { return session.Shutdown(cleanup) }),
		run("isolation_postflight", func() error { return session.Guard(cleanup) }),
		run("profile_store_closed", session.Close))
	report.Diagnostics = session.diagnostics()
	target := int64(time.Duration(hours) * time.Hour / time.Millisecond)
	if mainErr == nil && report.FailureStage == "" && report.Observation.ElapsedMs >= target &&
		report.Observation.WallElapsedMs >= target && report.Observation.MaximumGapMs <= 20000 &&
		report.Observation.Samples >= uint64(target/20000)+1 && report.CPUTicksPerSecond > 0 {
		report.Status = "succeeded"
	}
	if err = writeSharedJSON(reportDir, name, report, false); err != nil {
		t.Fatal("sanitized soak report update failed")
	}
	if report.Status != "succeeded" {
		t.Fatalf("dedicated native soak incomplete at %s; observed %d ms", report.FailureStage, report.Observation.ElapsedMs)
	}
	t.Logf("continuous %d-hour exact Camoucat leader liveness observed; CPU/RSS sampled for browser leader and test harness, owned cleanup confirmed", hours)
}
func TestLiveSharedGenerationSoak8Hours(t *testing.T)  { nativeSoak(t, 8) }
func TestLiveSharedGenerationSoak24Hours(t *testing.T) { nativeSoak(t, 24) }

type fakeSoakClock struct {
	now   time.Time
	extra time.Duration
}

func (f *fakeSoakClock) Now() time.Time { return f.now }
func (f *fakeSoakClock) Wait(ctx context.Context, d time.Duration) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	f.now = f.now.Add(d + f.extra)
	return nil
}
func TestSharedGenerationSoakContinuousClockAndEarlyFailure(t *testing.T) {
	target, poll, maxGap := 80*time.Millisecond, 10*time.Millisecond, 20*time.Millisecond
	for _, fault := range []string{"", "early_exit", "changed_birth", "cpu_regression", "time_jump", "checkpoint", "stalled_sampler"} {
		t.Run(fault, func(t *testing.T) {
			clock := &fakeSoakClock{now: time.Unix(100, 0)}
			calls := uint64(0)
			observation, err := observeSoak(context.Background(), clock, target, poll, maxGap,
				func(context.Context) (soakSample, error) {
					calls++
					s := soakSample{Browser: soakProcessSample{7, calls, 4096}, Harness: soakProcessSample{8, calls, 8192}}
					if calls == 4 {
						switch fault {
						case "early_exit":
							return soakSample{}, errSoakObservation
						case "changed_birth":
							s.Browser.StartTicks++
						case "cpu_regression":
							s.Browser.CPUTicks = 1
						case "time_jump":
							clock.extra = 100 * time.Millisecond
						case "stalled_sampler":
							clock.now = clock.now.Add(100 * time.Millisecond)
						}
					}
					return s, nil
				}, func(o soakObservation) error {
					if fault == "checkpoint" && o.Samples == 4 {
						return errSoakObservation
					}
					return nil
				})
			if fault == "" {
				if err != nil || observation.ElapsedMs != 80 || observation.WallElapsedMs != 80 ||
					observation.Samples != 9 || observation.MaximumGapMs != 10 ||
					observation.BrowserLeader.FinalCPUTicks != 9 || observation.TestHarness.PeakRSSBytes != 8192 {
					t.Fatalf("correct continuous synthetic observation rejected: %+v, %v", observation, err)
				}
			} else if err == nil || observation.ElapsedMs >= 80 {
				t.Fatalf("failed or gapped observation certified: %+v, fault %s", observation, fault)
			}
		})
	}
}
func TestSharedGenerationSoakProcSampleRejectsInvalidAndOverflow(t *testing.T) {
	f := make([]string, 22)
	for i := range f {
		f[i] = "0"
	}
	f[0] = "S"
	f[11] = "20"
	f[12] = "30"
	f[19] = "111"
	f[21] = "5"
	record := func() string { return "123 (command name with ) chars) " + strings.Join(f, " ") }
	got, err := parseSoakProcStat(record(), 4096)
	if err != nil || got != (soakProcessSample{111, 50, 5 * 4096}) {
		t.Fatal("valid sample rejected", got, err)
	}
	f[0] = "Z"
	if _, err = parseSoakProcStat(record(), 4096); err == nil {
		t.Fatal("zombie accepted")
	}
	f[0] = "S"
	f[11] = "18446744073709551615"
	if _, err = parseSoakProcStat(record(), 4096); err == nil {
		t.Fatal("tick overflow accepted")
	}
	f[11] = "20"
	f[21] = "18446744073709551615"
	if _, err = parseSoakProcStat(record(), 4096); err == nil {
		t.Fatal("rss overflow accepted")
	}
	f[21] = "5"
	f[19] = "0"
	if _, err = parseSoakProcStat(record(), 4096); err == nil {
		t.Fatal("zero birth accepted")
	}
}
