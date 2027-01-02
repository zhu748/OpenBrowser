package processes

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// Only the copy inside each test's isolated kernel root takes the helper
// path. Helpers have a hard lifetime cap even if the test runner is killed.
func TestMain(m *testing.M) {
	if RunWatchdogIfRequested() {
		os.Exit(0)
	}
	if len(os.Args) == 6 && os.Args[1] == "--openbrowser-test-crash-host" {
		os.Exit(crashHostFixture(os.Args[2:]))
	}
	if strings.HasPrefix(filepath.Base(os.Args[0]), "test-browser") {
		os.Exit(fixture(os.Args[1:]))
	}
	os.Exit(m.Run())
}

func fixture(args []string) int {
	if len(args) == 2 && args[0] == "helper-child" {
		dir := args[1]
		f, err := os.OpenFile(filepath.Join(dir, "helper.lease"), os.O_CREATE|os.O_RDWR, 0600)
		if err != nil {
			return 21
		}
		defer f.Close()
		if err := lockFile(f); err != nil {
			return 22
		}
		if err := os.WriteFile(filepath.Join(dir, "helper.ready"), nil, 0600); err != nil {
			return 23
		}
		time.Sleep(30 * time.Second)
		return 0
	}
	// The optional, fixed launch target is not part of profile-path parsing.
	// Keep the original arguments below so the test can assert exact delivery.
	originalArgs := args
	if len(args) > 1 && args[len(args)-1] == "about:blank" {
		args = args[:len(args)-1]
	}
	var dir string
	if len(args) == 1 && strings.HasPrefix(args[0], "--user-data-dir=") {
		dir = strings.TrimPrefix(args[0], "--user-data-dir=")
	}
	wantFirefox := 3
	if runtime.GOOS == "windows" {
		wantFirefox = 4
	}
	if len(args) == wantFirefox && args[0] == "--no-remote" && args[1] == "--profile" && (wantFirefox == 3 || args[3] == "-wait-for-browser") {
		dir = args[2]
	}
	if dir == "" {
		return 11
	}
	content, _ := json.Marshal(originalArgs)
	if err := os.WriteFile(filepath.Join(dir, "args.json"), content, 0600); err != nil {
		return 12
	}
	mode, _ := os.ReadFile(filepath.Join(dir, "mode"))
	if runtime.GOOS == "linux" && (string(mode) == "cwd-empty-child" || string(mode) == "cwd-retain-file") {
		// Synthetic only: prove cwd was an empty, distinct child of this
		// owned profile. Mimic the actual observed single empty relative
		// directory, or deliberately leave a regular file for recovery.
		cwd, e := os.Readlink("/proc/self/cwd")
		if e != nil || filepath.Dir(cwd) != dir || !strings.HasPrefix(filepath.Base(cwd), ".openbrowser-supervisor-work-") {
			return 61
		}
		info, e := os.Stat(".")
		if e != nil || info.Mode().Perm() != 0700 {
			return 62
		}
		entries, e := os.ReadDir(".")
		if e != nil || len(entries) != 0 {
			return 63
		}
		if os.Getenv("PWD") != cwd {
			return 64
		}
		if string(mode) == "cwd-empty-child" {
			if e = os.Mkdir("relative-empty", 0755); e != nil {
				return 65
			}
		} else if e = os.WriteFile("retain", []byte("synthetic residue"), 0600); e != nil {
			return 66
		}
		if e = os.WriteFile(filepath.Join(dir, "cwd.fixture"), []byte(cwd), 0600); e != nil {
			return 67
		}
	}
	if string(mode) == "recovery-gate" {
		f, err := os.OpenFile(filepath.Join(dir, "helper.lease"), os.O_CREATE|os.O_RDWR, 0600)
		if err != nil {
			return 27
		}
		defer f.Close()
		if err := lockFile(f); err != nil {
			return 28
		}
		if err := os.WriteFile(filepath.Join(dir, "helper.ready"), nil, 0600); err != nil {
			return 29
		}
		for deadline := time.Now().Add(30 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
			if _, err := os.Stat(filepath.Join(dir, "allow-exit")); err == nil {
				return 0
			}
		}
		return 0
	}
	if string(mode) == "heartbeat" {
		f, e := os.OpenFile(filepath.Join(dir, "heartbeat"), os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0600)
		if e != nil {
			return 25
		}
		defer f.Close()
		for deadline := time.Now().Add(30 * time.Second); time.Now().Before(deadline); time.Sleep(15 * time.Millisecond) {
			if _, e := f.Write([]byte("x")); e != nil {
				return 26
			}
		}
		return 0
	}
	if string(mode) == "ignore-term" {
		signal.Ignore(syscall.SIGTERM)
		if err := os.WriteFile(filepath.Join(dir, "ignores-term.ready"), nil, 0600); err != nil {
			return 24
		}
	}
	if string(mode) == "diagnostic-crash" {
		fmt.Fprintln(os.Stderr, "FATAL: No usable sandbox! synthetic-private=/secret/profile/key token=DO_NOT_PUBLISH https://fixture.invalid/")
		fmt.Fprintln(os.Stderr, "Failed to move to new namespace: Operation not permitted")
		return 17
	}
	if string(mode) == "crash" {
		return 17
	}
	if string(mode) == "tree" || string(mode) == "detached-leader" || string(mode) == "detached-child" {
		e, _ := os.Executable()
		c := exec.Command(e, "helper-child", dir)
		if string(mode) == "detached-child" {
			c = exec.Command("setsid", e, "helper-child", dir)
		}
		if err := c.Start(); err != nil {
			return 13
		}
		if string(mode) == "detached-leader" {
			deadline := time.Now().Add(5 * time.Second)
			for time.Now().Before(deadline) {
				if _, err := os.Stat(filepath.Join(dir, "helper.ready")); err == nil {
					break
				}
				time.Sleep(10 * time.Millisecond)
			}
			return 0
		}
		defer func() { _ = c.Process.Kill(); _ = c.Wait() }()
	}
	time.Sleep(30 * time.Second)
	return 0
}

type env struct {
	s                        *Supervisor
	k, d, exe                string
	expectRecoveryOnShutdown bool
}

// The CI test runner may be elevated on Windows. These tests run only a
// disposable synthetic copy of this test binary, never a browser. Inject the
// package-private checker solely in the test build; New/Start has no public
// way to skip the real Windows elevation gate.
func newFixtureSupervisor(k, d string) (*Supervisor, error) {
	s, err := New(k, d)
	if err != nil {
		return nil, err
	}
	s.checkBrowserHost = func(Family) error { return nil }
	s.hostBudget = nil
	return s, nil
}
func setup(t *testing.T) *env {
	t.Helper()
	root := t.TempDir()
	k, d := filepath.Join(root, "kernels"), filepath.Join(root, "profiles")
	for _, dir := range []string{k, d} {
		if err := os.Mkdir(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	exe := filepath.Join(k, "test-browser app")
	if runtime.GOOS == "windows" {
		exe += ".exe"
	}
	src, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	// A hardlink is not an independent fixture: on NTFS it points to the
	// running Go test image, so even a fixture that was never launched
	// cannot be unlinked until this test runner exits. Copy the image on
	// all platforms, so cleanup actually tests the supervised subprocesses.
	b, err := os.ReadFile(src)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(exe, b, 0700); err != nil {
		t.Fatal(err)
	}
	original, err := os.Stat(src)
	if err != nil {
		t.Fatal(err)
	}
	copied, err := os.Stat(exe)
	if err != nil {
		t.Fatal(err)
	}
	if os.SameFile(original, copied) {
		t.Fatal("fixture unexpectedly aliases running test image")
	}
	s, err := newFixtureSupervisor(k, d)
	if err != nil {
		t.Fatal(err)
	}
	s.grace = 120 * time.Millisecond
	e := &env{s: s, k: k, d: d, exe: exe}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
		defer cancel()
		err := s.Shutdown(ctx)
		if e.expectRecoveryOnShutdown {
			if !errors.Is(err, ErrRecoveryRequired) {
				t.Errorf("expected unresolved cleanup, got %v", err)
			}
		} else if err != nil {
			t.Errorf("cleanup: %v", err)
		}
	})
	return e
}
func (e *env) spec(t *testing.T, id, mode string, f Family) LaunchSpec {
	t.Helper()
	d := filepath.Join(e.d, "data "+id)
	if err := os.Mkdir(d, 0700); err != nil {
		t.Fatal(err)
	}
	if mode != "" {
		if err := os.WriteFile(filepath.Join(d, "mode"), []byte(mode), 0600); err != nil {
			t.Fatal(err)
		}
	}
	return LaunchSpec{ProfileID: id, Executable: e.exe, DataDir: d, Family: f}
}
func eventually(t *testing.T, what string, check func() bool) {
	t.Helper()
	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		if check() {
			return
		}
		time.Sleep(8 * time.Millisecond)
	}
	t.Fatalf("timed out: %s", what)
}
func TestProfileIsolationArgumentsAndLifecycle(t *testing.T) {
	e := setup(t)
	for _, f := range []Family{Chromium, Firefox} {
		spec := e.spec(t, string(f), "", f)
		events, unsub := e.s.Subscribe(8)
		st, err := e.s.Start(t.Context(), spec)
		if err != nil || st.State != Running || st.PID <= 0 {
			t.Fatalf("%+v, %v", st, err)
		}
		var argv []string
		eventually(t, "arguments", func() bool {
			b, err := os.ReadFile(filepath.Join(spec.DataDir, "args.json"))
			return err == nil && json.Unmarshal(b, &argv) == nil
		})
		dir, err := filepath.EvalSymlinks(spec.DataDir)
		if err != nil {
			t.Fatal(err)
		}
		want := []string{"--user-data-dir=" + dir}
		if f == Firefox {
			want = []string{"--no-remote", "--profile", dir}
			if runtime.GOOS == "windows" {
				want = append(want, "-wait-for-browser")
			}
		}
		if !reflect.DeepEqual(argv, want) {
			t.Fatalf("arguments: %q", argv)
		}
		if err := e.s.Stop(t.Context(), spec.ProfileID); err != nil {
			t.Fatal(err)
		}
		if err := e.s.Stop(t.Context(), spec.ProfileID); err != nil {
			t.Fatal(err)
		}
		var seq uint64
		for _, phase := range []State{Running, Stopping, Exited} {
			select {
			case ev := <-events:
				if ev.Status.State != phase || ev.Sequence <= seq {
					t.Fatalf("event: %+v", ev)
				}
				seq = ev.Sequence
			case <-time.After(2 * time.Second):
				t.Fatalf("missing event %s", phase)
			}
		}
		unsub()
		unsub()
		end, ok := e.s.Status(spec.ProfileID)
		if !ok || end.State != Exited || end.EndedAt.IsZero() {
			t.Fatalf("status: %+v", end)
		}
	}
}
func TestSingleWinnerAndCrossSupervisorLease(t *testing.T) {
	e := setup(t)
	spec := e.spec(t, "same", "", Chromium)
	var wg sync.WaitGroup
	var wins, busy atomic.Int32
	for i := 0; i < 24; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := e.s.Start(t.Context(), spec)
			if err == nil {
				wins.Add(1)
			} else if errors.Is(err, ErrBusy) {
				busy.Add(1)
			} else {
				t.Errorf("start: %v", err)
			}
		}()
	}
	wg.Wait()
	if wins.Load() != 1 || busy.Load() != 23 {
		t.Fatalf("wins=%d busy=%d", wins.Load(), busy.Load())
	}
	alias := spec
	alias.ProfileID = "other"
	if _, err := e.s.Start(t.Context(), alias); !errors.Is(err, ErrBusy) {
		t.Fatalf("alias: %v", err)
	}
	other, err := newFixtureSupervisor(e.k, e.d)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Shutdown(t.Context())
	other.grace = e.s.grace
	if _, err := other.Start(t.Context(), alias); !errors.Is(err, ErrBusy) {
		t.Fatalf("second supervisor: %v", err)
	}
	if err := e.s.Stop(t.Context(), spec.ProfileID); err != nil {
		t.Fatal(err)
	}
	if _, err := other.Start(t.Context(), alias); err != nil {
		t.Fatalf("released lease: %v", err)
	}
}

func TestCrashRecordedAndRestartAllowed(t *testing.T) {
	e := setup(t)
	spec := e.spec(t, "crash", "crash", Firefox)
	if _, err := e.s.Start(t.Context(), spec); err != nil {
		t.Fatal(err)
	}
	eventually(t, "crash is visible", func() bool {
		v, _ := e.s.Status(spec.ProfileID)
		return v.State == Failed && v.ExitCode == 17 && !v.CleanupUnconfirmed
	})
	if err := e.s.Stop(t.Context(), spec.ProfileID); err != nil {
		t.Fatalf("confirmed ordinary nonzero exit should be stoppable: %v", err)
	}
	if err := os.Remove(filepath.Join(spec.DataDir, "mode")); err != nil {
		t.Fatal(err)
	}
	if _, err := e.s.Start(t.Context(), spec); err != nil {
		t.Fatal(err)
	}
	if n := len(e.s.List()); n != 1 {
		t.Fatalf("expected one status for reused ID, got %d", n)
	}
}

func TestTreeDiesWhenLeaderStopsOrExits(t *testing.T) {
	for _, mode := range []string{"tree", "detached-leader", "detached-child"} {
		t.Run(mode, func(t *testing.T) {
			if mode == "detached-child" {
				if runtime.GOOS != "linux" {
					t.Skip("Linux watchdog subreaper")
				}
				if _, err := exec.LookPath("setsid"); err != nil {
					t.Skip("setsid fixture unavailable")
				}
			}
			e := setup(t)
			spec := e.spec(t, "family", mode, Chromium)
			if _, err := e.s.Start(t.Context(), spec); err != nil {
				t.Fatal(err)
			}
			eventually(t, "descendant is alive", func() bool { _, err := os.Stat(filepath.Join(spec.DataDir, "helper.ready")); return err == nil })
			if mode != "detached-leader" {
				if err := e.s.Stop(t.Context(), spec.ProfileID); err != nil {
					t.Fatal(err)
				}
			}
			eventually(t, "owned browser tree exited with confirmed cleanup", func() bool { st, _ := e.s.Status(spec.ProfileID); return st.State == Exited && !st.CleanupUnconfirmed })
			f, err := os.OpenFile(filepath.Join(spec.DataDir, "helper.lease"), os.O_RDWR, 0)
			if err != nil {
				t.Fatal(err)
			}
			defer f.Close()
			eventually(t, "descendant released its OS lock", func() bool { return lockFile(f) == nil })
			// The supervisor has confirmed process/group cleanup (on Windows:
			// job accounting active count zero and process/job handles closed).
			// We also independently hold the descendant's formerly exclusive
			// lease above. Only after both checks may a Windows transient image
			// sharing error be retried, with a strict timeout and hard failure.
			if err := removeFixtureImageAfterConfirmedExit(e.exe); err != nil {
				t.Fatalf("child image still in use after confirmed exit: %v", err)
			}
		})
	}
}
func TestManagedRootsAndCancellation(t *testing.T) {
	e := setup(t)
	spec := e.spec(t, "paths", "", Firefox)
	outside := t.TempDir()
	if _, err := New(e.k, e.k); err == nil {
		t.Fatal("accepted overlapping roots")
	}
	temp := spec
	temp.DataDir = outside
	if _, err := e.s.Start(t.Context(), temp); err == nil {
		t.Fatal("accepted external profile")
	}
	temp = spec
	temp.Executable = filepath.Base(spec.Executable)
	if _, err := e.s.Start(t.Context(), temp); err == nil {
		t.Fatal("accepted PATH lookup")
	}
	temp = spec
	temp.Family = "other"
	if _, err := e.s.Start(t.Context(), temp); err == nil {
		t.Fatal("accepted unknown family")
	}
	temp = spec
	temp.DataDir = e.d
	if _, err := e.s.Start(t.Context(), temp); err == nil {
		t.Fatal("accepted entire profiles root")
	}
	alias := filepath.Join(e.d, "outside")
	if err := os.Symlink(outside, alias); err == nil {
		temp = spec
		temp.DataDir = alias
		if _, err := e.s.Start(t.Context(), temp); err == nil {
			t.Fatal("accepted symlink escape")
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := e.s.Start(ctx, spec); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled admission: %v", err)
	}
	if err := e.s.Stop(t.Context(), "absent"); !errors.Is(err, ErrUnknown) {
		t.Fatalf("unknown: %v", err)
	}
}
func TestShutdownClosesAdmissionAndSlowSubscription(t *testing.T) {
	e := setup(t)
	ch, unsub := e.s.Subscribe(1)
	defer unsub()
	var last LaunchSpec
	for i := 0; i < 4; i++ {
		last = e.spec(t, fmt.Sprint(i), "", Chromium)
		if _, err := e.s.Start(t.Context(), last); err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
	defer cancel()
	if err := e.s.Shutdown(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := e.s.Start(t.Context(), last); !errors.Is(err, ErrClosed) {
		t.Fatalf("shutdown admission: %v", err)
	}
	for _, st := range e.s.List() {
		if st.State != Exited {
			t.Fatalf("%+v", st)
		}
	}
	ev, open := <-ch
	if !open || ev.Sequence < 12 || ev.Status.State != Exited {
		t.Fatalf("last event: %+v", ev)
	}
	if _, open := <-ch; open {
		t.Fatal("expected closed event channel")
	}
}

func TestCancelledStopStillCleansUnresponsiveBrowser(t *testing.T) {
	e := setup(t)
	stubborn := e.spec(t, "stubborn", "ignore-term", Chromium)
	peer := e.spec(t, "peer", "", Firefox)
	if _, err := e.s.Start(t.Context(), stubborn); err != nil {
		t.Fatal(err)
	}
	if _, err := e.s.Start(t.Context(), peer); err != nil {
		t.Fatal(err)
	}
	eventually(t, "unresponsive fixture ready", func() bool {
		_, err := os.Stat(filepath.Join(stubborn.DataDir, "ignores-term.ready"))
		return err == nil
	})
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := e.s.Stop(ctx, stubborn.ProfileID); err != nil && !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	eventually(t, "unresponsive browser forced down", func() bool { st, _ := e.s.Status(stubborn.ProfileID); return st.State == Exited })
	if st, _ := e.s.Status(peer.ProfileID); st.State != Running {
		t.Fatalf("unrelated profile affected: %+v", st)
	}
}

// Fixture launched by the crash-recovery test to represent the GUI process.
func crashHostFixture(args []string) int {
	s, err := newFixtureSupervisor(args[0], args[1])
	if err != nil {
		return 31
	}
	if _, err := s.Start(context.Background(), LaunchSpec{ProfileID: "crash-host", Executable: args[2], DataDir: args[3], Family: Chromium}); err != nil {
		return 32
	}
	if err := os.WriteFile(filepath.Join(args[3], "host.ready"), nil, 0600); err != nil {
		return 33
	}
	time.Sleep(30 * time.Second)
	if err := s.Shutdown(context.Background()); err != nil {
		return 34
	}
	return 0
}

// A never-started browser fixture must be removable before the test host
// itself exits. This catches NTFS image-lock aliasing independently of job
// cleanup, rather than masking TempDir RemoveAll failures with retries.
func TestIndependentFixtureImageCanBeRemovedWhileHostRuns(t *testing.T) {
	e := setup(t)
	if err := os.Remove(e.exe); err != nil {
		t.Fatalf("independent fixture remains locked: %v", err)
	}
}
