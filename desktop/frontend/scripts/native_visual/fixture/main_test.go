package main

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/settings"
)

func TestIsolated(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "config")
	if seed(dir, "bad") == nil {
		t.Fatal("bad theme")
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatal("invalid request touched directory")
	}
	if err := seed(dir, "dark"); err != nil {
		t.Fatal(err)
	}
	if seed(dir, "light") == nil {
		t.Fatal("existing config reused")
	}
	s, err := settings.Open(filepath.Join(dir, "OpenBrowser-Migration-Preview", "settings"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	p, err := s.Get()
	if err != nil || p.Theme != "dark" || p.Locale != "zh-CN" {
		t.Fatalf("seed: %+v %v", p, err)
	}
}
