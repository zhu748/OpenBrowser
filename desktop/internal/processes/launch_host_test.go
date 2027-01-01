package processes

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestHostAdmissionRefusalDoesNotCreateLeaseOrSpawn(t *testing.T) {
	e := setup(t)
	spec := e.spec(t, "host-gate", "", Firefox)
	called := false
	e.s.checkBrowserHost = func(f Family) error {
		called = true
		if f != Firefox {
			t.Fatalf("wrong family: %s", f)
		}
		return ErrElevatedBrowserHost
	}
	if _, err := e.s.Start(t.Context(), spec); !errors.Is(err, ErrElevatedBrowserHost) || !called {
		t.Fatalf("host preflight bypassed: %v", err)
	}
	for _, name := range []string{leaseName, pendingMarker, "args.json"} {
		if _, err := os.Lstat(filepath.Join(spec.DataDir, name)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("blocked launch changed profile: %s", name)
		}
	}
}
