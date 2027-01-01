package processes

import (
	"errors"
	"os"
	"path/filepath"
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
