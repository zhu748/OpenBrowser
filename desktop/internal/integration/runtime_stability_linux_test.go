//go:build linux && amd64

package integration_test

import (
	"context"
	"errors"
	"os"
	"testing"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
)

const (
	repeatCycles     = 50
	repeatSoloCycles = 10
	repeatSchema     = "ob-camoucat-repeat-runtime-v1"
	repeatReportName = "repeat-runtime.json"
)

type repeatCycle struct {
	Number     int    `json:"number"`
	WithPeer   bool   `json:"withPeer"`
	Passed     bool   `json:"passed"`
	Stage      string `json:"stage"`
	DurationMs int64  `json:"durationMs"`
}

type repeatReport struct {
	Schema              string             `json:"schema"`
	Status              string             `json:"status"`
	Identity            sharedIdentity     `json:"identity"`
	RequestedCycles     int                `json:"requestedCycles"`
	RequestedSoloCycles int                `json:"requestedSoloCycles"`
	CompletedCycles     int                `json:"completedCycles"`
	Phases              []sharedPhase      `json:"phases"`
	Cycles              []repeatCycle      `json:"cycles"`
	FailureStage        string             `json:"failureStage,omitempty"`
	Diagnostics         []sharedDiagnostic `json:"diagnostics,omitempty"`
}

var repeatPhases = []string{
	"isolation_preflight", "artifact_and_profiles_verified",
	"peer_started", "peer_stopped",
	"kernel_tree_and_profile_pins_unchanged",
	"owned_shutdown", "isolation_postflight", "profile_store_closed",
}

// Guarded repeated lifecycle of the same persisted synthetic profile. The
// first ten runs are solo, while the final forty have one exact peer present.
// A failed start/stop/capacity/lease/pin/isolation observation ends the test;
// no retries or unsafe cleanup are counted as completed cycles.
func runRepeatLifecycle(ctx context.Context, ops sharedLifecycleOps, timing sharedTiming,
	recordPhase func(sharedPhase) error, recordCycle func(repeatCycle) error) (err error) {
	run := func(name string, action func() error) error {
		start := time.Now()
		e := action()
		return errors.Join(e, recordPhase(sharedPhase{name, e == nil, time.Since(start).Milliseconds()}))
	}
	phase := func(name string, action func() error) error {
		return run(name, func() error {
			if e := ctx.Err(); e != nil {
				return e
			}
			if e := ops.Guard(ctx); e != nil {
				return e
			}
			return action()
		})
	}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 25*time.Second)
		defer cancel()
		err = errors.Join(err,
			run("owned_shutdown", func() error { return ops.Shutdown(cleanup) }),
			run("isolation_postflight", func() error { return ops.Guard(cleanup) }),
			run("profile_store_closed", ops.Close))
	}()
	if err = run("isolation_preflight", func() error { return ops.Guard(ctx) }); err != nil {
		return err
	}
	if err = phase("artifact_and_profiles_verified", func() error { return ops.Prepare(ctx) }); err != nil {
		return err
	}
	stop := func(label sharedLabel, expected processes.Status) error {
		before, ok := ops.Status(label)
		if !ok || !sharedRunning(before) || !sharedSameInstance(expected, before) {
			return errSharedLifecycle
		}
		stopCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
		defer cancel()
		if e := ops.Stop(stopCtx, label); e != nil {
			return e
		}
		after, ok := ops.Status(label)
		if !ok || !sharedExited(expected, after) {
			return errSharedLifecycle
		}
		return ops.StoppedLease(label)
	}
	var peer, previous processes.Status
	for number := 1; number <= repeatCycles; number++ {
		withPeer := number > repeatSoloCycles
		if number == repeatSoloCycles+1 {
			err = phase("peer_started", func() error {
				var e error
				peer, e = ops.Start(ctx, sharedB)
				if e != nil {
					return e
				}
				if !sharedRunning(peer) {
					return errSharedLifecycle
				}
				if e = observeShared(ctx, ops, timing.both, timing.poll, sharedExpected{sharedB, peer}); e != nil {
					return e
				}
				return errors.Join(ops.HasBrowserEntries(sharedB), ops.ActiveLease(sharedB))
			})
			if err != nil {
				return err
			}
		}

		startTime := time.Now()
		stage := "preflight"
		var current processes.Status
		cycleErr := func() error {
			if e := ctx.Err(); e != nil {
				return e
			}
			if e := ops.Guard(ctx); e != nil {
				return e
			}
			if withPeer {
				have, ok := ops.Status(sharedB)
				if !ok || !sharedRunning(have) || !sharedSameInstance(peer, have) {
					return errSharedLifecycle
				}
			}
			stage = "start"
			var e error
			current, e = ops.Start(ctx, sharedA)
			if e != nil {
				return e
			}
			if !sharedRunning(current) || (number > 1 &&
				(current.ProfileID != previous.ProfileID || !current.StartedAt.After(previous.StartedAt))) {
				return errSharedLifecycle
			}
			// A dead PID may be reused; only a simultaneous duplicate is forbidden.
			wants := []sharedExpected{{sharedA, current}}
			if withPeer {
				if e = sharedDistinct(current, peer); e != nil {
					return e
				}
				wants = append(wants, sharedExpected{sharedB, peer})
			}
			stage = "observe"
			if e = observeShared(ctx, ops, timing.both, timing.poll, wants...); e != nil {
				return e
			}
			stage = "active_lease_and_directory"
			if e = errors.Join(ops.HasBrowserEntries(sharedA), ops.ActiveLease(sharedA)); e != nil {
				return e
			}
			if withPeer {
				if e = ops.ActiveLease(sharedB); e != nil {
					return e
				}
			}
			stage = "stop_and_stopped_lease"
			if e = ops.Guard(ctx); e != nil {
				return e
			}
			if e = stop(sharedA, current); e != nil {
				return e
			}
			if withPeer {
				stage = "peer_unchanged"
				if e = observeShared(ctx, ops, timing.peer, timing.poll, sharedExpected{sharedB, peer}); e != nil {
					return e
				}
			}
			stage = "postflight"
			if e = ops.Guard(ctx); e != nil {
				return e
			}
			stage = "completed"
			return nil
		}()
		receipt := repeatCycle{number, withPeer, cycleErr == nil, stage, time.Since(startTime).Milliseconds()}
		if err = errors.Join(cycleErr, recordCycle(receipt)); err != nil {
			return err
		}
		previous = current
	}
	if err = phase("peer_stopped", func() error { return stop(sharedB, peer) }); err != nil {
		return err
	}
	return phase("kernel_tree_and_profile_pins_unchanged", func() error { return ops.VerifyFinal(ctx) })
}

func completeRepeatReport(r repeatReport, minimum sharedTiming) bool {
	if r.Schema != repeatSchema || r.RequestedCycles != repeatCycles ||
		r.RequestedSoloCycles != repeatSoloCycles || r.CompletedCycles != repeatCycles ||
		len(r.Cycles) != repeatCycles || len(r.Phases) != len(repeatPhases) || r.FailureStage != "" {
		return false
	}
	for i, c := range r.Cycles {
		if c.Number != i+1 || c.WithPeer != (i >= repeatSoloCycles) || !c.Passed ||
			c.Stage != "completed" || c.DurationMs < minimum.both.Milliseconds() {
			return false
		}
		if c.WithPeer && c.DurationMs < (minimum.both+minimum.peer).Milliseconds() {
			return false
		}
	}
	for i, p := range r.Phases {
		if p.Name != repeatPhases[i] || !p.Passed || p.DurationMs < 0 {
			return false
		}
	}
	return true
}

// Fixed selector for a second isolated native test, not enabled by ordinary
// tests or the ordinary two-profile workflow. It never accepts launch flags,
// URLs, a profile, or an alternative binary and never performs downloads.
func TestLiveSharedGenerationRepeated(t *testing.T) {
	if os.Getenv("OPENBROWSER_SHARED_GEN_RUNTIME") != "1" {
		t.Skip("opt-in isolated repeated shared-generation lifecycle")
	}
	if os.Getenv("OPENBROWSER_SHARED_GEN_PREPARE") != "" ||
		os.Getenv("OPENBROWSER_SHARED_GEN_ALLOW_PINNED_BETA") != "1" ||
		kernels.HostPlatform() != sharedPlatform {
		t.Fatal("repeated runtime prerequisites not satisfied")
	}
	root, reportDir, err := sharedWorkspace()
	if err != nil {
		t.Fatal("disposable runtime/report directory prerequisites not satisfied")
	}
	identity, err := sharedBinaryIdentity()
	if err != nil {
		t.Fatal("exact runtime test binary identity could not be verified")
	}
	report := repeatReport{Schema: repeatSchema, Status: "incomplete", Identity: identity,
		RequestedCycles: repeatCycles, RequestedSoloCycles: repeatSoloCycles,
		Phases: []sharedPhase{}, Cycles: []repeatCycle{}}
	if err = writeSharedJSON(reportDir, repeatReportName, report, true); err != nil {
		t.Fatal("could not create sanitized repeated-runtime report")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Minute)
	defer cancel()
	session := &repeatNativeSession{sharedNativeSession: sharedNativeSession{prepared: root, identity: identity}}
	recordPhase := func(p sharedPhase) error {
		report.Phases = append(report.Phases, p)
		if !p.Passed && report.FailureStage == "" {
			report.FailureStage = p.Name
		}
		return writeSharedJSON(reportDir, repeatReportName, report, false)
	}
	recordCycle := func(c repeatCycle) error {
		report.Cycles = append(report.Cycles, c)
		if c.Passed {
			report.CompletedCycles++
		} else if report.FailureStage == "" {
			report.FailureStage = c.Stage
		}
		return writeSharedJSON(reportDir, repeatReportName, report, false)
	}
	err = runRepeatLifecycle(ctx, session, sharedNativeTiming, recordPhase, recordCycle)
	report.Diagnostics = session.diagnostics()
	if err == nil && completeRepeatReport(report, sharedNativeTiming) {
		report.Status = "succeeded"
	}
	if err = writeSharedJSON(reportDir, repeatReportName, report, false); err != nil {
		t.Fatal("sanitized repeated-runtime report update failed")
	}
	if report.Status != "succeeded" {
		t.Fatalf("isolated repeated lifecycle incomplete: %d/%d completed cycles, stage %s", report.CompletedCycles, repeatCycles, report.FailureStage)
	}
	t.Logf("%d actual same-profile native cycles passed (%d solo, %d with one peer); owned cleanup and unchanged exact pins/tree verified", repeatCycles, repeatSoloCycles, repeatCycles-repeatSoloCycles)
}

// Reuse every exact artifact/profile check of the existing native harness.
// A private temporary filesystem capacity gate is rechecked before each
// actual launch, without changing the browser’s ordinary sandbox.
type repeatNativeSession struct{ sharedNativeSession }

func (s *repeatNativeSession) Start(ctx context.Context, label sharedLabel) (processes.Status, error) {
	if err := sharedDiskAtLeast(os.Getenv("OB_SHARED_PRIVATE_RUNTIME"), 512<<20); err != nil {
		return processes.Status{}, err
	}
	return s.sharedNativeSession.Start(ctx, label)
}

func executeRepeatFake(t *testing.T, ops sharedLifecycleOps) (repeatReport, error) {
	t.Helper()
	timing := sharedTiming{both: time.Millisecond, peer: time.Millisecond, poll: time.Millisecond}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	r := repeatReport{Schema: repeatSchema, RequestedCycles: repeatCycles,
		RequestedSoloCycles: repeatSoloCycles}
	err := runRepeatLifecycle(ctx, ops, timing, func(p sharedPhase) error {
		r.Phases = append(r.Phases, p)
		if !p.Passed && r.FailureStage == "" {
			r.FailureStage = p.Name
		}
		return nil
	}, func(c repeatCycle) error {
		r.Cycles = append(r.Cycles, c)
		if c.Passed {
			r.CompletedCycles++
		} else if r.FailureStage == "" {
			r.FailureStage = c.Stage
		}
		return nil
	})
	return r, err
}

func TestSharedGenerationRepeatedCountsExactCyclesAndPeer(t *testing.T) {
	f := &fakeSharedLifecycle{}
	r, err := executeRepeatFake(t, f)
	minimum := sharedTiming{both: time.Millisecond, peer: time.Millisecond}
	if err != nil || !completeRepeatReport(r, minimum) {
		t.Fatalf("repeated synthetic contract failed: %v, %d cycles", err, r.CompletedCycles)
	}
	if len(f.starts) != repeatCycles+1 || len(f.stops) != repeatCycles+1 ||
		f.starts[repeatSoloCycles] != sharedB || f.stops[repeatCycles] != sharedB ||
		f.peak != 2 || f.shutdowns != 1 || f.closes != 1 {
		t.Fatal("incorrect cycle sequence or cleanup")
	}
	for i, label := range f.starts {
		if i != repeatSoloCycles && label != sharedA {
			t.Fatalf("unexpected start at %d", i)
		}
	}
	for i := 0; i < repeatCycles; i++ {
		if f.stops[i] != sharedA {
			t.Fatalf("unexpected stop at %d", i)
		}
	}
	// A forged count or missing/duplicate/too-short cycle cannot certify the run.
	for _, mutate := range []func(*repeatReport){
		func(r *repeatReport) { r.CompletedCycles-- },
		func(r *repeatReport) { r.Cycles = r.Cycles[:repeatCycles-1] },
		func(r *repeatReport) { r.Cycles[12].Number = 12 },
		func(r *repeatReport) { r.Cycles[12].WithPeer = false },
		func(r *repeatReport) { r.Cycles[12].DurationMs = 0 },
		func(r *repeatReport) { r.Phases[0].Passed = false },
		func(r *repeatReport) { r.FailureStage = "stop_and_stopped_lease" },
	} {
		changed := r
		changed.Cycles = append([]repeatCycle(nil), r.Cycles...)
		changed.Phases = append([]sharedPhase(nil), r.Phases...)
		mutate(&changed)
		if completeRepeatReport(changed, minimum) {
			t.Fatal("incomplete synthetic report accepted")
		}
	}
}

type repeatFaultOps struct {
	fakeSharedLifecycle
	fault   string
	aStarts int
}

func (f *repeatFaultOps) Start(ctx context.Context, label sharedLabel) (processes.Status, error) {
	if label == sharedA {
		f.aStarts++
		if f.aStarts == 27 && f.fault == "late_start" {
			return processes.Status{}, errSharedLifecycle
		}
	}
	return f.fakeSharedLifecycle.Start(ctx, label)
}
func (f *repeatFaultOps) Stop(ctx context.Context, label sharedLabel) error {
	if err := f.fakeSharedLifecycle.Stop(ctx, label); err != nil {
		return err
	}
	if label == sharedA && f.aStarts == 27 {
		switch f.fault {
		case "late_cleanup":
			f.states[sharedA].CleanupUnconfirmed = true
		case "late_peer_replaced":
			f.states[sharedB].StartedAt = f.states[sharedB].StartedAt.Add(time.Second)
		}
	}
	return nil
}
func TestSharedGenerationRepeatedFailsClosedOnLateFault(t *testing.T) {
	for _, fault := range []string{"late_start", "late_cleanup", "late_peer_replaced"} {
		t.Run(fault, func(t *testing.T) {
			f := &repeatFaultOps{fault: fault}
			r, err := executeRepeatFake(t, f)
			if err == nil || r.CompletedCycles != 26 || len(r.Cycles) != 27 || r.Cycles[26].Passed ||
				r.FailureStage == "" || f.aStarts != 27 || f.shutdowns != 1 || f.closes != 1 {
				t.Fatalf("late fault retried or certified: err=%v, completed=%d, attempts=%d", err, r.CompletedCycles, f.aStarts)
			}
		})
	}
}
