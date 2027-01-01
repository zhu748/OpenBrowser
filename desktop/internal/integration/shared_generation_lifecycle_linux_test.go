//go:build linux && amd64

package integration_test

import (
	"context"
	"errors"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
)

type sharedLabel int

const (
	sharedA sharedLabel = iota
	sharedB
)

type sharedTiming struct{ both, peer, poll time.Duration }

var sharedNativeTiming = sharedTiming{both: 7 * time.Second, peer: 2 * time.Second, poll: 250 * time.Millisecond}

type sharedPhase struct {
	Name       string `json:"name"`
	Passed     bool   `json:"passed"`
	DurationMs int64  `json:"durationMs"`
}

var sharedLifecyclePhases = []string{
	"isolation_preflight", "artifact_and_profiles_verified",
	"start_a", "start_b", "initial_distinct_owned_processes", "initial_both_live",
	"initial_browser_directory_entries", "initial_active_leases",
	"stop_a", "a_stopped_lease_verified", "b_unaffected_by_a_stop",
	"restart_a_same_pin_and_directory", "restart_distinct_owned_processes", "restart_both_live",
	"restart_browser_directory_entries", "restart_active_leases",
	"stop_b", "b_stopped_lease_verified", "a_unaffected_by_b_stop",
	"stop_a_final", "both_stopped_leases_verified", "kernel_tree_and_profile_pins_unchanged",
	"owned_shutdown", "isolation_postflight", "profile_store_closed",
}

var errSharedLifecycle = errors.New("shared-generation lifecycle evidence incomplete")

// The real adapter resolves two trusted persisted rows. These narrow methods
// are also usable by pure synthetic contract tests; no renderer, browser
// automation, arbitrary arguments or generic process command is exposed.
type sharedLifecycleOps interface {
	Guard(context.Context) error
	Prepare(context.Context) error
	Start(context.Context, sharedLabel) (processes.Status, error)
	Status(sharedLabel) (processes.Status, bool)
	Stop(context.Context, sharedLabel) error
	ActiveLease(sharedLabel) error
	StoppedLease(sharedLabel) error
	HasBrowserEntries(sharedLabel) error
	VerifyFinal(context.Context) error
	Shutdown(context.Context) error
	Close() error
}

func sharedRunning(st processes.Status) bool {
	return st.PID > 0 && st.ProfileID != "" && st.Family == processes.Firefox &&
		st.State == processes.Running && !st.StartedAt.IsZero() && !st.CleanupUnconfirmed
}
func sharedSameInstance(expected, observed processes.Status) bool {
	return expected.ProfileID == observed.ProfileID && expected.PID == observed.PID &&
		expected.StartedAt.Equal(observed.StartedAt) && expected.Family == observed.Family
}
func sharedDistinct(a, b processes.Status) error {
	if !sharedRunning(a) || !sharedRunning(b) || a.PID == b.PID || a.ProfileID == b.ProfileID {
		return errSharedLifecycle
	}
	return nil
}
func sharedExited(expected, observed processes.Status) bool {
	// A successful normal Stop API establishes owned cleanup, not whether
	// the browser exited before the supervisor's bounded force fallback.
	return sharedSameInstance(expected, observed) && observed.State == processes.Exited && !observed.CleanupUnconfirmed &&
		!observed.EndedAt.IsZero() && !observed.EndedAt.Before(expected.StartedAt)
}

type sharedExpected struct {
	label    sharedLabel
	instance processes.Status
}

func observeShared(ctx context.Context, ops sharedLifecycleOps, duration, poll time.Duration, expected ...sharedExpected) error {
	check := func() error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := ops.Guard(ctx); err != nil {
			return err
		}
		for _, want := range expected {
			have, ok := ops.Status(want.label)
			if !ok || !sharedRunning(have) || !sharedSameInstance(want.instance, have) {
				return errSharedLifecycle
			}
		}
		return nil
	}
	if duration <= 0 || poll <= 0 || len(expected) == 0 || len(expected) > 2 {
		return errSharedLifecycle
	}
	if err := check(); err != nil {
		return err
	}
	start := time.Now()
	ticker := time.NewTicker(poll)
	defer ticker.Stop()
	timer := time.NewTimer(duration)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-timer.C:
			// Always check the endpoint, not merely the last preceding poll.
			if time.Since(start) < duration {
				return errSharedLifecycle
			}
			return check()
		case <-ticker.C:
			if err := check(); err != nil {
				return err
			}
		}
	}
}

func runSharedLifecycle(ctx context.Context, ops sharedLifecycleOps, timing sharedTiming, record func(sharedPhase) error) (err error) {
	run := func(name string, action func() error) error {
		start := time.Now()
		e := action()
		e = errors.Join(e, record(sharedPhase{Name: name, Passed: e == nil, DurationMs: time.Since(start).Milliseconds()}))
		if e != nil {
			return errSharedLifecycle
		}
		return nil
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
	// Always finish the owned manager with an independent cleanup deadline,
	// even if the main context expired or namespace guard failed. Never
	// inspect or signal a guessed process and never remove a recovery marker.
	defer func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 25*time.Second)
		defer cancel()
		shutdownErr := run("owned_shutdown", func() error { return ops.Shutdown(cleanup) })
		postErr := run("isolation_postflight", func() error { return ops.Guard(cleanup) })
		closeErr := run("profile_store_closed", ops.Close)
		err = errors.Join(err, shutdownErr, postErr, closeErr)
	}()
	if err = run("isolation_preflight", func() error { return ops.Guard(ctx) }); err != nil {
		return err
	}
	if err = phase("artifact_and_profiles_verified", func() error { return ops.Prepare(ctx) }); err != nil {
		return err
	}
	var a, b, restarted processes.Status
	if err = phase("start_a", func() error {
		var e error
		a, e = ops.Start(ctx, sharedA)
		if e == nil && !sharedRunning(a) {
			return errSharedLifecycle
		}
		return e
	}); err != nil {
		return err
	}
	if err = phase("start_b", func() error {
		var e error
		b, e = ops.Start(ctx, sharedB)
		if e == nil && !sharedRunning(b) {
			return errSharedLifecycle
		}
		return e
	}); err != nil {
		return err
	}
	if err = phase("initial_distinct_owned_processes", func() error { return sharedDistinct(a, b) }); err != nil {
		return err
	}
	if err = phase("initial_both_live", func() error {
		return observeShared(ctx, ops, timing.both, timing.poll, sharedExpected{sharedA, a}, sharedExpected{sharedB, b})
	}); err != nil {
		return err
	}
	if err = phase("initial_browser_directory_entries", func() error { return errors.Join(ops.HasBrowserEntries(sharedA), ops.HasBrowserEntries(sharedB)) }); err != nil {
		return err
	}
	if err = phase("initial_active_leases", func() error { return errors.Join(ops.ActiveLease(sharedA), ops.ActiveLease(sharedB)) }); err != nil {
		return err
	}
	stop := func(label sharedLabel, expected processes.Status) error {
		before, ok := ops.Status(label)
		if !ok || !sharedRunning(before) || !sharedSameInstance(expected, before) {
			return errSharedLifecycle
		}
		c, cancel := context.WithTimeout(ctx, 20*time.Second)
		defer cancel()
		if e := ops.Stop(c, label); e != nil {
			return e
		}
		after, ok := ops.Status(label)
		if !ok || !sharedExited(expected, after) {
			return errSharedLifecycle
		}
		return nil
	}
	if err = phase("stop_a", func() error { return stop(sharedA, a) }); err != nil {
		return err
	}
	if err = phase("a_stopped_lease_verified", func() error { return ops.StoppedLease(sharedA) }); err != nil {
		return err
	}
	if err = phase("b_unaffected_by_a_stop", func() error { return observeShared(ctx, ops, timing.peer, timing.poll, sharedExpected{sharedB, b}) }); err != nil {
		return err
	}
	if err = phase("restart_a_same_pin_and_directory", func() error {
		var e error
		restarted, e = ops.Start(ctx, sharedA)
		if e != nil {
			return e
		}
		if !sharedRunning(restarted) || restarted.ProfileID != a.ProfileID || !restarted.StartedAt.After(a.StartedAt) {
			return errSharedLifecycle
		}
		// A dead earlier numeric PID may legitimately be reused; ownership is
		// the actual new start receipt, not an assertion that PIDs never repeat.
		return nil
	}); err != nil {
		return err
	}
	if err = phase("restart_distinct_owned_processes", func() error { return sharedDistinct(restarted, b) }); err != nil {
		return err
	}
	if err = phase("restart_both_live", func() error {
		return observeShared(ctx, ops, timing.both, timing.poll, sharedExpected{sharedA, restarted}, sharedExpected{sharedB, b})
	}); err != nil {
		return err
	}
	if err = phase("restart_browser_directory_entries", func() error { return errors.Join(ops.HasBrowserEntries(sharedA), ops.HasBrowserEntries(sharedB)) }); err != nil {
		return err
	}
	if err = phase("restart_active_leases", func() error { return errors.Join(ops.ActiveLease(sharedA), ops.ActiveLease(sharedB)) }); err != nil {
		return err
	}
	if err = phase("stop_b", func() error { return stop(sharedB, b) }); err != nil {
		return err
	}
	if err = phase("b_stopped_lease_verified", func() error { return ops.StoppedLease(sharedB) }); err != nil {
		return err
	}
	if err = phase("a_unaffected_by_b_stop", func() error {
		return observeShared(ctx, ops, timing.peer, timing.poll, sharedExpected{sharedA, restarted})
	}); err != nil {
		return err
	}
	if err = phase("stop_a_final", func() error { return stop(sharedA, restarted) }); err != nil {
		return err
	}
	if err = phase("both_stopped_leases_verified", func() error { return errors.Join(ops.StoppedLease(sharedA), ops.StoppedLease(sharedB)) }); err != nil {
		return err
	}
	return phase("kernel_tree_and_profile_pins_unchanged", func() error { return ops.VerifyFinal(ctx) })
}

func completeSharedPhases(phases []sharedPhase) bool {
	if len(phases) != len(sharedLifecyclePhases) {
		return false
	}
	for i, phase := range phases {
		if phase.Name != sharedLifecyclePhases[i] || !phase.Passed || phase.DurationMs < 0 {
			return false
		}
	}
	return true
}
