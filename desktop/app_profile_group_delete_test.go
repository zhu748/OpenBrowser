package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

func TestDeleteEmptyPreviewGroupExactReceiptAndNoProfileActions(t *testing.T) {
	a, db, p, dir := manualBackupFixture(t)
	file := filepath.Join(dir, "synthetic-retained-browser")
	if e := os.WriteFile(file, []byte("preserved ungrouped data"), 0600); e != nil {
		t.Fatal(e)
	}
	empty, e := db.CreateGroup("Synthetic empty group")
	if e != nil {
		t.Fatal(e)
	}
	activeGroup, e := db.CreateGroup("Synthetic referenced group")
	if e != nil {
		t.Fatal(e)
	}
	archiveGroup, e := db.CreateGroup("Synthetic archived group")
	if e != nil {
		t.Fatal(e)
	}
	d := p.ProfileDraft
	d.GroupID = activeGroup.ID
	active, e := db.CreateProfile(d)
	if e != nil {
		t.Fatal(e)
	}
	d.GroupID = archiveGroup.ID
	old, e := db.CreateProfile(d)
	if e != nil {
		t.Fatal(e)
	}
	activeDir, e := db.PrepareDataDir(active.ID, active.Revision)
	if e != nil {
		t.Fatal(e)
	}
	oldDir, e := db.PrepareDataDir(old.ID, old.Revision)
	if e != nil {
		t.Fatal(e)
	}
	for path, text := range map[string]string{activeDir: "preserved active", oldDir: "preserved archived"} {
		if e = os.WriteFile(filepath.Join(path, "fixture"), []byte(text), 0600); e != nil {
			t.Fatal(e)
		}
	}
	archived, e := db.SetProfileArchived(context.Background(), old.ID, old.Revision, true)
	if e != nil {
		t.Fatal(e)
	}
	for _, tt := range []struct {
		id   string
		rev  uint64
		want error
	}{
		{activeGroup.ID, activeGroup.Revision, profiledb.ErrGroupInUse},
		{archiveGroup.ID, archiveGroup.Revision, profiledb.ErrGroupInUse},
		{empty.ID, empty.Revision + 1, profiledb.ErrStale},
		{"../invalid", 1, profiledb.ErrInvalid}, {empty.ID, 0, profiledb.ErrInvalid},
		{strings.Repeat("0", 32), 1, profiledb.ErrNotFound},
	} {
		if r, e := a.DeleteEmptyPreviewGroup(tt.id, tt.rev); r != (EmptyGroupDeletion{}) || e != tt.want {
			t.Fatal(r, e, tt.want)
		}
	}
	r, e := a.DeleteEmptyPreviewGroup(empty.ID, empty.Revision)
	if e != nil || r != (EmptyGroupDeletion{ID: empty.ID, Deleted: true, DurabilityUncertain: false}) {
		t.Fatal(r, e)
	}
	raw, e := json.Marshal(r)
	if e != nil || string(raw) != `{"id":"`+empty.ID+`","deleted":true,"durabilityUncertain":false}` {
		t.Fatal(string(raw), e)
	}
	if _, e = db.GetGroup(empty.ID); !errors.Is(e, profiledb.ErrNotFound) {
		t.Fatal(e)
	}
	for _, want := range []profiledb.Profile{p, active, archived} {
		if actual, e := db.GetProfile(want.ID); e != nil || actual != want {
			t.Fatal(actual, e)
		}
	}
	for path, text := range map[string]string{file: "preserved ungrouped data", filepath.Join(activeDir, "fixture"): "preserved active", filepath.Join(oldDir, "fixture"): "preserved archived"} {
		if b, e := os.ReadFile(path); e != nil || string(b) != text {
			t.Fatal("profile data altered", e)
		}
	}
	if a.tasks.store != nil || a.processes.manager != nil {
		t.Fatal("empty deletion initiated a kernel/browser operation")
	}
	if got, e := a.DeleteEmptyPreviewGroup(empty.ID, empty.Revision); got != (EmptyGroupDeletion{}) || e != profiledb.ErrNotFound {
		t.Fatal(got, e)
	}
}

func TestDeleteEmptyPreviewGroupCancellationAndStaticReceiptProjection(t *testing.T) {
	a, db, _, _ := manualBackupFixture(t)
	g, e := db.CreateGroup("Synthetic empty cancelled")
	if e != nil {
		t.Fatal(e)
	}
	a.profiles.operations.Lock()
	began := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		close(began)
		got, e := a.DeleteEmptyPreviewGroup(g.ID, g.Revision)
		if got != (EmptyGroupDeletion{}) {
			done <- errors.New("unexpected receipt")
			return
		}
		done <- e
	}()
	<-began
	a.cancel()
	a.profiles.operations.Unlock()
	if e = <-done; e != context.Canceled {
		t.Fatal(e)
	}
	if got, e := db.GetGroup(g.ID); e != nil || got != g {
		t.Fatal(got, e)
	}
	private := &os.PathError{Op: "sync", Path: "SYNTHETIC_PRIVATE_GROUP_PATH", Err: errors.New("fixture")}
	for _, sentinel := range []error{profiledb.ErrStale, profiledb.ErrGroupInUse, profiledb.ErrInvalid, profiledb.ErrNotFound, profiledb.ErrCorrupt, profiledb.ErrPublicationUnconfirmed, context.Canceled, context.DeadlineExceeded} {
		if got := emptyGroupDeleteBoundaryError(errors.Join(sentinel, private)); got != sentinel {
			t.Fatal(got)
		}
	}
	if got := emptyGroupDeleteBoundaryError(private); got != errPreviewEmptyGroupDeleteUnavailable {
		t.Fatal(got)
	}
	if r, e := emptyGroupDeletionResult(g.ID, errors.Join(profiledb.ErrPublicationUnconfirmed, profiledb.ErrDurabilityUncertain, private)); r != (EmptyGroupDeletion{}) || e != profiledb.ErrPublicationUnconfirmed {
		t.Fatal(r, e)
	}
	if r, e := emptyGroupDeletionResult(g.ID, errors.Join(profiledb.ErrDurabilityUncertain, private)); e != nil || r != (EmptyGroupDeletion{ID: g.ID, Deleted: true, DurabilityUncertain: true}) {
		t.Fatal(r, e)
	}
	if r, e := emptyGroupDeletionResult(g.ID, private); r != (EmptyGroupDeletion{}) || e != errPreviewEmptyGroupDeleteUnavailable {
		t.Fatal(r, e)
	}
}
