package processes

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestReadOnlyManagedProfileRecovery(t *testing.T) {
	e := setup(t)
	spec := e.spec(t, "inspect-recovery", "", Firefox)
	leasePath := filepath.Join(spec.DataDir, leaseName)
	marker := filepath.Join(spec.DataDir, pendingMarker)
	check := func() error { return CheckManagedProfileRecovery(e.d, spec.DataDir) }
	assertNoLease := func() {
		t.Helper()
		if _, err := os.Lstat(leasePath); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("inspection created or altered a lease: %v", err)
		}
	}
	if err := check(); err != nil {
		t.Fatalf("empty profile marked pending: %v", err)
	}
	assertNoLease()
	expected := []byte("1234\nmarker contents must not be interpreted as a PID\n")
	if err := os.WriteFile(marker, expected, 0600); err != nil {
		t.Fatal(err)
	}
	if err := check(); !errors.Is(err, ErrRecoveryRequired) {
		t.Fatalf("existing marker not observed: %v", err)
	}
	assertNoLease()
	if contents, err := os.ReadFile(marker); err != nil || string(contents) != string(expected) {
		t.Fatalf("inspection modified recovery data: %q, %v", contents, err)
	}
	if err := os.Remove(marker); err != nil {
		t.Fatal(err)
	}
	// Any marker entry, even malformed, is a conservative recovery gate.
	if err := os.Mkdir(marker, 0700); err != nil {
		t.Fatal(err)
	}
	if err := check(); !errors.Is(err, ErrRecoveryRequired) {
		t.Fatalf("nonregular marker treated as stopped: %v", err)
	}
	if err := os.Remove(marker); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(spec.DataDir, "absent"), marker); err == nil {
		if err := check(); !errors.Is(err, ErrRecoveryRequired) {
			t.Fatalf("dangling marker treated as stopped: %v", err)
		}
		if err := os.Remove(marker); err != nil {
			t.Fatal(err)
		}
	}
	if err := check(); err != nil {
		t.Fatalf("absent marker: %v", err)
	}
	assertNoLease()
}

func TestManagedRecoveryRejectsInvalidDirectory(t *testing.T) {
	e := setup(t)
	spec := e.spec(t, "inspect-gates", "", Chromium)
	outside := t.TempDir()
	if err := CheckManagedProfileRecovery(e.d, outside); err == nil {
		t.Fatal("accepted root escape")
	}
	if err := CheckManagedProfileRecovery(e.d, e.d); err == nil {
		t.Fatal("accepted root as a profile")
	}
	nested := filepath.Join(spec.DataDir, "nested")
	if err := os.Mkdir(nested, 0700); err != nil {
		t.Fatal(err)
	}
	if err := CheckManagedProfileRecovery(e.d, nested); err == nil {
		t.Fatal("accepted nested profile directory")
	}
	alias := filepath.Join(e.d, "alias")
	if err := os.Symlink(outside, alias); err == nil {
		if err := CheckManagedProfileRecovery(e.d, alias); err == nil {
			t.Fatal("accepted outside symlink")
		}
		if err := os.Remove(alias); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(spec.DataDir, alias); err == nil {
		if err := CheckManagedProfileRecovery(e.d, alias); err == nil {
			t.Fatal("accepted inside symlink")
		}
	}
	absent := filepath.Join(e.d, "absent")
	if err := CheckManagedProfileRecovery(e.d, absent); !errors.Is(err, os.ErrNotExist) || errors.Is(err, ErrRecoveryRequired) {
		t.Fatalf("missing profile error not kept distinct from no marker: %v", err)
	}
	file := filepath.Join(e.d, "file")
	if err := os.WriteFile(file, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := CheckManagedProfileRecovery(e.d, file); err == nil {
		t.Fatal("accepted regular file as profile directory")
	}
	if err := CheckManagedProfileRecovery(absent, filepath.Join(absent, "profile")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("invalid data root: %v", err)
	}
	for _, dir := range []string{outside, spec.DataDir, nested} {
		if _, err := os.Lstat(filepath.Join(dir, leaseName)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("inspection mutated %s: %v", dir, err)
		}
	}
}
