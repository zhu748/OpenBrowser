//go:build linux || darwin

package processes

import (
	"errors"
	"syscall"
	"testing"
)

func TestDeferredOwnedGroupPermissionNeedsIndependentConfirmation(t *testing.T) {
	unknown := errors.New("group still present or unobservable")
	if e := ownedGroupConfirmationResult(true, unknown); !errors.Is(e, syscall.EPERM) || !errors.Is(e, unknown) {
		t.Fatalf("permission and confirmation error did not both survive: %v", e)
	}
	if e := ownedGroupConfirmationResult(false, unknown); !errors.Is(e, unknown) {
		t.Fatalf("ordinary confirmation error lost: %v", e)
	}
	if e := ownedGroupConfirmationResult(true, nil); e != nil {
		t.Fatalf("independently confirmed group disappearance leaves resolved permission error: %v", e)
	}
}
