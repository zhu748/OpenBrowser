package profileversions

import (
	"context"
	"errors"
	"os"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/profilebackup"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

func TestArchivedProfileBlocksVersionActionsAndStalesPriorRollbackStage(t *testing.T) {
	ctx := context.Background()
	f := createFixture(t)
	update, e := f.service.Update(ctx, f.profile.ID, f.profile.Revision, newRef, false)
	if e != nil {
		t.Fatal(e)
	}
	current := update.After
	stage, e := f.service.StageRollback(ctx, current.ID, current.Revision, update.Backup.ID, oldRef, false)
	if e != nil {
		t.Fatal(e)
	}
	arch, e := f.db.SetProfileArchived(ctx, current.ID, current.Revision, true)
	if e != nil {
		t.Fatal(e)
	}
	// A missing verifier cannot mask or bypass the archived refusal.
	f.service.kernels = fakeVerifier{}
	if r, e := f.service.Update(ctx, arch.ID, arch.Revision, newBeta, true); r.State == "published" || !errors.Is(e, profiledb.ErrProfileArchived) {
		t.Fatal(r, e)
	}
	if r, e := f.service.StageRollback(ctx, arch.ID, arch.Revision, update.Backup.ID, oldRef, false); r != (profilebackup.StagedRestore{}) || !errors.Is(e, profiledb.ErrProfileArchived) {
		t.Fatal(r, e)
	}
	if r, e := f.service.ApplyRollback(ctx, arch.ID, arch.Revision, update.Backup.ID, stage.ID, oldRef, false); r.State == "published" || !errors.Is(e, profiledb.ErrProfileArchived) {
		t.Fatal(r, e)
	}
	if m, e := f.backup.VerifyForProfile(ctx, arch.ID, update.Backup.ID); e != nil || m != update.Backup {
		t.Fatal(m, e)
	}
	restored, e := f.db.SetProfileArchived(ctx, arch.ID, arch.Revision, false)
	if e != nil || restored.DataDirID != current.DataDirID || restored.ProfileDraft.Pin() != current.ProfileDraft.Pin() {
		t.Fatal(restored, e)
	}
	f.service.kernels = fixtureVerifier()
	// Archive and restore both advance the revision, so a previously staged
	// rollback cannot be replayed against the newly restored active profile.
	if r, e := f.service.ApplyRollback(ctx, restored.ID, restored.Revision, update.Backup.ID, stage.ID, oldRef, false); r.State == "published" || !errors.Is(e, profilebackup.ErrInvalid) {
		t.Fatal(r, e)
	}
	if actual, e := f.db.GetProfile(restored.ID); e != nil || actual != restored {
		t.Fatal(actual, e)
	}
	rows, e := f.backup.Inventory(ctx)
	if e != nil || len(rows) != 1 {
		t.Fatal(rows, e)
	}
	dirs, e := os.ReadDir(f.db.DataRoot())
	if e != nil || len(dirs) != 2 {
		t.Fatal(dirs, e)
	}
}
