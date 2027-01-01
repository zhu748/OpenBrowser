//go:build windows

package legacymigration

import (
	"errors"
	"testing"
)

func TestWindowsPreviewMetadataGUIDAncestorComparison(t *testing.T) {
	if !windowsGUIDPathWithin([]string{"Users", "Fixture", "Preview"}, []string{"users", "FIXTURE", "preview", "profiles", "browser-data"}) {
		t.Fatal("canonical volume descendants missed")
	}
	if windowsGUIDPathWithin([]string{"Users", "Fixture", "Preview"}, []string{"Users", "Fixture", "Preview-sibling"}) {
		t.Fatal("separate names treated as ancestors")
	}
}
func TestPreviewMetadataSQLitePublicationRejectsWorldReadableTarget(t *testing.T) {
	s, _, _ := previewMetadataFixture(t)
	dst := privateDir(t)
	allowEveryoneReadInTest(t, dst, true)
	if r, e := PublishPreviewMetadataSQLite(t.Context(), previewCandidate(t, s), dst, true); !errors.Is(e, ErrDestination) || r.Filename != "" {
		t.Fatal("non-private actual ACL accepted", e)
	}
	checkNoTarget(t, dst)
}
