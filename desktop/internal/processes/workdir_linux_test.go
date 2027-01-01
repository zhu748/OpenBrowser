//go:build linux

package processes

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func readSyntheticCwd(t *testing.T, dir string) string {
	t.Helper()
	var cwd string
	eventually(t, "isolated working directory fixture receipt", func() bool {
		b, e := os.ReadFile(filepath.Join(dir, "cwd.fixture"))
		if e != nil {
			return false
		}
		cwd = string(b)
		return filepath.Dir(cwd) == dir && IsReservedSupervisorWorkdir(filepath.Base(cwd))
	})
	return cwd
}

func TestLinuxChromiumUniqueEmptyCwdTwoStarts(t *testing.T) {
	e := setup(t)
	spec := e.spec(t, "private-cwd", "cwd-empty-child", Chromium)
	peer := e.spec(t, "unrelated-cwd", "heartbeat", Firefox)
	if _, err := e.s.Start(t.Context(), peer); err != nil {
		t.Fatal(err)
	}
	var previous string
	for i := 0; i < 2; i++ {
		if i > 0 {
			if err := os.Remove(filepath.Join(spec.DataDir, "cwd.fixture")); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := e.s.Start(t.Context(), spec); err != nil {
			t.Fatal(err)
		}
		cwd := readSyntheticCwd(t, spec.DataDir)
		if cwd == previous {
			t.Fatal("working directory reused")
		}
		previous = cwd
		if _, err := os.Lstat(filepath.Join(cwd, "relative-empty")); err != nil {
			t.Fatal(err)
		}
		if err := e.s.Stop(t.Context(), spec.ProfileID); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Lstat(cwd); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("owned empty scratch retained: %v", err)
		}
		l, err := AcquireStoppedDataLease(e.d, spec.DataDir)
		if err != nil {
			t.Fatal(err)
		}
		if err = errors.Join(l.Validate(), l.Close()); err != nil {
			t.Fatal(err)
		}
		if s, ok := e.s.Status(peer.ProfileID); !ok || s.State != Running {
			t.Fatal("peer affected by Chromium scratch cleanup")
		}
	}
	if _, err := os.Lstat(filepath.Join(e.k, "relative-empty")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("synthetic kernel tree mutated")
	}
}
func TestLinuxChromiumRetainsNonemptyCwdRecoveryGate(t *testing.T) {
	e := setup(t)
	spec := e.spec(t, "retained-cwd", "cwd-retain-file", Chromium)
	if _, err := e.s.Start(t.Context(), spec); err != nil {
		t.Fatal(err)
	}
	cwd := readSyntheticCwd(t, spec.DataDir)
	e.expectRecoveryOnShutdown = true
	if err := e.s.Stop(t.Context(), spec.ProfileID); !errors.Is(err, ErrRecoveryRequired) {
		t.Fatalf("unexpected cleanup outcome: %v", err)
	}
	got, err := os.ReadFile(filepath.Join(cwd, "retain"))
	if err != nil || string(got) != "synthetic residue" {
		t.Fatal("nonempty working data was not preserved")
	}
	if err = CheckManagedProfileRecovery(e.d, spec.DataDir); !errors.Is(err, ErrRecoveryRequired) {
		t.Fatal("recovery marker cleared")
	}
	if l, err := AcquireStoppedDataLease(e.d, spec.DataDir); !errors.Is(err, ErrRecoveryRequired) {
		if l != nil {
			l.Close()
		}
		t.Fatalf("backup lease admitted: %v", err)
	}
	if _, err = e.s.Start(t.Context(), spec); !errors.Is(err, ErrRecoveryRequired) {
		t.Fatalf("restart incorrectly admitted: %v", err)
	}
}
func TestLinuxChromiumScratchSubstitutionNeverDeletesReplacement(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "profile")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	l, err := leaseAt(root)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	if err = prepareRecovery(root); err != nil {
		t.Fatal(err)
	}
	wd, err := prepareBrowserWorkingDirectory(root, dir, l, Chromium)
	if err != nil {
		t.Fatal(err)
	}
	defer wd.Close()
	w := wd.(*chromiumWorkingDirectory)
	original := filepath.Join(dir, w.name)
	moved := original + "-retained"
	if err = os.Rename(original, moved); err != nil {
		t.Fatal(err)
	}
	if err = os.Mkdir(original, 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(original, "keep"), []byte("replacement fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	if err = wd.Cleanup(); err == nil {
		t.Fatal("cleaned substituted working directory")
	}
	if b, e := os.ReadFile(filepath.Join(original, "keep")); e != nil || string(b) != "replacement fixture" {
		t.Fatal("replacement was modified")
	}
	if _, err = os.Lstat(moved); err != nil {
		t.Fatal("older scratch was modified")
	}
	if _, err = os.Lstat(filepath.Join(dir, pendingMarker)); err != nil {
		t.Fatal("recovery marker discarded")
	}
}
func TestLinuxChromiumScratchNeverFollowsChildLink(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "profile")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	l, err := leaseAt(root)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	if err = prepareRecovery(root); err != nil {
		t.Fatal(err)
	}
	wd, err := prepareBrowserWorkingDirectory(root, dir, l, Chromium)
	if err != nil {
		t.Fatal(err)
	}
	defer wd.Close()
	w := wd.(*chromiumWorkingDirectory)
	other := t.TempDir()
	if err = os.WriteFile(filepath.Join(other, "keep"), []byte("outside fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, w.name, "link")
	if err = os.Symlink(other, link); err != nil {
		t.Fatal(err)
	}
	if err = wd.Cleanup(); err == nil {
		t.Fatal("cleaned linked working entry")
	}
	if fi, err := os.Lstat(link); err != nil || fi.Mode()&os.ModeSymlink == 0 {
		t.Fatal("working link not preserved")
	}
	if b, e := os.ReadFile(filepath.Join(other, "keep")); e != nil || string(b) != "outside fixture" {
		t.Fatal("outside data modified")
	}
}
func TestLinuxChromiumShutdownCleansOwnedEmptyScratch(t *testing.T) {
	// The existing host-crash watchdog scenario covers the child tree and
	// lease. This focused fixture validates the actual new cwd lifetime
	// when the browser-independent supervisor is shut down normally.
	e := setup(t)
	spec := e.spec(t, "shutdown-cwd", "cwd-empty-child", Chromium)
	if _, err := e.s.Start(t.Context(), spec); err != nil {
		t.Fatal(err)
	}
	cwd := readSyntheticCwd(t, spec.DataDir)
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	if err := e.s.Shutdown(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(cwd); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("shutdown did not remove solely owned empty scratch")
	}
}

// Kill only the explicitly created disposable host, not a browser PID.
// The surviving watchdog owns and cleans its complete tree and scratch.
func TestLinuxChromiumHostDeathCleansOwnedEmptyScratch(t *testing.T) {
	e := setup(t)
	spec := e.spec(t, "host-death-cwd", "cwd-empty-child", Chromium)
	hostExe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	host := exec.Command(hostExe, "--openbrowser-test-crash-host", e.k, e.d, e.exe, spec.DataDir)
	if err = host.Start(); err != nil {
		t.Fatal(err)
	}
	waited := false
	defer func() {
		if !waited {
			_ = host.Process.Kill()
			_ = host.Wait()
		}
	}()
	cwd := readSyntheticCwd(t, spec.DataDir)
	eventually(t, "synthetic host ready", func() bool { _, e := os.Stat(filepath.Join(spec.DataDir, "host.ready")); return e == nil })
	if err = host.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	_ = host.Wait()
	waited = true
	eventually(t, "watchdog confirms isolated scratch and marker cleanup", func() bool {
		_, a := os.Lstat(cwd)
		_, b := os.Lstat(filepath.Join(spec.DataDir, pendingMarker))
		return errors.Is(a, os.ErrNotExist) && errors.Is(b, os.ErrNotExist)
	})
	eventually(t, "watchdog released stopped lease", func() bool {
		l, e := AcquireStoppedDataLease(e.d, spec.DataDir)
		if e != nil {
			return false
		}
		return errors.Join(l.Validate(), l.Close()) == nil
	})
}
