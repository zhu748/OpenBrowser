package main

import (
	"context"
	"path/filepath"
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
