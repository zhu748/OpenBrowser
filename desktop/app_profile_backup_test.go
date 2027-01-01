package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
	"github.com/zhu748/OpenBrowser/desktop/internal/profilebackup"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

func manualBackupFixture(t *testing.T) (*App, *profiledb.Store, profiledb.Profile, string) {
	t.Helper()
	db, e := profiledb.Open(filepath.Join(t.TempDir(), "profiles"))
	if e != nil {
		t.Fatal(e)
	}
	a := NewApp(catalogFixture{})
	a.profiles.store = db
	t.Cleanup(func() { a.shutdown(context.Background()) })
	p, e := db.CreateProfile(profiledb.ProfileDraft{Name: "Synthetic private display name", Family: profiledb.Chromium, Version: "158.0.0.1", KernelDigest: strings.Repeat("a", 64)})
	if e != nil {
		t.Fatal(e)
	}
	dir, e := db.PrepareDataDir(p.ID, p.Revision)
	if e != nil {
		t.Fatal(e)
	}
	return a, db, p, dir
}

func TestPreviewManualBackupCreatesPrivateCopyAndSafeReceipt(t *testing.T) {
	a, db, p, dir := manualBackupFixture(t)
	file := filepath.Join(dir, "synthetic-private-file.txt")
	first := "inert synthetic backup bytes"
	if e := os.WriteFile(file, []byte(first), 0600); e != nil {
		t.Fatal(e)
	}
	r, e := a.CreatePreviewProfileBackup(p.ID, p.Revision)
	if e != nil || r.DurabilityUncertain || !previewBackupIDPattern.MatchString(r.Backup.ID) || r.Backup.ProfileID != p.ID || r.Backup.Family != string(p.Family) || r.Backup.Version != p.Version || r.Backup.KernelDigest != p.KernelDigest || r.Backup.Revision != p.Revision || r.Backup.Bytes != int64(len(first)) {
		t.Fatal(r, e)
	}
	if _, e := time.Parse(time.RFC3339Nano, r.Backup.CreatedAt); e != nil {
		t.Fatal(e)
	}
	wire, e := json.Marshal(r)
	if e != nil {
		t.Fatal(e)
	}
	for _, forbidden := range []string{p.DataDirID, p.Name, first, filepath.Base(file), "dataDirId", "payloadSHA256", "manifestSHA256", "path"} {
		if strings.Contains(string(wire), forbidden) {
			t.Fatal("non-public backup material in receipt")
		}
	}
	if got, e := a.VerifyPreviewProfileBackup(p.ID, r.Backup.ID); e != nil || got != r.Backup {
		t.Fatal(got, e)
	}
	if history, e := a.ListPreviewBackups(p.ID); e != nil || history.Unrecognized != 0 || len(history.Backups) != 1 || history.Backups[0] != r.Backup {
		t.Fatal("history not available without a kernel service", history, e)
	}
	if a.tasks.store != nil || a.processes.manager != nil {
		t.Fatal("backup, history or verify accessed kernel service or launched a process")
	}
	// An unavailable verifier/corrupt install inventory cannot prevent a
	// stopped local backup or reading its private history.
	a.tasks.store = &installFixture{vals: []kernels.Installed{{Ref: kernels.InstallRef{Kernel: kernels.FingerprintChromium, SHA256: p.KernelDigest}, Tag: p.Version, Integrity: "corrupt"}}}
	// Another explicit backup at the same metadata revision is a distinct
	// private copy; no overwrite or hidden revision advancement.
	second := "second inert synthetic snapshot"
	if e = os.WriteFile(file, []byte(second), 0600); e != nil {
		t.Fatal(e)
	}
	r2, e := a.CreatePreviewProfileBackup(p.ID, p.Revision)
	if e != nil || r2.DurabilityUncertain || r2.Backup.ID == r.Backup.ID || r2.Backup.Revision != p.Revision || r2.Backup.Bytes != int64(len(second)) {
		t.Fatal(r2, e)
	}
	if old, e := a.VerifyPreviewProfileBackup(p.ID, r.Backup.ID); e != nil || old != r.Backup {
		t.Fatal("first backup overwritten", old, e)
	}
	if got, e := db.GetProfile(p.ID); e != nil || got != p {
		t.Fatal("backup changed profile", got, e)
	}
	if b, e := os.ReadFile(file); e != nil || string(b) != second {
		t.Fatal("backup changed source", e)
	}
	if history, e := a.ListPreviewBackups(p.ID); e != nil || history.Unrecognized != 0 || len(history.Backups) != 2 {
		t.Fatal("history not available with corrupt installed generation", history, e)
	}
	if a.processes.manager != nil {
		t.Fatal("backup launched a process")
	}
	backups, e := profilebackup.New(db)
	if e != nil {
		t.Fatal(e)
	}
	rows, e := backups.Inventory(context.Background())
	if e != nil || len(rows) != 2 {
		t.Fatal("unexpected synthetic backup inventory", e, len(rows))
	}
}

func TestPreviewManualBackupRefusesInvalidStaleBusyAndRecovery(t *testing.T) {
	a, db, p, dir := manualBackupFixture(t)
	if r, e := a.CreatePreviewProfileBackup("../outside", p.Revision); !errors.Is(e, profilebackup.ErrInvalid) || r != (PreviewBackupReceipt{}) {
		t.Fatal(r, e)
	}
	if r, e := a.CreatePreviewProfileBackup(p.ID, 0); !errors.Is(e, profilebackup.ErrInvalid) || r != (PreviewBackupReceipt{}) {
		t.Fatal(r, e)
	}
	if r, e := a.CreatePreviewProfileBackup(p.ID, p.Revision+1); !errors.Is(e, profiledb.ErrStale) || r != (PreviewBackupReceipt{}) {
		t.Fatal(r, e)
	}
	lease, e := processes.AcquireStoppedDataLease(db.DataRoot(), dir)
	if e != nil {
		t.Fatal(e)
	}
	if r, e := a.CreatePreviewProfileBackup(p.ID, p.Revision); !errors.Is(e, processes.ErrBusy) || r != (PreviewBackupReceipt{}) {
		_ = lease.Close()
		t.Fatal("leased profile copied", r, e)
	}
	if e = lease.Close(); e != nil {
		t.Fatal(e)
	}
	marker := filepath.Join(dir, ".openbrowser-supervisor.pending")
	if e = os.WriteFile(marker, []byte("inert unresolved recovery fixture"), 0600); e != nil {
		t.Fatal(e)
	}
	if r, e := a.CreatePreviewProfileBackup(p.ID, p.Revision); !errors.Is(e, processes.ErrRecoveryRequired) || r != (PreviewBackupReceipt{}) {
		t.Fatal("uncertain recovery profile copied", r, e)
	}
	backups, e := profilebackup.New(db)
	if e != nil {
		t.Fatal(e)
	}
	rows, e := backups.Inventory(context.Background())
	if e != nil || len(rows) != 0 {
		t.Fatal("failed requests published a backup", e, len(rows))
	}
	if b, e := os.ReadFile(marker); e != nil || string(b) != "inert unresolved recovery fixture" {
		t.Fatal("recovery marker altered", e)
	}
}

func TestPreviewBackupVerifyOtherProfileAndCorruptSelectedCopy(t *testing.T) {
	a, db, p, dir := manualBackupFixture(t)
	if e := os.WriteFile(filepath.Join(dir, "fixture.txt"), []byte("synthetic original"), 0600); e != nil {
		t.Fatal(e)
	}
	r, e := a.CreatePreviewProfileBackup(p.ID, p.Revision)
	if e != nil {
		t.Fatal(e)
	}
	other, e := db.CreateProfile(p.ProfileDraft)
	if e != nil {
		t.Fatal(e)
	}
	if got, e := a.VerifyPreviewProfileBackup(other.ID, r.Backup.ID); !errors.Is(e, profilebackup.ErrInvalid) || got != (PreviewBackup{}) {
		t.Fatal("cross-profile backup receipt", got, e)
	}
	if history, e := a.ListPreviewBackups(other.ID); e != nil || history.Backups == nil || len(history.Backups) != 0 {
		t.Fatal("cross-profile history leakage", history, e)
	}
	payload := filepath.Join(filepath.Dir(db.DataRoot()), "browser-backups-v1", "snapshots", r.Backup.ID, "payload", "fixture.txt")
	if e = os.WriteFile(payload, []byte("synthetic corruption"), 0600); e != nil {
		t.Fatal(e)
	}
	if got, e := a.VerifyPreviewProfileBackup(p.ID, r.Backup.ID); !errors.Is(e, profilebackup.ErrIntegrity) || got != (PreviewBackup{}) || strings.Contains(e.Error(), payload) {
		t.Fatal("corrupt backup verification receipt or raw path", got, e)
	}
	if got, e := a.VerifyPreviewProfileBackup(p.ID, "../outside"); !errors.Is(e, profilebackup.ErrInvalid) || got != (PreviewBackup{}) {
		t.Fatal(got, e)
	}
}

func TestPreviewBackupPublicationReceiptBoundary(t *testing.T) {
	_, db, p, _ := manualBackupFixture(t)
	backups, e := profilebackup.New(db)
	if e != nil {
		t.Fatal(e)
	}
	m, e := backups.Create(context.Background(), p.ID, p.Revision)
	if e != nil {
		t.Fatal(e)
	}
	private := "synthetic private path and payload"
	if r, e := previewBackupResult(p, m, fmt.Errorf("%w: %s", profilebackup.ErrDurabilityUncertain, private)); e != nil || !r.DurabilityUncertain || r.Backup != backupView(m) {
		t.Fatal("known visible copy lost", r, e)
	}
	uncertain := errors.Join(fmt.Errorf("%w: %s", profilebackup.ErrPublicationUnconfirmed, private), profilebackup.ErrDurabilityUncertain)
	if r, e := previewBackupResult(p, m, uncertain); e != profilebackup.ErrPublicationUnconfirmed || r != (PreviewBackupReceipt{}) {
		t.Fatal("unknown publication produced a receipt", r, e)
	}
	if r, e := previewBackupResult(p, m, errors.New(private)); e != errPreviewBackupUnavailable || r != (PreviewBackupReceipt{}) {
		t.Fatal("unknown error leaked", r, e)
	}
	m.DataDirID = strings.Repeat("f", 32)
	if r, e := previewBackupResult(p, m, nil); e != profilebackup.ErrPublicationUnconfirmed || r != (PreviewBackupReceipt{}) {
		t.Fatal("mismatched generation receipt accepted", r, e)
	}
}
