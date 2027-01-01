package main

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

func TestSeedOnlyNewSyntheticStore(t *testing.T) {
	root := filepath.Join(t.TempDir(), "config")
	names, err := seed(root)
	if err != nil || len(names) != 27 {
		t.Fatal(names, err)
	}
	seen := map[string]bool{}
	for _, n := range names {
		seen[n] = true
	}
	for n := 1; n <= 27; n++ {
		if !seen[fmt.Sprintf("Synthetic Project %02d", n)] {
			t.Fatal("missing synthetic group")
		}
	}
	if _, err = seed(root); err == nil {
		t.Fatal("reused existing config")
	}
	if _, err = os.Stat(filepath.Join(root, "OpenBrowser-Migration-Preview", "profiles")); err != nil {
		t.Fatal(err)
	}
	store, err := profiledb.Open(filepath.Join(root, "OpenBrowser-Migration-Preview", "profiles"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	profiles, groups, err := store.ListActiveSnapshot()
	if err != nil || len(profiles) != 0 || len(groups) != 27 {
		t.Fatal(err)
	}
	observed := make([]string, 0, len(groups))
	for _, g := range groups {
		observed = append(observed, g.Name)
	}
	if !slices.Equal(observed, names) {
		t.Fatal("atomic API order differs from fixture receipt")
	}
}
