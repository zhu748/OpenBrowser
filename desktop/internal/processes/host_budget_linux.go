//go:build linux

package processes

import (
	"errors"
	"os"
	"strconv"
	"strings"
)

// ErrHostResources reports that the host cannot afford another browser
// process tree right now. Launching anyway would make the kernel crash on
// its first thread creation, so admission refuses instead.
var ErrHostResources = errors.New("insufficient host resources to launch another browser")

// threadReserve is the headroom one launch needs on top of the threads that
// already exist. Measured: Fingerprint Chromium ~130 threads, Camoucat ~70.
const (
	threadReserveChromium = 192
	threadReserveFirefox  = 128
)

// hostThreads returns (max, current) from /proc. ok is false when the
// figures cannot be read; admission then proceeds without a budget check.
var hostThreads = func() (max, current int, ok bool) {
	m, err := os.ReadFile("/proc/sys/kernel/threads-max")
	if err != nil {
		return 0, 0, false
	}
	l, err := os.ReadFile("/proc/loadavg")
	if err != nil {
		return 0, 0, false
	}
	// The fourth field is "running/total" where total counts threads.
	fields := strings.Fields(string(l))
	if len(fields) < 4 {
		return 0, 0, false
	}
	_, total, found := strings.Cut(fields[3], "/")
	if !found {
		return 0, 0, false
	}
	mx, err1 := strconv.Atoi(strings.TrimSpace(string(m)))
	cur, err2 := strconv.Atoi(total)
	if err1 != nil || err2 != nil || mx <= 0 {
		return 0, 0, false
	}
	return mx, cur, true
}

func threadReserve(family Family) int {
	if family == Firefox {
		return threadReserveFirefox
	}
	return threadReserveChromium
}

// checkHostThreadBudget refuses a launch when the host thread table cannot
// hold the new process tree. admitted is the budget already reserved by
// running browsers whose threads may not exist yet.
func checkHostThreadBudget(family Family, admitted int) error {
	max, current, ok := hostThreads()
	if !ok {
		return nil
	}
	if max-current-admitted < threadReserve(family) {
		return ErrHostResources
	}
	return nil
}
