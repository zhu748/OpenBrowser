package main

import (
	"context"
	"errors"
	"github.com/zhu748/OpenBrowser/desktop/internal/legacymigration"
	"testing"
)

func TestPreviewMigrationPickerRequiresExplicitOfflineConfirmation(t *testing.T) {
	a := NewApp(catalogFixture{})
	defer a.shutdown(context.Background())
	calls := 0
	a.setMigrationPicker(func() (string, error) { calls++; return "", nil })
	if _, e := a.SelectPreviewMigrationPlan(false); !errors.Is(e, legacymigration.ErrSnapshotRequired) || calls != 0 {
		t.Fatalf("unexpected picker %+v %d", e, calls)
	}
	r, e := a.SelectPreviewMigrationPlan(true)
	if e != nil || !r.Cancelled || r.Plan != nil || calls != 1 {
		t.Fatalf("%+v %v", r, e)
	}
	a.setMigrationPicker(func() (string, error) { return t.TempDir(), nil })
	r, e = a.SelectPreviewMigrationPlan(true)
	if e == nil || r.Plan != nil {
		t.Fatalf("unverified snapshot accepted %+v %v", r, e)
	}
}
