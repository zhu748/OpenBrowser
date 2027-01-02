//go:build !linux

package processes

// checkHostThreadBudget is a Linux-only admission check; other hosts rely on
// the kernel's own failure handling.
func checkHostThreadBudget(Family, int) error { return nil }

func threadReserve(Family) int { return 0 }
