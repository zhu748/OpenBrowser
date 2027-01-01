// Command fixture seeds ONLY a new, empty, harness-owned preview configuration.
// This is a test executable; it is not linked into the desktop app.
package main

import (
	"fmt"
	"os"
	"path/filepath"

	"github.com/zhu748/OpenBrowser/desktop/internal/settings"
)

func seed(config, theme string) error {
	if !filepath.IsAbs(config) || filepath.Clean(config) != config || (theme != "light" && theme != "dark") {
		return fmt.Errorf("expected absolute new config path and explicit theme")
	}
	// Never open an existing preview, including an accidentally provided real one.
	if err := createFixtureConfig(config); err != nil {
		return fmt.Errorf("refusing an existing or unavailable config directory: %w", err)
	}
	dir := filepath.Join(config, "OpenBrowser-Migration-Preview")
	if err := os.Mkdir(dir, 0700); err != nil {
		return err
	}
	s, err := settings.Open(filepath.Join(dir, "settings"))
	if err != nil {
		return err
	}
	defer s.Close()
	p, err := s.Get()
	if err != nil {
		return err
	}
	p, err = s.Update(p.Revision, theme, "zh-CN")
	if err == nil && (p.Theme != theme || p.Locale != "zh-CN") {
		return fmt.Errorf("settings not persisted")
	}
	return err
}

func main() {
	if len(os.Args) != 3 {
		fmt.Fprintln(os.Stderr, "usage: fixture <new-config-dir> <light|dark>")
		os.Exit(2)
	}
	if err := seed(os.Args[1], os.Args[2]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
