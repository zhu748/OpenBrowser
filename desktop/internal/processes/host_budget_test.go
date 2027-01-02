//go:build linux

package processes

import (
	"errors"
	"testing"
)

func TestHostThreadBudgetRefusesWhenExhausted(t *testing.T) {
	orig := hostThreads
	defer func() { hostThreads = orig }()
	hostThreads = func() (int, int, bool) { return 925, 800, true }
	if err := checkHostThreadBudget(Chromium, 0); !errors.Is(err, ErrHostResources) {
		t.Fatal("exhausted host admitted", err)
	}
	hostThreads = func() (int, int, bool) { return 925, 700, true }
	if err := checkHostThreadBudget(Firefox, 0); err != nil {
		t.Fatal("firefox within budget refused", err)
	}
	// 825 free threads: four admitted Chromium launches (768) leave too
	// little for a fifth; three leave enough for a fourth.
	hostThreads = func() (int, int, bool) { return 925, 100, true }
	if err := checkHostThreadBudget(Chromium, 4*threadReserveChromium); !errors.Is(err, ErrHostResources) {
		t.Fatal("reserved budget ignored", err)
	}
	if err := checkHostThreadBudget(Chromium, 3*threadReserveChromium); err != nil {
		t.Fatal("launch within reserved budget refused", err)
	}
	hostThreads = func() (int, int, bool) { return 0, 0, false }
	if err := checkHostThreadBudget(Chromium, 0); err != nil {
		t.Fatal("unreadable figures must not block", err)
	}
	hostThreads = orig
	if max, cur, ok := hostThreads(); !ok || max <= 0 || cur <= 0 {
		t.Fatalf("real /proc figures unreadable: %d %d %v", max, cur, ok)
	}
}
