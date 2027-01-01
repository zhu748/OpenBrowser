package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

func atomicSnapshotFixture(t *testing.T) (*App, *profiledb.Store, string) {
	t.Helper()
	root := filepath.Join(t.TempDir(), "profiles")
	s, e := profiledb.Open(root)
	if e != nil {
		t.Fatal(e)
	}
	a := NewApp(catalogFixture{})
	a.profiles.store = s
	t.Cleanup(func() { a.shutdown(context.Background()) })
	return a, s, root
}

func snapshotTestFile(t *testing.T, p string) []byte {
	t.Helper()
	b, e := os.ReadFile(p)
	if e != nil {
		t.Fatal(e)
	}
	return b
}

// Descriptor-based Stat snapshots file identity immediately on Windows; an
// ordinary pathname Stat there may defer its ID lookup until SameFile.
func snapshotTestInfo(t *testing.T, p string) os.FileInfo {
	t.Helper()
	f, e := os.Open(p)
	if e != nil {
		t.Fatal(e)
	}
	info, e := f.Stat()
	closeErr := f.Close()
	if e != nil || closeErr != nil {
		t.Fatal(e, closeErr)
	}
	return info
}

func TestGetPreviewProfileSnapshotMetadataOnly(t *testing.T) {
	a, s, root := atomicSnapshotFixture(t)
	activeGroup, e := s.CreateGroup("Active group")
	if e != nil {
		t.Fatal(e)
	}
	archiveGroup, e := s.CreateGroup("Retained group")
	if e != nil {
		t.Fatal(e)
	}
	d := profiledb.ProfileDraft{Name: "Synthetic local profile", GroupID: activeGroup.ID, Family: profiledb.Chromium, Version: "158.0.0.1", KernelDigest: strings.Repeat("a", 64)}
	p, e := s.CreateProfile(d)
	if e != nil {
		t.Fatal(e)
	}
	p, e = s.SetProfileFavorite(p.ID, p.Revision, true)
	if e != nil {
		t.Fatal(e)
	}
	p, e = s.SetProfileRemark(p.ID, p.Revision, "Local display note")
	if e != nil {
		t.Fatal(e)
	}
	activeDir, e := s.PrepareDataDir(p.ID, p.Revision)
	if e != nil {
		t.Fatal(e)
	}
	marker := filepath.Join(activeDir, "synthetic-private-browser-data")
	recovery := filepath.Join(activeDir, ".openbrowser-supervisor.pending")
	for path, body := range map[string]string{marker: "PRIVATE_SYNTHETIC_BROWSER_BYTES", recovery: "PRIVATE_SYNTHETIC_RECOVERY"} {
		if e := os.WriteFile(path, []byte(body), 0600); e != nil {
			t.Fatal(e)
		}
	}
	d.Name = "Archived synthetic only"
	d.GroupID = archiveGroup.ID
	archived, e := s.CreateProfile(d)
	if e != nil {
		t.Fatal(e)
	}
	archived, e = s.SetProfileRemark(archived.ID, archived.Revision, "Separate archived note")
	if e != nil {
		t.Fatal(e)
	}
	archived, e = s.SetProfileArchived(context.Background(), archived.ID, archived.Revision, true)
	if e != nil {
		t.Fatal(e)
	}
	statePath := filepath.Join(root, "preview-profiles-v1.json")
	before := snapshotTestFile(t, statePath)
	stateInfo := snapshotTestInfo(t, statePath)
	// Metadata observation must not take the long-running business lock
	// used by version/backup/process operations.
	type result struct {
		value PreviewProfileSnapshot
		err   error
	}
	ready := make(chan result, 1)
	a.profiles.operations.Lock()
	go func() {
		value, err := a.GetPreviewProfileSnapshot()
		ready <- result{value, err}
	}()
	var r result
	select {
	case r = <-ready:
		a.profiles.operations.Unlock()
	case <-time.After(5 * time.Second):
		a.profiles.operations.Unlock()
		t.Fatal("read waited for unrelated business-operation lock")
	}
	out, e := r.value, r.err
	if e != nil || out.Consistency != "atomic" || !slices.Equal(out.Profiles, []ProfileView{profileView(p)}) || len(out.Groups) != 2 ||
		!slices.Contains(out.Groups, activeGroup) || !slices.Contains(out.Groups, archiveGroup) {
		t.Fatal("wrong atomic active catalog", e)
	}
	// Compatibility methods remain available and have their old scope.
	rows, e := a.ListProfiles()
	if e != nil || !slices.Equal(rows, out.Profiles) {
		t.Fatal("legacy active list changed", e)
	}
	groups, e := a.ListGroups()
	if e != nil || !slices.Equal(groups, out.Groups) {
		t.Fatal("legacy group list changed", e)
	}
	archivedRows, e := a.ListArchivedPreviewProfiles()
	if e != nil || !slices.Equal(archivedRows, []ProfileView{profileView(archived)}) {
		t.Fatal("legacy archived list changed", e)
	}

	raw, e := json.Marshal(out)
	if e != nil {
		t.Fatal(e)
	}
	for _, private := range []string{root, activeDir, p.DataDirID, archived.DataDirID, archived.ID, archived.Name, archived.Remark, "dataDirId", "PRIVATE_SYNTHETIC_BROWSER_BYTES", "PRIVATE_SYNTHETIC_RECOVERY"} {
		if bytes.Contains(raw, []byte(private)) {
			t.Fatal("snapshot DTO exposed archived/private payload or path")
		}
	}
	var shape map[string]json.RawMessage
	if e = json.Unmarshal(raw, &shape); e != nil || len(shape) != 3 || string(shape["consistency"]) != `"atomic"` {
		t.Fatal("unexpected snapshot DTO envelope", e)
	}
	var profileFields, groupFields []map[string]json.RawMessage
	if e = json.Unmarshal(shape["profiles"], &profileFields); e != nil || len(profileFields) != 1 ||
		len(profileFields[0]) != 12 || string(profileFields[0]["previewNumber"]) != "1" || string(profileFields[0]["archived"]) != "false" || string(profileFields[0]["openBlankPage"]) != "false" ||
		string(profileFields[0]["favorite"]) != "true" || string(profileFields[0]["remark"]) != `"Local display note"` {
		t.Fatal("active DTO omitted explicit display/partition metadata", e)
	}
	for _, name := range []string{"id", "name", "groupId", "family", "version", "kernelDigest", "revision", "previewNumber", "favorite", "remark", "archived", "openBlankPage"} {
		if _, ok := profileFields[0][name]; !ok {
			t.Fatal("active DTO missing expected field", name)
		}
	}
	if e = json.Unmarshal(shape["groups"], &groupFields); e != nil || len(groupFields) != 2 {
		t.Fatal("group DTO missing", e)
	}
	for _, group := range groupFields {
		if len(group) != 3 || group["id"] == nil || group["name"] == nil || group["revision"] == nil {
			t.Fatal("group DTO not limited to ID/name/revision")
		}
	}
	afterInfo := snapshotTestInfo(t, statePath)
	if !os.SameFile(stateInfo, afterInfo) || !stateInfo.ModTime().Equal(afterInfo.ModTime()) || !bytes.Equal(before, snapshotTestFile(t, statePath)) {
		t.Fatal("read rewrote profile state")
	}
	if got := string(snapshotTestFile(t, marker)); got != "PRIVATE_SYNTHETIC_BROWSER_BYTES" {
		t.Fatal("read altered browser payload")
	}
	if got := string(snapshotTestFile(t, recovery)); got != "PRIVATE_SYNTHETIC_RECOVERY" {
		t.Fatal("read altered recovery state")
	}
	if a.tasks.store != nil || a.processes.manager != nil {
		t.Fatal("read initialized kernel/process services")
	}
	if got, e := s.GetProfile(p.ID); e != nil || got != p {
		t.Fatal("read mutated profile metadata", e)
	}
}

func TestGetPreviewProfileSnapshotExplicitEmptyAndUnknown(t *testing.T) {
	t.Run("empty catalog", func(t *testing.T) {
		a, _, _ := atomicSnapshotFixture(t)
		out, e := a.GetPreviewProfileSnapshot()
		raw, marshalErr := json.Marshal(out)
		if e != nil || marshalErr != nil || string(raw) != `{"profiles":[],"groups":[],"consistency":"atomic"}` {
			t.Fatal("successful empty snapshot must be explicit", e, marshalErr)
		}
	})
	t.Run("closed store", func(t *testing.T) {
		a, s, _ := atomicSnapshotFixture(t)
		if e := s.Close(); e != nil {
			t.Fatal(e)
		}
		if out, e := a.GetPreviewProfileSnapshot(); !errors.Is(e, profiledb.ErrClosed) || out.Profiles != nil || out.Groups != nil || out.Consistency != "" {
			t.Fatal("closed store reported an atomic empty result", e)
		}
	})
	t.Run("canceled app", func(t *testing.T) {
		a, _, _ := atomicSnapshotFixture(t)
		a.cancel()
		if out, e := a.GetPreviewProfileSnapshot(); !errors.Is(e, context.Canceled) || out.Profiles != nil || out.Groups != nil || out.Consistency != "" {
			t.Fatal("canceled app reported an atomic empty result", e)
		}
	})
	t.Run("invalid visible metadata", func(t *testing.T) {
		a, s, root := atomicSnapshotFixture(t)
		if _, e := s.CreateGroup("Synthetic group"); e != nil {
			t.Fatal(e)
		}
		path := filepath.Join(root, "preview-profiles-v1.json")
		b := snapshotTestFile(t, path)
		tampered := bytes.Replace(b, []byte("Synthetic group"), []byte("Different group"), 1)
		if bytes.Equal(b, tampered) {
			t.Fatal("bad fixture")
		}
		if e := os.WriteFile(path, tampered, 0600); e != nil {
			t.Fatal(e)
		}
		out, e := a.GetPreviewProfileSnapshot()
		if e != profiledb.ErrCorrupt || out.Profiles != nil || out.Groups != nil || out.Consistency != "" || strings.Contains(e.Error(), root) {
			t.Fatal("invalid state escaped as an atomic receipt or raw path", e)
		}
		if !bytes.Equal(tampered, snapshotTestFile(t, path)) {
			t.Fatal("read overwrote a substituted state")
		}
	})
	if e := profileMetadataBoundaryError(fmt.Errorf("%w: /private/synthetic-path", profiledb.ErrCorrupt)); e != profiledb.ErrCorrupt {
		t.Fatal("static metadata boundary lost semantic error")
	}
	if e := profileMetadataBoundaryError(errors.New("/private/synthetic-path")); e != errPreviewProfileMetadataUnavailable {
		t.Fatal("static metadata boundary leaked raw error")
	}
}
