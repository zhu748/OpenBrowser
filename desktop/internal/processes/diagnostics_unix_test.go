//go:build darwin || linux

package processes

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"
)

func TestStartupDiagnosticsOptInAcrossWatchdog(t *testing.T) {
	e := setup(t)
	s, err := NewWithStartupDiagnostics(e.k, e.d)
	if err != nil {
		t.Fatal(err)
	}
	s.hostBudget = nil // synthetic child; the real budget is covered by TestHostThreadBudget
	defer func() {
		if err := s.Shutdown(t.Context()); err != nil {
			t.Errorf("diagnostic manager cleanup: %v", err)
		}
	}()
	spec := e.spec(t, "diagnostics", "diagnostic-crash", Chromium)
	if _, err := s.Start(t.Context(), spec); err != nil {
		t.Fatal(err)
	}
	eventually(t, "fixture exited", func() bool { st, _ := s.Status(spec.ProfileID); return st.State == Failed && !st.CleanupUnconfirmed })
	status, _ := s.Status(spec.ProfileID)
	report := status.StartupDiagnostics
	if !report.Enabled || !report.Supported || report.StderrBytes == 0 || !slices.Contains(report.Codes(), DiagnosticCode("sandbox_unavailable")) || !slices.Contains(report.Codes(), DiagnosticCode("namespace_restricted")) {
		t.Fatalf("watchdog did not report allowlisted evidence: %s", report)
	}
	for _, private := range []string{"DO_NOT_PUBLISH", "/secret/profile", "fixture.invalid"} {
		if strings.Contains(fmt.Sprintf("%+v", status), private) {
			t.Fatal("private stderr escaped watchdog")
		}
	}
	encoded, err := json.Marshal(status)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), "StartupDiagnostics") || strings.Contains(string(encoded), "startupDiagnostics") || strings.Contains(string(encoded), "sandbox") {
		t.Fatal("diagnosis entered renderer status serialization")
	}
	// Default production manager never captures the browser's stderr.
	plain := e.spec(t, "no-diagnostics", "diagnostic-crash", Firefox)
	if _, err := e.s.Start(t.Context(), plain); err != nil {
		t.Fatal(err)
	}
	eventually(t, "second fixture exited", func() bool { st, _ := e.s.Status(plain.ProfileID); return st.State == Failed && !st.CleanupUnconfirmed })
	disabled, _ := e.s.Status(plain.ProfileID)
	if disabled.StartupDiagnostics.Enabled || disabled.StartupDiagnostics.StderrBytes != 0 || len(disabled.StartupDiagnostics.Codes()) != 0 {
		t.Fatal("default process manager captured stderr")
	}
}
