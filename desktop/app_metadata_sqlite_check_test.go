package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

func TestPreviewMetadataSQLiteCheckNoInitAndReadback(t *testing.T) {
	a := NewApp(nil)
	defer a.cancel()
	if got := a.CheckPreviewMetadataSQLite(); got.Status != "unavailable" || got.Counts != nil || a.profiles.store != nil || a.workspaceCatalog.store != nil {
		t.Fatal("check initialized a service", got)
	}
	root := filepath.Join(t.TempDir(), "profiles")
	s, e := profiledb.Open(root)
	if e != nil {
		t.Fatal(e)
	}
	defer s.Close()
	a.profiles.store = s
	g, e := s.CreateGroup("Sensitive fixture name")
	if e != nil {
		t.Fatal(e)
	}
	d := profiledb.ProfileDraft{Name: "Fixture profile not disclosed", GroupID: g.ID, Family: profiledb.Chromium, Version: "1.0.0", KernelDigest: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}
	p, e := s.CreateProfile(d)
	if e != nil {
		t.Fatal(e)
	}
	p, e = s.SetProfileArchived(t.Context(), p.ID, p.Revision, true)
	if e != nil {
		t.Fatal(e)
	}
	_, e = s.CreateProfile(d)
	if e != nil {
		t.Fatal(e)
	}
	source := filepath.Join(root, "preview-profiles-v1.json")
	before, e := os.ReadFile(source)
	if e != nil {
		t.Fatal(e)
	}
	entries, e := os.ReadDir(root)
	if e != nil {
		t.Fatal(e)
	}
	got := a.CheckPreviewMetadataSQLite()
	if got.Status != "verified" || got.SourceSchema != 2 || got.TargetSchema != 1 || got.Counts == nil || got.Counts.ActiveProfiles != 1 || got.Counts.ArchivedProfiles != 1 || got.Counts.Groups != 1 {
		t.Fatal(got)
	}
	raw, e := json.Marshal(got)
	if e != nil || bytes.Contains(raw, []byte("Fixture profile")) || bytes.Contains(raw, []byte("Sensitive fixture")) || bytes.Contains(raw, []byte(p.ID)) || bytes.Contains(raw, []byte(root)) {
		t.Fatal("non-aggregate data escaped", e)
	}
	after, e := os.ReadFile(source)
	if e != nil || !bytes.Equal(before, after) {
		t.Fatal("source changed", e)
	}
	afterEntries, e := os.ReadDir(root)
	if e != nil || len(entries) != len(afterEntries) {
		t.Fatal("new source files created", e)
	}
	for i, entry := range entries {
		if entry.Name() != afterEntries[i].Name() {
			t.Fatal("source layout changed")
		}
	}
	if a.workspaceCatalog.store != nil || a.processes.manager != nil {
		t.Fatal("unrelated services initialized")
	}
}
func TestPreviewMetadataSQLiteCheckMutationBusyAndShutdown(t *testing.T) {
	a := NewApp(nil)
	defer a.cancel()
	s, e := profiledb.Open(filepath.Join(t.TempDir(), "profiles"))
	if e != nil {
		t.Fatal(e)
	}
	defer s.Close()
	a.profiles.store = s
	a.profiles.operations.Lock()
	if got := a.CheckPreviewMetadataSQLite(); got.Status != "busy" || got.Counts != nil {
		t.Fatal(got)
	}
	a.profiles.operations.Unlock()
	// The real conversion uses no business lock. Concurrent write and another
	// heavy check can proceed/refuse independently, respectively.
	got := a.checkPreviewMetadataSQLite(func() {
		if other := a.CheckPreviewMetadataSQLite(); other.Status != "busy" || other.Counts != nil {
			t.Fatal(other)
		}
		if !a.profiles.operations.TryLock() {
			t.Fatal("conversion held operation lock")
		}
		defer a.profiles.operations.Unlock()
		if _, e := s.CreateGroup("Concurrent change"); e != nil {
			t.Fatal(e)
		}
	})
	if got.Status != "changed" || got.Counts != nil || got.SourceSchema != 0 {
		t.Fatal("stale result returned", got)
	}
	got = a.checkPreviewMetadataSQLite(func() { a.profiles.mu.Lock(); a.profiles.store = nil; a.profiles.mu.Unlock() })
	if got.Status != "changed" || got.Counts != nil {
		t.Fatal(got)
	}
	a.profiles.store = s
	a.cancel()
	if got = a.CheckPreviewMetadataSQLite(); got.Status != "unavailable" || got.Counts != nil {
		t.Fatal(got)
	}
}
