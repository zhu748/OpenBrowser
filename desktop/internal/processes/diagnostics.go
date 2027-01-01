package processes

import (
	"bytes"
	"fmt"
	"sync"
)

const diagnosticPrefixLimit = 48 * 1024
const diagnosticTailLimit = 16 * 1024

// DiagnosticCode describes evidence emitted by a browser, not a proven root
// cause. A harmless warning can coexist with a different fatal error.
type DiagnosticCode string
type diagnosticPattern struct {
	code   DiagnosticCode
	phrase string
}

// Deliberately allowlisted known phrases. A report may quote only these fixed
// literals, never a browser line, profile path, URL, token, command line or
// other arbitrary text. Keep this table below 64 entries for the wire bitset.
var startupPatterns = []diagnosticPattern{
	{"sandbox_unavailable", "no usable sandbox"},
	{"sandbox_helper_misconfigured", "suid sandbox helper binary was found"},
	{"sandbox_helper_misconfigured", "sandbox helper binary is not configured correctly"},
	{"namespace_restricted", "failed to move to new namespace"},
	{"namespace_restricted", "failed to create new user namespace"},
	{"namespace_restricted", "failed to unshare"},
	{"namespace_restricted", "unprivileged user namespaces"},
	{"namespace_restricted", "cancreateusernamespace() clone() failure"},
	{"root_execution_rejected", "running as root without"},
	{"display_unavailable", "missing x server or $display"},
	{"display_unavailable", "cannot open display"},
	{"display_unavailable", "could not connect to display"},
	{"display_unavailable", "no display environment variable specified"},
	{"display_unavailable", "unable to open x display"},
	{"runtime_dependency_missing", "error while loading shared libraries"},
	{"runtime_dependency_missing", "cannot open shared object file"},
	{"profile_in_use", "profile is in use"},
	{"profile_in_use", "failed to create a processsingleton"},
	{"disk_full", "no space left on device"},
	{"memory_exhausted", "cannot allocate memory"},
	{"memory_exhausted", "out of memory"},
	{"permission_restricted", "permission denied"},
	{"permission_restricted", "operation not permitted"},
	{"fatal_check", "fatal:"},
	{"fatal_check", "fatal check failed"},
}

// DiagnosticReport is the entire safe data model transported by the private
// watchdog pipe. No raw stderr is persisted or serialized. Matches contains
// only bit positions in the immutable allowlist below.
type DiagnosticReport struct {
	Enabled         bool
	Supported       bool
	StderrBytes     uint64
	Truncated       bool
	DrainIncomplete bool
	Signal          int
	Matches         uint64
}

func (d DiagnosticReport) Codes() []DiagnosticCode {
	var out []DiagnosticCode
	seen := map[DiagnosticCode]bool{}
	for i, pattern := range startupPatterns {
		if d.Matches&(1<<i) != 0 && !seen[pattern.code] {
			out = append(out, pattern.code)
			seen[pattern.code] = true
		}
	}
	return out
}
func (d DiagnosticReport) Evidence() []string {
	var out []string
	for i, p := range startupPatterns {
		if d.Matches&(1<<i) != 0 {
			out = append(out, p.phrase)
		}
	}
	return out
}
func (d DiagnosticReport) String() string {
	if !d.Enabled {
		return "startup diagnostics disabled"
	}
	if !d.Supported {
		return "startup stderr diagnostics unsupported on this platform"
	}
	return fmt.Sprintf("stderr_bytes=%d truncated=%t drain_incomplete=%t exit_signal=%d codes=%v evidence=%q", d.StderrBytes, d.Truncated, d.DrainIncomplete, d.Signal, d.Codes(), d.Evidence())
}

// stderrCapture only exists in an explicitly opted-in owned process/watchdog.
// It keeps a bounded prefix and circular tail, with no file writes or raw IPC.
// Arbitrarily large stderr writes are consumed without retaining them.
type stderrCapture struct {
	mu               sync.Mutex
	prefix           []byte
	tail             [diagnosticTailLimit]byte
	tailPos, tailLen int
	total            uint64
}

func (c *stderrCapture) Write(p []byte) (int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	n := len(p)
	if uint64(n) > ^uint64(0)-c.total {
		c.total = ^uint64(0)
	} else {
		c.total += uint64(n)
	}
	take := min(diagnosticPrefixLimit-len(c.prefix), len(p))
	if take > 0 {
		// Preallocate an exact-capacity prefix so append growth cannot exceed
		// the capture limit. This allocation only happens on first stderr.
		if c.prefix == nil {
			c.prefix = make([]byte, 0, diagnosticPrefixLimit)
		}
		c.prefix = append(c.prefix, p[:take]...)
		p = p[take:]
	}
	if len(p) >= len(c.tail) {
		copy(c.tail[:], p[len(p)-len(c.tail):])
		c.tailPos = 0
		c.tailLen = len(c.tail)
	} else if len(p) > 0 {
		n1 := copy(c.tail[c.tailPos:], p)
		copy(c.tail[:], p[n1:])
		c.tailPos = (c.tailPos + len(p)) % len(c.tail)
		c.tailLen = min(c.tailLen+len(p), len(c.tail))
	}
	return n, nil
}

func (c *stderrCapture) finish(signal int, drainIncomplete bool) DiagnosticReport {
	c.mu.Lock()
	defer c.mu.Unlock()
	d := DiagnosticReport{Enabled: true, Supported: true, Signal: signal, StderrBytes: c.total, Truncated: c.total > diagnosticPrefixLimit+diagnosticTailLimit, DrainIncomplete: drainIncomplete}
	if c.tailLen < len(c.tail) {
		d.Matches = matchJoinedWindows(c.prefix, c.tail[:c.tailLen])
	} else {
		// Preserve adjacency when nothing was truncated; don't invent a
		// matching phrase by concatenating nonadjacent prefix/tail windows.
		tail := make([]byte, 0, len(c.tail))
		tail = append(tail, c.tail[c.tailPos:]...)
		tail = append(tail, c.tail[:c.tailPos]...)
		if d.Truncated {
			d.Matches = matchPatterns(c.prefix) | matchPatterns(tail)
		} else {
			d.Matches = matchJoinedWindows(c.prefix, tail)
		}
		clear(tail)
	}
	// Raw fragments never leave this object. Immediately release contents.
	clear(c.prefix)
	clear(c.tail[:])
	c.prefix = nil
	c.tailLen = 0
	c.tailPos = 0
	c.total = 0
	return d
}
func matchJoinedWindows(a, b []byte) uint64 {
	joined := make([]byte, 0, len(a)+len(b))
	joined = append(joined, a...)
	joined = append(joined, b...)
	defer clear(joined)
	return matchPatterns(joined)
}
func matchPatterns(p []byte) uint64 {
	// Chromium and Firefox diagnostic phrases are ASCII. Fold only ASCII to
	// avoid expanding arbitrary bytes into Unicode log text.
	low := make([]byte, len(p))
	for i, b := range p {
		if b >= 'A' && b <= 'Z' {
			b += 'a' - 'A'
		}
		low[i] = b
	}
	defer clear(low)
	var matches uint64
	for i, pattern := range startupPatterns {
		if bytes.Contains(low, []byte(pattern.phrase)) {
			matches |= 1 << i
		}
	}
	return matches
}
