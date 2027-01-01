package legacymigration

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestPlannerRejectsLinkedSnapshotAndRetainsBothNames(t *testing.T) {
	dest := fixtureSnapshot(t, func(*sql.DB) {})
	file := filepath.Join(dest, BackupFilename)
	before := read(t, file)
	linked := filepath.Join(privateDir(t), "other.sqlite")
	if e := os.Link(file, linked); e != nil {
		t.Fatal("fixture local hard link failed", e)
	}
	p, e := PlanFromSnapshot(context.Background(), dest, true)
	if !errors.Is(e, ErrSnapshotRequired) || p.PlanSHA256 != "" {
		t.Fatal("multiply linked snapshot accepted for private review", e)
	}
	if !bytes.Equal(before, read(t, file)) || !bytes.Equal(before, read(t, linked)) {
		t.Fatal("refusal changed source or link")
	}
}

func TestPlannerRejectsSelectedAncestorAliasSubstitution(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("directory symlink creation may require host privilege; native ACL tests apply separately")
	}
	dest := swapFixture(t, "source1", "Original approved")
	decoy := swapFixture(t, "source2", "Unapproved replacement")
	// Use an ancestor alias, rather than a symlink as the selected directory
	// itself. Both parents contain the same leaf name after the setup.
	basename := "private"
	parentA := privateDir(t)
	parentB := privateDir(t)
	a := filepath.Join(parentA, basename)
	b := filepath.Join(parentB, basename)
	if e := os.Rename(dest, a); e != nil {
		t.Fatal(e)
	}
	if e := os.Rename(decoy, b); e != nil {
		t.Fatal(e)
	}
	alias := filepath.Join(privateDir(t), "ancestor")
	if e := os.Symlink(parentA, alias); e != nil {
		t.Fatal(e)
	}
	chosen := filepath.Join(alias, basename)
	if p, e := PlanFromSnapshot(context.Background(), chosen, true); e != nil || !p.VerifyDigest() || p.Profiles[0].LegacyID != "source1" {
		t.Fatal("ordinary stable configured alias cannot be reviewed", e)
	}
	p, e := planFromSnapshot(context.Background(), chosen, true, func() {
		if e := os.Remove(alias); e != nil {
			t.Fatal(e)
		}
		if e := os.Symlink(parentB, alias); e != nil {
			t.Fatal(e)
		}
	}, nil)
	if !errors.Is(e, ErrSourceChanged) || p.PlanSHA256 != "" {
		t.Fatal("original selected path no longer points to pinned directory; unexpectedly returned plan", e)
	}
}

func TestMatchingDigestRejectsBeforeSQLiteQuery(t *testing.T) {
	a := swapFixture(t, "source1", "Original approved")
	b := swapFixture(t, "source2", "Other snapshot")
	ctx := context.Background()
	p, e := PlanFromSnapshot(ctx, a, true)
	if e != nil {
		t.Fatal(e)
	}
	got, e := PlanFromSnapshotMatchingDigest(ctx, a, true, p.SourceSHA256)
	if e != nil || got.PlanSHA256 != p.PlanSHA256 {
		t.Fatal("same verified bytes rejected", e)
	}
	called := false
	got, e = planFromSnapshotDigest(ctx, b, true, p.SourceSHA256, func() { called = true }, nil)
	if !errors.Is(e, ErrSnapshotDigestMismatch) || called || got.PlanSHA256 != "" {
		t.Fatal("different snapshot reached SQLite", e)
	}
	if got, e = PlanFromSnapshotMatchingDigest(ctx, a, true, ""); !errors.Is(e, ErrSnapshotDigestMismatch) || got.PlanSHA256 != "" {
		t.Fatal("empty expected digest accepted", e)
	}
}
