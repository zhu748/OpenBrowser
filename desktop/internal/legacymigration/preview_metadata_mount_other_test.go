//go:build !linux && !windows

package legacymigration

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

func TestPreviewMetadataPublicationUnsupportedMountProof(t *testing.T) {
	s, e := profiledb.Open(filepath.Join(t.TempDir(), "profiles"))
	if e != nil {
		t.Fatal(e)
	}
	defer s.Close()
	c, e := s.CaptureMetadataSQLiteCheck(t.Context())
	if e != nil {
		t.Fatal(e)
	}
	defer c.Close()
	candidate, e := c.PrepareMetadataSQLiteCandidate(t.Context())
	if e != nil {
		t.Fatal(e)
	}
	defer candidate.Close()
	d := privateDir(t)
	if r, e := PublishPreviewMetadataSQLite(t.Context(), candidate, d, true); !errors.Is(e, ErrDestination) || r.Filename != "" {
		t.Fatal("unproven mount relationship accepted", e)
	}
	if rows, e := os.ReadDir(d); e != nil || len(rows) != 0 {
		t.Fatal("unsupported platform wrote output", e)
	}
}
