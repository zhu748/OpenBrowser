package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

func TestPreviewArchiveBindingsHideArchivedAndRetainReadOnlyHistory(t *testing.T) {
	a, db, p, dir := manualBackupFixture(t)
	file := filepath.Join(dir, "synthetic-browser-data")
	if e := os.WriteFile(file, []byte("original synthetic payload"), 0600); e != nil {
		t.Fatal(e)
	}
	backup, e := a.CreatePreviewProfileBackup(p.ID, p.Revision)
	if e != nil {
		t.Fatal(e)
	}
	arch, e := a.ArchivePreviewProfile(p.ID, p.Revision)
	if e != nil || arch.DurabilityUncertain || !arch.Profile.Archived || arch.Profile.Revision != p.Revision+1 {
		t.Fatal(arch, e)
	}
	expected := p
	expected.Archived = true
	expected.Revision++
	if stored, e := db.GetProfile(p.ID); e != nil || stored != expected {
		t.Fatal(stored, e)
	}
	if active, e := a.ListProfiles(); e != nil || active == nil || len(active) != 0 {
		t.Fatal(active, e)
	}
	if archived, e := a.ListArchivedPreviewProfiles(); e != nil || len(archived) != 1 || archived[0] != arch.Profile {
		t.Fatal(archived, e)
	}
	raw, _ := json.Marshal(arch)
	for _, private := range []string{p.DataDirID, dir, "dataDirId", "original synthetic payload"} {
		if strings.Contains(string(raw), private) {
			t.Fatal("archive receipt leaked a private path or payload")
		}
	}
	rev := arch.Profile.Revision
	if _, e := a.StartPreviewProfile(p.ID, rev); !errors.Is(e, profiledb.ErrProfileArchived) {
		t.Fatal(e)
	}
	newDigest := strings.Repeat("b", 64)
	if _, e := a.UpdatePreviewProfileKernel(p.ID, rev, string(kernels.FingerprintChromium), newDigest, false); !errors.Is(e, profiledb.ErrProfileArchived) {
		t.Fatal(e)
	}
	if _, e := a.StagePreviewProfileRollback(p.ID, rev, backup.Backup.ID, string(kernels.FingerprintChromium), p.KernelDigest, false); !errors.Is(e, profiledb.ErrProfileArchived) {
		t.Fatal(e)
	}
	if _, e := a.ApplyPreviewProfileRollback(p.ID, rev, backup.Backup.ID, strings.Repeat("c", 32), string(kernels.FingerprintChromium), p.KernelDigest, false); !errors.Is(e, profiledb.ErrProfileArchived) {
		t.Fatal(e)
	}
	if _, e := a.CreatePreviewProfileBackup(p.ID, rev); !errors.Is(e, profiledb.ErrProfileArchived) {
		t.Fatal(e)
	}
	if _, e := a.RenamePreviewProfile(p.ID, rev, "not allowed", ""); !errors.Is(e, profiledb.ErrProfileArchived) {
		t.Fatal(e)
	}
	if _, e := a.SetPreviewProfileFavorite(p.ID, rev, true); !errors.Is(e, profiledb.ErrProfileArchived) {
		t.Fatal(e)
	}
	if _, e := a.SetPreviewProfileRemark(p.ID, rev, "not allowed"); !errors.Is(e, profiledb.ErrProfileArchived) {
		t.Fatal(e)
	}
	if a.tasks.store != nil || a.processes.manager != nil {
		t.Fatal("archived action initialized kernels or a process manager")
	}
	// Even with an unresolved marker, existing sealed private copies remain
	// readable and verifiable; restoring the archived *live* profile does not.
	recovery := filepath.Join(dir, ".openbrowser-supervisor.pending")
	if e = os.WriteFile(recovery, []byte("synthetic recovery"), 0600); e != nil {
		t.Fatal(e)
	}
	if rows, e := a.ListPreviewRecoveries(); e != nil || len(rows) != 1 || rows[0] != (ProfileRecoveryView{p.ID, "required"}) {
		t.Fatal(rows, e)
	}
	if rows, e := a.ListPreviewBackups(p.ID); e != nil || rows.Unrecognized != 0 || len(rows.Backups) != 1 || rows.Backups[0] != backup.Backup {
		t.Fatal(rows, e)
	}
	if m, e := a.VerifyPreviewProfileBackup(p.ID, backup.Backup.ID); e != nil || m != backup.Backup {
		t.Fatal(m, e)
	}
	if r, e := a.RestoreArchivedPreviewProfile(p.ID, rev); r != (ProfileMutation{}) || !errors.Is(e, processes.ErrRecoveryRequired) {
		t.Fatal(r, e)
	}
	if e = os.Remove(recovery); e != nil {
		t.Fatal(e)
	}
	if r, e := a.RestoreArchivedPreviewProfile(p.ID, p.Revision); r != (ProfileMutation{}) || !errors.Is(e, profiledb.ErrStale) {
		t.Fatal(r, e)
	}
	restored, e := a.RestoreArchivedPreviewProfile(p.ID, rev)
	expected.Archived = false
	expected.Revision++
	if e != nil || restored.DurabilityUncertain || restored.Profile != profileView(expected) {
		t.Fatal(restored, e)
	}
	if rows, e := a.ListProfiles(); e != nil || len(rows) != 1 || rows[0] != restored.Profile {
		t.Fatal(rows, e)
	}
	if rows, e := a.ListArchivedPreviewProfiles(); e != nil || rows == nil || len(rows) != 0 {
		t.Fatal(rows, e)
	}
	if got, e := db.PrepareDataDir(p.ID, expected.Revision); e != nil || got != dir {
		t.Fatal(got, e)
	}
	if b, e := os.ReadFile(file); e != nil || string(b) != "original synthetic payload" {
		t.Fatal("restore changed browser bytes", e)
	}
	if a.tasks.store != nil || a.processes.manager != nil {
		t.Fatal("archive/restore launched or chose a kernel")
	}
}

func TestPreviewArchiveAndRestoreRejectKnownActiveOrUnresolvedSupervisor(t *testing.T) {
	a, db, p, _ := manualBackupFixture(t)
	m := &processFixture{}
	a.processes.manager = m
	for _, archived := range []bool{true, false} {
		for _, st := range []processes.Status{
			{ProfileID: p.ID, State: processes.Running},
			{ProfileID: p.ID, State: processes.Stopping},
			{ProfileID: p.ID, State: processes.Failed, CleanupUnconfirmed: true},
		} {
			m.statuses = []processes.Status{st}
			var r ProfileMutation
			var e error
			if archived {
				r, e = a.ArchivePreviewProfile(p.ID, p.Revision)
			} else {
				r, e = a.RestoreArchivedPreviewProfile(p.ID, p.Revision)
			}
			want := processes.ErrBusy
			if st.CleanupUnconfirmed {
				want = processes.ErrRecoveryRequired
			}
			if r != (ProfileMutation{}) || !errors.Is(e, want) {
				t.Fatal(r, e, want)
			}
			actual, e := db.GetProfile(p.ID)
			if e != nil || actual != p {
				t.Fatal(actual, e)
			}
		}
		m.statuses = nil
		var r ProfileMutation
		var e error
		if archived {
			r, e = a.ArchivePreviewProfile(p.ID, p.Revision)
		} else {
			r, e = a.RestoreArchivedPreviewProfile(p.ID, p.Revision)
		}
		if e != nil || r.Profile.Archived != archived || r.Profile.Revision != p.Revision+1 {
			t.Fatal(r, e)
		}
		p, e = db.GetProfile(p.ID)
		if e != nil {
			t.Fatal(e)
		}
	}
	if m.calls != 0 || m.stopped != "" || a.tasks.store != nil {
		t.Fatal("archive action launched or stopped process")
	}
}
func TestPreviewArchiveErrorBoundaryStaticAndCancellation(t *testing.T) {
	private := &os.PathError{Op: "open", Path: "SYNTHETIC_PRIVATE_ARCHIVE_PATH", Err: errors.New("fixture")}
	for _, sentinel := range []error{profiledb.ErrProfileArchived, profiledb.ErrArchiveTransition, profiledb.ErrStale, profiledb.ErrPublicationUnconfirmed, profiledb.ErrDurabilityUncertain, processes.ErrRecoveryRequired, processes.ErrLeaseChanged, context.Canceled, context.DeadlineExceeded} {
		if got := archiveBoundaryError(errors.Join(sentinel, private)); got != sentinel {
			t.Fatal(got)
		}
	}
	if got := archiveBoundaryError(private); got != errPreviewArchiveUnavailable {
		t.Fatal(got)
	}
	a, _, p, _ := manualBackupFixture(t)
	a.cancel()
	if got, e := a.ArchivePreviewProfile(p.ID, p.Revision); got != (ProfileMutation{}) || !errors.Is(e, context.Canceled) {
		t.Fatal(got, e)
	}
}

func TestPreviewArchiveReceiptRequiresExactRetainedDataAndKnownPublication(t *testing.T) {
	_, _, p, _ := manualBackupFixture(t)
	next := p
	next.Archived = true
	next.Revision++
	private := &os.PathError{Op: "sync", Path: "SYNTHETIC_PRIVATE_ARCHIVE_PATH", Err: errors.New("fixture")}
	if r, e := archiveResult(p, next, true, errors.Join(profiledb.ErrDurabilityUncertain, private)); e != nil || !r.DurabilityUncertain || r.Profile != profileView(next) {
		t.Fatal(r, e)
	}
	if r, e := archiveResult(p, next, true, errors.Join(profiledb.ErrPublicationUnconfirmed, profiledb.ErrDurabilityUncertain, private)); r != (ProfileMutation{}) || e != profiledb.ErrPublicationUnconfirmed {
		t.Fatal(r, e)
	}
	next.DataDirID = strings.Repeat("f", 32)
	if r, e := archiveResult(p, next, true, nil); r != (ProfileMutation{}) || e != profiledb.ErrPublicationUnconfirmed {
		t.Fatal(r, e)
	}
}
