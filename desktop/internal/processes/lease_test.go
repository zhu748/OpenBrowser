package processes

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestStoppedDataLeasePreventsBrowserStart(t *testing.T) {
	e := setup(t)
	spec := e.spec(t, "backup", "", Chromium)
	guard, err := AcquireStoppedDataLease(e.d, spec.DataDir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := AcquireStoppedDataLease(e.d, spec.DataDir); !errors.Is(err, ErrBusy) {
		t.Fatalf("duplicate snapshot lease: %v", err)
	}
	if _, err := e.s.Start(t.Context(), spec); !errors.Is(err, ErrBusy) {
		t.Fatalf("start raced snapshot: %v", err)
	}
	if err := guard.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := e.s.Start(t.Context(), spec); err != nil {
		t.Fatal(err)
	}
	if _, err := AcquireStoppedDataLease(e.d, spec.DataDir); !errors.Is(err, ErrBusy) {
		t.Fatalf("snapshot raced browser: %v", err)
	}
	if err := e.s.Stop(t.Context(), spec.ProfileID); err != nil {
		t.Fatal(err)
	}
	guard, err = AcquireStoppedDataLease(e.d, spec.DataDir)
	if err != nil {
		t.Fatal(err)
	}
	if err := guard.Close(); err != nil {
		t.Fatal(err)
	}
}
func TestStoppedLeaseRejectsMarkerLinkSpecialAndOutsideRoot(t *testing.T) {
	e := setup(t)
	spec := e.spec(t, "lease-gate", "", Firefox)
	outside := t.TempDir()
	if _, err := AcquireStoppedDataLease(e.d, outside); err == nil {
		t.Fatal("accepted external directory")
	}
	nested := filepath.Join(spec.DataDir, "nested")
	if err := os.Mkdir(nested, 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := AcquireStoppedDataLease(e.d, nested); err == nil {
		t.Fatal("accepted nested profile directory")
	}
	alias := filepath.Join(e.d, "alias")
	if err := os.Symlink(spec.DataDir, alias); err == nil {
		if _, err := AcquireStoppedDataLease(e.d, alias); err == nil {
			t.Fatal("accepted linked data directory")
		}
	}
	lp := filepath.Join(spec.DataDir, leaseName)
	sentinel := filepath.Join(spec.DataDir, "keep.txt")
	if err := os.WriteFile(sentinel, []byte("unchanged"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(sentinel, lp); err == nil {
		if _, err := AcquireStoppedDataLease(e.d, spec.DataDir); err == nil {
			t.Fatal("accepted linked lease file")
		}
		if err := os.Remove(lp); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Mkdir(lp, 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := AcquireStoppedDataLease(e.d, spec.DataDir); err == nil {
		t.Fatal("accepted nonregular lease")
	}
	if err := os.Remove(lp); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(spec.DataDir, pendingMarker)
	if err := os.WriteFile(marker, []byte("unresolved"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := AcquireStoppedDataLease(e.d, spec.DataDir); !errors.Is(err, ErrRecoveryRequired) {
		t.Fatalf("snapshot accepted unresolved browser: %v", err)
	}
	if err := os.Remove(marker); err != nil {
		t.Fatal(err)
	}
	guard, err := AcquireStoppedDataLease(e.d, spec.DataDir)
	if err != nil {
		t.Fatalf("failed gate leaked lease: %v", err)
	}
	if err := guard.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestStoppedLeasePinsExactRootInodeAndRechecksRecovery(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "profile")
	if e := os.Mkdir(dir, 0700); e != nil {
		t.Fatal(e)
	}
	guard, e := AcquireStoppedDataLease(root, dir)
	if e != nil {
		t.Fatal(e)
	}
	defer guard.Close()
	if e = guard.Validate(); e != nil {
		t.Fatal(e)
	}
	if e = guard.Root().WriteFile(pendingMarker, []byte("synthetic unresolved"), 0600); e != nil {
		t.Fatal(e)
	}
	if e = guard.Validate(); !errors.Is(e, ErrRecoveryRequired) {
		t.Fatal(e)
	}
	if e = guard.Root().Remove(pendingMarker); e != nil {
		t.Fatal(e)
	}
	if e = guard.Validate(); e != nil {
		t.Fatal(e)
	}
	if runtime.GOOS != "windows" {
		if e = os.Rename(filepath.Join(dir, leaseName), filepath.Join(root, "old-lease")); e != nil {
			t.Fatal(e)
		}
		other, e := AcquireStoppedDataLease(root, dir)
		if e != nil {
			t.Fatal(e)
		}
		defer other.Close()
		if e = guard.Validate(); !errors.Is(e, ErrLeaseChanged) {
			t.Fatal("replacement lock was accepted", e)
		}
	}
	if e = guard.Close(); e != nil {
		t.Fatal(e)
	}
	if e = guard.Validate(); !errors.Is(e, ErrLeaseChanged) {
		t.Fatal(e)
	}
}
