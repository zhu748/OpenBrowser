package processes

import (
	"bytes"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"
)

func TestStartupDiagnosticsBoundedAndAllowlisted(t *testing.T) {
	var capture stderrCapture
	prefix := []byte("FATAL: No usable sand")
	rest := []byte("box! path=/private/profile secret=NEVER_SEND")
	_, _ = capture.Write(prefix)
	_, _ = capture.Write(rest)
	flood := bytes.Repeat([]byte("x"), 4*(diagnosticPrefixLimit+diagnosticTailLimit))
	n, err := capture.Write(flood)
	if err != nil || n != len(flood) {
		t.Fatalf("capture backpressured browser: %d, %v", n, err)
	}
	_, _ = capture.Write([]byte("Failed to move to new namespace: Operation not permitted https://secret.invalid"))
	if len(capture.prefix) > diagnosticPrefixLimit || capture.tailLen > diagnosticTailLimit {
		t.Fatal("capture exceeded bound")
	}
	report := capture.finish(5, false)
	if !report.Enabled || !report.Supported || !report.Truncated || report.Signal != 5 || !slices.Contains(report.Codes(), DiagnosticCode("sandbox_unavailable")) || !slices.Contains(report.Codes(), DiagnosticCode("namespace_restricted")) {
		t.Fatalf("missing diagnostic evidence: %s", report)
	}
	formats := []string{report.String(), fmt.Sprintf("%+v", report), fmt.Sprintf("%#v", report), fmt.Sprint(report.Evidence())}
	wire, err := json.Marshal(report)
	if err != nil {
		t.Fatal(err)
	}
	formats = append(formats, string(wire))
	for _, text := range formats {
		for _, private := range []string{"NEVER_SEND", "/private/profile", "secret.invalid"} {
			if strings.Contains(text, private) {
				t.Fatalf("private text escaped diagnostic collector")
			}
		}
	}
	if len(capture.prefix) != 0 || capture.tailLen != 0 || capture.total != 0 {
		t.Fatal("raw capture not released")
	}
	for _, b := range capture.tail {
		if b != 0 {
			t.Fatal("raw ring not cleared")
		}
	}
}

func TestStartupDiagnosticsDoNotInventEvidenceAcrossTruncatedGap(t *testing.T) {
	var capture stderrCapture
	// The omitted middle must never be treated as contiguous evidence.
	_, _ = capture.Write(append(bytes.Repeat([]byte("x"), diagnosticPrefixLimit-len("no usable ")), []byte("no usable ")...))
	_, _ = capture.Write(bytes.Repeat([]byte("z"), diagnosticTailLimit*3))
	_, _ = capture.Write(append([]byte("sandbox"), bytes.Repeat([]byte("y"), diagnosticTailLimit-len("sandbox"))...))
	report := capture.finish(0, false)
	if !report.Truncated || slices.Contains(report.Codes(), DiagnosticCode("sandbox_unavailable")) {
		t.Fatalf("fabricated match across clipped log: %v", report)
	}
}
