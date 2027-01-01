// This test-only command seeds a new, dedicated synthetic preview directory.
// It is not linked into the product or allowed to open an existing workspace.
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"

	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
	"github.com/zhu748/OpenBrowser/desktop/internal/settings"
)

func seed(config string) ([]string, error) {
	if !filepath.IsAbs(config) || filepath.Clean(config) != config {
		return nil, fmt.Errorf("expected absolute new config directory")
	}
	// Never access an existing config directory, including a real user's.
	if err := os.Mkdir(config, 0700); err != nil {
		return nil, fmt.Errorf("refusing existing or unavailable config directory")
	}
	root := filepath.Join(config, "OpenBrowser-Migration-Preview")
	if err := os.Mkdir(root, 0700); err != nil {
		return nil, err
	}
	prefs, err := settings.Open(filepath.Join(root, "settings"))
	if err != nil {
		return nil, err
	}
	p, err := prefs.Get()
	if err == nil {
		p, err = prefs.Update(p.Revision, "light", "en")
		if err == nil && (p.Theme != "light" || p.Locale != "en") {
			err = fmt.Errorf("fixture settings not persisted")
		}
	}
	closeErr := prefs.Close()
	if err != nil {
		return nil, err
	}
	if closeErr != nil {
		return nil, closeErr
	}
	store, err := profiledb.Open(filepath.Join(root, "profiles"))
	if err != nil {
		return nil, err
	}
	defer store.Close()
	for n := 1; n <= 27; n++ {
		if _, err = store.CreateGroup(fmt.Sprintf("Synthetic Project %02d", n)); err != nil {
			return nil, err
		}
	}
	groups, err := store.ListGroups()
	if err != nil || len(groups) != 27 {
		return nil, fmt.Errorf("expected 27 real persisted groups")
	}
	profiles, err := store.ListProfiles()
	if err != nil || len(profiles) != 0 {
		return nil, fmt.Errorf("fixture must not contain profiles")
	}
	names := make([]string, 0, len(groups))
	// Store order is deterministic by immutable group ID, not by name.
	// Output only synthetic names in that order, never the generated IDs.
	for _, g := range groups {
		if g.Revision != 1 {
			return nil, fmt.Errorf("fixture revision mismatch")
		}
		names = append(names, g.Name)
	}
	if err = store.Close(); err != nil {
		return nil, err
	}
	return names, nil
}

func main() {
	if len(os.Args) != 2 {
		os.Exit(2)
	}
	names, err := seed(os.Args[1])
	if err != nil {
		fmt.Fprintln(os.Stderr, "synthetic group fixture failed")
		os.Exit(1)
	}
	if err = json.NewEncoder(os.Stdout).Encode(names); err != nil {
		os.Exit(1)
	}
}
