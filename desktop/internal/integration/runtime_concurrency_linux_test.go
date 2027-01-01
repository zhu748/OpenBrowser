//go:build linux && amd64

package integration_test

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

type concurrencySession struct {
	base  sharedNativeSession
	rows  []profiledb.Profile
	dirs  []string
	infos []os.FileInfo
}

func (s *concurrencySession) Prepare(ctx context.Context, n int) error {
	if n != 5 && n != 10 && n != 20 {
		return errSharedLifecycle
	}
	if e := s.base.Prepare(ctx); e != nil {
		return e
	}
	s.rows = append(s.rows, s.base.rows[:]...)
	s.dirs = append(s.dirs, s.base.dirs[:]...)
	s.infos = append(s.infos, s.base.infos[:]...)
	for i := 2; i < n; i++ {
		row, e := s.base.profiles.CreateProfile(profiledb.ProfileDraft{Name: fmt.Sprintf("Synthetic profile %d", i+1), Family: profiledb.Firefox, Version: sharedTag, KernelDigest: sharedArchiveSHA})
		if e != nil {
			return e
		}
		dir, e := s.base.profiles.PrepareDataDir(row.ID, row.Revision)
		if e != nil || filepath.Dir(dir) != s.base.profileDataRoot || filepath.Base(dir) != row.DataDirID || !privateSharedDir(dir) {
			return errSharedWorkspace
		}
		info, e := os.Lstat(dir)
		if e != nil {
			return e
		}
		empty, e := os.ReadDir(dir)
		if e != nil || len(empty) != 0 {
			return errSharedWorkspace
		}
		for k, old := range s.rows {
			if old.ID == row.ID || old.DataDirID == row.DataDirID || s.dirs[k] == dir || os.SameFile(s.infos[k], info) || old.Pin() != row.Pin() {
				return errSharedWorkspace
			}
		}
		s.rows = append(s.rows, row)
		s.dirs = append(s.dirs, dir)
		s.infos = append(s.infos, info)
	}
	return s.base.Guard(ctx)
}
func (s *concurrencySession) verify(i int) error {
	if i < 0 || i >= len(s.rows) {
		return errSharedWorkspace
	}
	want := s.rows[i]
	got, e := s.base.profiles.GetProfile(want.ID)
	if e != nil || got != want || got.Family != profiledb.Firefox || got.Version != sharedTag || got.KernelDigest != sharedArchiveSHA {
		return errSharedArtifact
	}
	dir, e := s.base.profiles.PrepareDataDir(got.ID, got.Revision)
	if e != nil || dir != s.dirs[i] || filepath.Dir(dir) != s.base.profileDataRoot || filepath.Base(dir) != got.DataDirID || !privateSharedDir(dir) {
		return errSharedWorkspace
	}
	info, e := os.Lstat(dir)
	if e != nil || !os.SameFile(info, s.infos[i]) {
		return errSharedWorkspace
	}
	return nil
}
func (s *concurrencySession) start(ctx context.Context, i int) (processes.Status, error) {
	if e := s.base.Guard(ctx); e != nil {
		return processes.Status{}, e
	}
	if e := s.verify(i); e != nil {
		return processes.Status{}, e
	}
	exe, e := s.base.kernels.CheckedExecutable(ctx, sharedRef)
	if e != nil || exe != s.base.exe {
		return processes.Status{}, errSharedArtifact
	}
	if e = s.base.Guard(ctx); e != nil {
		return processes.Status{}, e
	}
	c, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	return s.base.manager.Start(c, processes.LaunchSpec{ProfileID: s.rows[i].ID, Family: processes.Firefox, Executable: exe, DataDir: s.dirs[i]})
}
func (s *concurrencySession) active(i int) error {
	if e := s.verify(i); e != nil {
		return e
	}
	if !errors.Is(processes.CheckManagedProfileRecovery(s.base.profileDataRoot, s.dirs[i]), processes.ErrRecoveryRequired) {
		return errSharedLifecycle
	}
	lease, e := processes.AcquireStoppedDataLease(s.base.profileDataRoot, s.dirs[i])
	if lease != nil {
		_ = lease.Close()
		return errSharedLifecycle
	}
	if !errors.Is(e, processes.ErrBusy) {
		return errSharedLifecycle
	}
	root, e := os.OpenRoot(s.dirs[i])
	if e != nil {
		return e
	}
	defer root.Close()
	info, e := root.Stat(".")
	if e != nil || !os.SameFile(info, s.infos[i]) {
		return errSharedWorkspace
	}
	f, e := root.Open(".")
	if e != nil {
		return e
	}
	defer f.Close()
	names, e := f.Readdirnames(256)
	if e != nil && !errors.Is(e, io.EOF) {
		return e
	}
	for _, name := range names {
		if name != ".openbrowser-supervisor.lock" && name != ".openbrowser-supervisor.pending" {
			return nil
		}
	}
	return errSharedLifecycle
}
func (s *concurrencySession) stopped(i int) (*processes.StoppedDataLease, error) {
	if e := s.verify(i); e != nil {
		return nil, e
	}
	if e := processes.CheckManagedProfileRecovery(s.base.profileDataRoot, s.dirs[i]); e != nil {
		return nil, e
	}
	l, e := processes.AcquireStoppedDataLease(s.base.profileDataRoot, s.dirs[i])
	if e != nil {
		return nil, e
	}
	if e = l.Validate(); e != nil {
		return nil, errors.Join(e, l.Close())
	}
	info, e := l.Root().Stat(".")
	if e != nil || !os.SameFile(info, s.infos[i]) {
		return nil, errors.Join(errSharedWorkspace, l.Close())
	}
	return l, nil
}
func (s *concurrencySession) stop(ctx context.Context, i int, expected processes.Status) error {
	st, ok := s.base.manager.Status(s.rows[i].ID)
	if !ok || !sharedRunning(st) || !sharedSameInstance(expected, st) {
		return errSharedLifecycle
	}
	c, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	if e := s.base.manager.Stop(c, s.rows[i].ID); e != nil {
		return e
	}
	st, ok = s.base.manager.Status(s.rows[i].ID)
	if !ok || !sharedExited(expected, st) {
		return errSharedLifecycle
	}
	l, e := s.stopped(i)
	if e != nil {
		return e
	}
	return l.Close()
}
func (s *concurrencySession) final(ctx context.Context) (err error) {
	var leases []*processes.StoppedDataLease
	defer func() {
		for _, l := range leases {
			err = errors.Join(err, l.Close())
		}
	}()
	for i := range s.rows {
		l, e := s.stopped(i)
		if e != nil {
			return e
		}
		leases = append(leases, l)
	}
	rows, e := s.base.profiles.ListProfiles()
	if e != nil || len(rows) != len(s.rows) {
		return errSharedWorkspace
	}
	found := map[string]bool{}
	for _, row := range rows {
		for _, want := range s.rows {
			if row == want {
				found[row.ID] = true
			}
		}
	}
	if len(found) != len(s.rows) {
		return errSharedWorkspace
	}
	m, e := s.base.kernels.Verify(ctx, sharedRef)
	if e != nil || !matchesSharedInstalled(m) {
		return errSharedArtifact
	}
	for _, l := range leases {
		if e = l.Validate(); e != nil {
			return e
		}
	}
	return nil
}

type concurrencyPeak struct {
	Samples                     int    `json:"samples"`
	PeakHostMemoryUsed          uint64 `json:"peakHostMemoryUsed"`
	PeakCgroupMemoryCurrent     uint64 `json:"peakCgroupMemoryCurrent"`
	PeakCgroupMemoryObserved    bool   `json:"peakCgroupMemoryObserved"`
	PeakHostTasks               uint64 `json:"peakHostTasks"`
	PeakCgroupTasksCurrent      uint64 `json:"peakCgroupTasksCurrent"`
	PeakCgroupTasksObserved     bool   `json:"peakCgroupTasksObserved"`
	MinimumPrivateDiskAvailable uint64 `json:"minimumPrivateDiskAvailable"`
	PeakAggregateLeaderRSS      uint64 `json:"peakAggregateLeaderRSS"`
	PeakLeaderCPUMilliCores     uint64 `json:"peakLeaderCpuMilliCores"`
	LeaderCPUSamples            int    `json:"leaderCpuSamples"`
}
type concurrencyReceipt struct {
	Schema                      string               `json:"schema"`
	Status                      string               `json:"status"`
	Identity                    sharedIdentity       `json:"identity"`
	RequestedProfiles           int                  `json:"requestedProfiles"`
	ProfilesCreated             int                  `json:"profilesCreated"`
	OwnedStarts                 int                  `json:"ownedStarts"`
	PeakSimultaneouslyVerified  int                  `json:"peakSimultaneouslyVerified"`
	AllOverlapObservedMs        int64                `json:"allOverlapObservedMs"`
	PeersAfterIndependentStopMs int64                `json:"peersAfterIndependentStopMs"`
	RequiredAtAdmission         concurrencyNeed      `json:"requiredAtAdmission"`
	Admission                   concurrencyCapacity  `json:"admission"`
	CapacityBlockReason         string               `json:"capacityBlockReason,omitempty"`
	BlockedCapacity             *concurrencyCapacity `json:"blockedCapacity,omitempty"`
	BlockedRequirement          *concurrencyNeed     `json:"blockedRequirement,omitempty"`
	CPUTicksPerSecond           uint64               `json:"cpuTicksPerSecond"`
	Resources                   concurrencyPeak      `json:"resources"`
	Phases                      []sharedPhase        `json:"phases"`
	FailurePhase                string               `json:"failurePhase,omitempty"`
}

func distinctConcurrency(expected []processes.Status, lookup func(string) (processes.Status, bool)) error {
	ids := map[string]bool{}
	pids := map[int]bool{}
	for _, want := range expected {
		have, ok := lookup(want.ProfileID)
		if !ok || !sharedRunning(want) || !sharedRunning(have) || !sharedSameInstance(want, have) || ids[have.ProfileID] || pids[have.PID] {
			return errSharedLifecycle
		}
		ids[have.ProfileID] = true
		pids[have.PID] = true
	}
	return nil
}

type concurrencySampler struct {
	r         *concurrencyReceipt
	session   *concurrencySession
	birth     map[string]uint64
	lastTicks map[string]uint64
	lastCPU   time.Time
}

var errConcurrentCapacityBlocked = errors.New("concurrency capacity blocked")

func (s *concurrencySampler) capacity(remaining int, admission bool) error {
	h, e := readConcurrencyCapacity(os.Getenv("OB_SHARED_PRIVATE_RUNTIME"))
	n, ne := concurrencyRequirements(s.r.RequestedProfiles, remaining)
	if ne != nil {
		return ne
	}
	if admission {
		s.r.Admission = h
		s.r.RequiredAtAdmission = n
	}
	reason := concurrencyCapacityReason(h, n)
	if e != nil {
		reason = "capacity_unverified"
	}
	if reason != "" {
		s.r.CapacityBlockReason = reason
		s.r.BlockedCapacity = &h
		s.r.BlockedRequirement = &n
		return errConcurrentCapacityBlocked
	}
	p := &s.r.Resources
	p.Samples++
	p.PeakHostMemoryUsed = max(p.PeakHostMemoryUsed, h.HostMemoryTotal-h.HostMemoryAvailable)
	if h.CgroupMemoryCurrentObserved {
		p.PeakCgroupMemoryObserved = true
		p.PeakCgroupMemoryCurrent = max(p.PeakCgroupMemoryCurrent, h.CgroupMemoryCurrent)
	}
	p.PeakHostTasks = max(p.PeakHostTasks, h.HostTasks)
	if h.CgroupTasksCurrentObserved {
		p.PeakCgroupTasksObserved = true
		p.PeakCgroupTasksCurrent = max(p.PeakCgroupTasksCurrent, h.CgroupTasksCurrent)
	}
	if p.Samples == 1 {
		p.MinimumPrivateDiskAvailable = h.PrivateDiskAvailable
	} else {
		p.MinimumPrivateDiskAvailable = min(p.MinimumPrivateDiskAvailable, h.PrivateDiskAvailable)
	}
	return nil
}
func (s *concurrencySampler) observe(ctx context.Context, expected []processes.Status, remaining int) error {
	if e := ctx.Err(); e != nil {
		return e
	}
	if e := s.session.base.Guard(ctx); e != nil {
		return e
	}
	if e := s.capacity(remaining, false); e != nil {
		return e
	}
	if e := distinctConcurrency(expected, s.session.base.manager.Status); e != nil {
		return e
	}
	var rss, delta uint64
	ticks := map[string]uint64{}
	for _, st := range expected {
		sample, e := readSoakProcSample(st.PID)
		if e != nil {
			return e
		}
		if birth, ok := s.birth[st.ProfileID]; ok && birth != sample.StartTicks {
			return errSharedLifecycle
		}
		s.birth[st.ProfileID] = sample.StartTicks
		rss += sample.RSSBytes
		ticks[st.ProfileID] = sample.CPUTicks
		if prev, ok := s.lastTicks[st.ProfileID]; ok {
			if sample.CPUTicks < prev {
				return errSharedLifecycle
			}
			delta += sample.CPUTicks - prev
		}
	}
	p := &s.r.Resources
	p.PeakAggregateLeaderRSS = max(p.PeakAggregateLeaderRSS, rss)
	now := time.Now()
	if elapsed := now.Sub(s.lastCPU); !s.lastCPU.IsZero() && elapsed >= 200*time.Millisecond && s.r.CPUTicksPerSecond > 0 && len(expected) > 0 {
		milli := uint64(float64(delta) * 1000 / (float64(s.r.CPUTicksPerSecond) * elapsed.Seconds()))
		p.PeakLeaderCPUMilliCores = max(p.PeakLeaderCPUMilliCores, milli)
		p.LeaderCPUSamples++
	}
	s.lastCPU = now
	s.lastTicks = ticks
	if e := distinctConcurrency(expected, s.session.base.manager.Status); e != nil {
		return e
	}
	s.r.PeakSimultaneouslyVerified = max(s.r.PeakSimultaneouslyVerified, len(expected))
	return nil
}
func (s *concurrencySampler) window(ctx context.Context, expected []processes.Status, d time.Duration) (int64, error) {
	if len(expected) == 0 {
		return 0, errSharedLifecycle
	}
	if e := s.observe(ctx, expected, 0); e != nil {
		return 0, e
	}
	start, last := time.Now(), time.Now()
	for {
		timer := time.NewTimer(250 * time.Millisecond)
		select {
		case <-ctx.Done():
			timer.Stop()
			return time.Since(start).Milliseconds(), ctx.Err()
		case <-timer.C:
		}
		if e := s.observe(ctx, expected, 0); e != nil {
			return time.Since(start).Milliseconds(), e
		}
		now := time.Now()
		if gap := now.Sub(last); gap <= 0 || gap > 3*time.Second {
			return now.Sub(start).Milliseconds(), errSharedLifecycle
		}
		last = now
		if now.Sub(start) >= d {
			return now.Sub(start).Milliseconds(), nil
		}
	}
}

func TestLiveSharedGenerationConcurrency5(t *testing.T)  { nativeConcurrentTier(t, 5) }
func TestLiveSharedGenerationConcurrency10(t *testing.T) { nativeConcurrentTier(t, 10) }
func TestLiveSharedGenerationConcurrency20(t *testing.T) { nativeConcurrentTier(t, 20) }
func nativeConcurrentTier(t *testing.T, tier int) {
	t.Helper()
	if os.Getenv("OPENBROWSER_SHARED_GEN_RUNTIME") != "1" {
		t.Skip("opt-in isolated native concurrency")
	}
	if os.Getenv("OPENBROWSER_SHARED_GEN_PREPARE") != "" || os.Getenv("OPENBROWSER_SHARED_GEN_ALLOW_PINNED_BETA") != "1" || kernels.HostPlatform() != sharedPlatform {
		t.Fatal("concurrent runtime prerequisites not proven")
	}
	root, reportDir, e := sharedWorkspace()
	if e != nil {
		t.Fatal("concurrent runtime root not verified")
	}
	identity, e := sharedBinaryIdentity()
	if e != nil {
		t.Fatal("exact test binary identity not verified")
	}
	name := fmt.Sprintf("concurrency-%d-runtime.json", tier)
	r := concurrencyReceipt{Schema: "ob-camoucat-concurrency-runtime-v1", Status: "incomplete", Identity: identity, RequestedProfiles: tier, Phases: []sharedPhase{}}
	if e = writeSharedJSON(reportDir, name, r, true); e != nil {
		t.Fatal("cannot initialize sanitized concurrency receipt")
	}
	session := &concurrencySession{base: sharedNativeSession{prepared: root, identity: identity}}
	sampler := &concurrencySampler{r: &r, session: session, birth: map[string]uint64{}, lastTicks: map[string]uint64{}}
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Minute)
	defer cancel()
	run := func(namePhase string, fn func() error) error {
		now := time.Now()
		e := fn()
		r.Phases = append(r.Phases, sharedPhase{namePhase, e == nil, time.Since(now).Milliseconds()})
		if e != nil && r.FailurePhase == "" {
			r.FailurePhase = namePhase
		}
		return errors.Join(e, writeSharedJSON(reportDir, name, r, false))
	}
	mainErr := func() error {
		if e := run("isolation_preflight", func() error { return session.base.Guard(ctx) }); e != nil {
			return e
		}
		if e := run("capacity_admission", func() error { return sampler.capacity(tier, true) }); e != nil {
			return e
		}
		if e := run("artifact_and_profiles_verified", func() error {
			ticks, e := soakTickRate(ctx)
			if e != nil {
				return e
			}
			r.CPUTicksPerSecond = ticks
			e = session.Prepare(ctx, tier)
			r.ProfilesCreated = len(session.rows)
			return e
		}); e != nil {
			return e
		}
		states := []processes.Status{}
		if e := run("owned_profiles_started", func() error {
			for i := 0; i < tier; i++ {
				if e := sampler.observe(ctx, states, tier-i); e != nil {
					return e
				}
				st, e := session.start(ctx, i)
				if e != nil {
					return e
				}
				if !sharedRunning(st) || st.ProfileID != session.rows[i].ID {
					return errSharedLifecycle
				}
				r.OwnedStarts++
				states = append(states, st)
				if e = sampler.observe(ctx, states, tier-i-1); e != nil {
					return e
				}
			}
			return nil
		}); e != nil {
			return e
		}
		if e := run("all_simultaneously_live", func() error {
			var e error
			r.AllOverlapObservedMs, e = sampler.window(ctx, states, 7*time.Second)
			return e
		}); e != nil {
			return e
		}
		if e := run("all_distinct_active_directory_leases", func() error {
			for i := range states {
				if e := session.active(i); e != nil {
					return e
				}
			}
			return sampler.observe(ctx, states, 0)
		}); e != nil {
			return e
		}
		if e := run("independent_first_stop", func() error { return session.stop(ctx, 0, states[0]) }); e != nil {
			return e
		}
		if e := run("peers_unaffected", func() error {
			var e error
			r.PeersAfterIndependentStopMs, e = sampler.window(ctx, states[1:], 2*time.Second)
			return e
		}); e != nil {
			return e
		}
		if e := run("remaining_owned_profiles_stopped", func() error {
			for i := 1; i < len(states); i++ {
				if e := session.stop(ctx, i, states[i]); e != nil {
					return e
				}
			}
			return nil
		}); e != nil {
			return e
		}
		return run("kernel_tree_and_profile_pins_unchanged", func() error { return session.final(ctx) })
	}()
	cleanup, finish := context.WithTimeout(context.Background(), 45*time.Second)
	defer finish()
	cleanupErr := errors.Join(run("owned_shutdown", func() error { return session.base.Shutdown(cleanup) }),
		run("isolation_postflight", func() error { return session.base.Guard(cleanup) }),
		run("profile_store_closed", session.base.Close))
	if mainErr == nil && cleanupErr == nil && r.OwnedStarts == tier && r.ProfilesCreated == tier && r.PeakSimultaneouslyVerified == tier &&
		r.AllOverlapObservedMs >= 7000 && r.PeersAfterIndependentStopMs >= 2000 && r.Resources.PeakAggregateLeaderRSS > 0 && r.Resources.LeaderCPUSamples > 0 {
		r.Status = "passed"
	} else if errors.Is(mainErr, errConcurrentCapacityBlocked) && cleanupErr == nil && r.CapacityBlockReason != "" {
		r.Status = "capacity_blocked"
	}
	if e = writeSharedJSON(reportDir, name, r, false); e != nil {
		t.Fatal("could not save sanitized concurrency report")
	}
	if r.Status != "passed" {
		t.Fatalf("requested %d distinct owned environments: %s, starts=%d, verified peak=%d, phase=%s", tier, r.Status, r.OwnedStarts, r.PeakSimultaneouslyVerified, r.FailurePhase)
	}
	t.Logf("native Camoucat concurrency %d: %d owned profiles simultaneously observed for %d ms; other %d unchanged after independent stop for %d ms", tier, r.PeakSimultaneouslyVerified, r.AllOverlapObservedMs, tier-1, r.PeersAfterIndependentStopMs)
}

func TestSharedGenerationConcurrencyAdmissionAndDistinct(t *testing.T) {
	n, e := concurrencyRequirements(5, 5)
	if e != nil {
		t.Fatal(e)
	}
	h := concurrencyCapacity{CgroupV2Verified: true, MemoryHeadroom: n.Memory, PrivateDiskAvailable: n.Disk, TaskHeadroom: n.Tasks, CPUMilliCores: n.CPUMilliCores}
	if concurrencyCapacityReason(h, n) != "" {
		t.Fatal("exact admissible bounds refused")
	}
	for _, tier := range []int{10, 20} {
		need, e := concurrencyRequirements(tier, tier)
		if e != nil || concurrencyCapacityReason(h, need) == "" {
			t.Fatal("larger tier incorrectly admitted", tier)
		}
	}
	h.CgroupV2Verified = false
	if concurrencyCapacityReason(h, n) != "capacity_unverified" {
		t.Fatal("missing cgroup evidence accepted")
	}
	if _, e = concurrencyRequirements(2, 2); e == nil {
		t.Fatal("unsupported smaller tier accepted")
	}
	states := []processes.Status{}
	for i := 0; i < 5; i++ {
		states = append(states, processes.Status{ProfileID: fmt.Sprint(i), PID: 100 + i, Family: processes.Firefox, State: processes.Running, StartedAt: time.Unix(100, 0)})
	}
	observations := append([]processes.Status(nil), states...)
	lookup := func(id string) (processes.Status, bool) {
		for _, st := range observations {
			if st.ProfileID == id {
				return st, true
			}
		}
		return processes.Status{}, false
	}
	if e = distinctConcurrency(states, lookup); e != nil {
		t.Fatal(e)
	}
	observations[2].PID = observations[0].PID
	if e = distinctConcurrency(states, lookup); e == nil {
		t.Fatal("same PID accepted")
	}
	observations[2] = states[2]
	observations[4].StartedAt = observations[4].StartedAt.Add(time.Second)
	if e = distinctConcurrency(states, lookup); e == nil {
		t.Fatal("replaced peer accepted")
	}
	observations[4] = states[4]
	observations[0].State = processes.Exited
	if e = distinctConcurrency(states, lookup); e == nil {
		t.Fatal("nonoverlap accepted")
	}
	if e = distinctConcurrency(states[1:], lookup); e != nil {
		t.Fatal("independent peers not recognized", e)
	}
}
