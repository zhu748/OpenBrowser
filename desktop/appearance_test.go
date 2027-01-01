package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/settings"
)

func TestAppearanceBindingReportsConflictWithoutOverwrite(t *testing.T) {
	s, e := settings.Open(filepath.Join(t.TempDir(), "settings"))
	if e != nil {
		t.Fatal(e)
	}
	a := NewApp(catalogFixture{})
	a.settings.store = s
	defer a.shutdown(context.Background())
	old, e := a.GetPreviewSettings()
	if e != nil || old.Theme != "system" || old.Locale != "system" {
		t.Fatalf("initial %+v %v", old, e)
	}
	saved, e := a.UpdatePreviewSettings(old.Revision, "dark", "zh-CN")
	if e != nil || saved.Conflict || saved.Preferences.Theme != "dark" {
		t.Fatalf("save %+v %v", saved, e)
	}
	stale, e := a.UpdatePreviewSettings(old.Revision, "light", "ru")
	if e != nil || !stale.Conflict || stale.Preferences != saved.Preferences {
		t.Fatalf("stale %+v %v", stale, e)
	}
	current, e := a.GetPreviewSettings()
	if e != nil || current != saved.Preferences {
		t.Fatalf("current %+v %v", current, e)
	}
}

func TestAppearanceBoundaryDoesNotProjectUnprovenPublication(t *testing.T) {
	private := &os.PathError{Op: "open", Path: "/synthetic/private-appearance-path", Err: errors.New("fixture failure")}
	p := settings.Preferences{Theme: "dark", Locale: "ru", Revision: 2}
	for _, sentinel := range []error{settings.ErrInvalid, settings.ErrCorrupt, settings.ErrBusy, settings.ErrPublicationUnconfirmed, context.Canceled, context.DeadlineExceeded} {
		if got := appearanceBoundaryError(errors.Join(sentinel, private)); got != sentinel {
			t.Fatal(got)
		}
	}
	if got := appearanceBoundaryError(private); got != errPreviewSettingsUnavailable {
		t.Fatal(got)
	}
	got, e := appearanceResult(p, errors.Join(settings.ErrPublicationUnconfirmed, settings.ErrDurability, private))
	if got != (SettingsMutation{}) || e != settings.ErrPublicationUnconfirmed {
		t.Fatal(got, e)
	}
	got, e = appearanceResult(p, errors.Join(settings.ErrDurability, private))
	if e != nil || got.Preferences != p || !got.DurabilityUncertain || got.Conflict {
		t.Fatal(got, e)
	}
	got, e = appearanceResult(p, errors.Join(settings.ErrConflict, private))
	if e != nil || got.Preferences != p || got.DurabilityUncertain || !got.Conflict {
		t.Fatal(got, e)
	}
}

func TestAppearanceRootPathFailureAndCancellationAreSafe(t *testing.T) {
	bad := filepath.Join(t.TempDir(), "synthetic-private-appearance-root")
	if e := os.WriteFile(bad, nil, 0600); e != nil {
		t.Fatal(e)
	}
	switch runtime.GOOS {
	case "linux":
		t.Setenv("XDG_CONFIG_HOME", bad)
	case "darwin":
		t.Setenv("HOME", bad)
	case "windows":
		t.Setenv("APPDATA", bad)
	default:
		t.Skip("unsupported config-root environment")
	}
	a := NewApp(catalogFixture{})
	defer a.shutdown(context.Background())
	if p, e := a.GetPreviewSettings(); p != (settings.Preferences{}) || e == nil || strings.Contains(e.Error(), "synthetic-private-appearance-root") {
		t.Fatal(p, e)
	}
	if got, e := a.UpdatePreviewSettings(1, "dark", "en"); got != (SettingsMutation{}) || e == nil || strings.Contains(e.Error(), "synthetic-private-appearance-root") {
		t.Fatal(got, e)
	}
	a.cancel()
	if _, e := a.GetPreviewSettings(); e != context.Canceled {
		t.Fatal(e)
	}
	if _, e := a.UpdatePreviewSettings(1, "dark", "en"); e != context.Canceled {
		t.Fatal(e)
	}
}
