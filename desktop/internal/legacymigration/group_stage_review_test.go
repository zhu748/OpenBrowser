package legacymigration

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestReviewGroupStageReconstructsExactApprovedRows(t *testing.T) {
	ctx := context.Background()
	src, p, original := groupStageFixture(t)
	dst := privateDir(t)
	r, e := StageGroupMetadata(ctx, src, dst, p.SourceSHA256, p.PlanSHA256, []string{"team-a"}, true)
	if !backupVisible(e) {
		t.Fatal(e)
	}
	path := filepath.Join(dst, GroupStageFilename)
	body := read(t, path)
	got, e := ReviewGroupStage(ctx, src, dst, p.SourceSHA256, p.PlanSHA256, r.ManifestSHA256)
	if e != nil || got.ManifestSHA256 != r.ManifestSHA256 || len(got.Groups) != 1 || got.Groups[0].LegacyID != "team-a" || got.Groups[0].Name != "团队 A" {
		t.Fatal("verified stage did not derive same row", got, e)
	}
	// Source and plan digest strings remain unchanged, but untrusted staged
	// names, IDs, or duplicate/unknown JSON fields cannot be trusted.
	for _, altered := range [][]byte{
		bytes.Replace(body, []byte("团队 A"), []byte("Unapproved replacement"), 1),
		bytes.Replace(body, []byte(got.Groups[0].TargetID), []byte(strings.Repeat("f", 32)), 1),
		bytes.Replace(body, []byte(`"schema":1`), []byte(`"schema":1,"schema":1`), 1),
		bytes.Replace(body, []byte(`"schema":1`), []byte(`"schema":1,"foreign":false`), 1),
	} {
		if bytes.Equal(altered, body) {
			t.Fatal("fixture mutation did not occur")
		}
		if e = os.WriteFile(path, altered, 0600); e != nil {
			t.Fatal(e)
		}
		review, e := ReviewGroupStage(ctx, src, dst, p.SourceSHA256, p.PlanSHA256, "")
		if !errors.Is(e, ErrGroupStageConflict) || review.ManifestSHA256 != "" {
			t.Fatal("forged rows accepted", e)
		}
		if !bytes.Equal(altered, read(t, path)) {
			t.Fatal("review modified untrusted file")
		}
	}
	if e = os.WriteFile(path, body, 0600); e != nil {
		t.Fatal(e)
	}
	if review, e := ReviewGroupStage(ctx, src, dst, p.SourceSHA256, p.PlanSHA256, strings.Repeat("0", 64)); !errors.Is(e, ErrGroupStageConflict) || review.ManifestSHA256 != "" {
		t.Fatal("wrong reviewed manifest digest accepted", e)
	}
	if !bytes.Equal(original, read(t, filepath.Join(src, BackupFilename))) || !bytes.Equal(body, read(t, path)) {
		t.Fatal("review mutated source or stage")
	}
}
