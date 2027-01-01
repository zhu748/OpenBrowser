package main

import (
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

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
	"github.com/zhu748/OpenBrowser/desktop/internal/workspacecatalog"
)

// Fake only the catalog storage seam and process receipt, not app active-ID
// metadata/CAS enforcement or launch identity admission.
type catalogFixtureStore struct {
	entries                          map[string]workspacecatalog.Entry
	readCalls, setCalls, recordCalls int
	readErr, setErr, historyErr      error
	alterRead                        func(map[string]workspacecatalog.Entry)
	closed                           bool
}

func (s *catalogFixtureStore) Read(ids []string) (map[string]workspacecatalog.Entry, error) {
	s.readCalls++
	if s.readErr != nil {
		return nil, s.readErr
	}
	out := make(map[string]workspacecatalog.Entry, len(ids))
	for _, id := range ids {
		e := s.entries[id]
		e.Tags = append([]string{}, e.Tags...)
		out[id] = e
	}
	if s.alterRead != nil {
		s.alterRead(out)
	}
	return out, nil
}
func (s *catalogFixtureStore) SetTagsContext(_ context.Context, id string, expected uint64, tags []string) (workspacecatalog.Entry, error) {
	s.setCalls++
	e := s.entries[id]
	if e.TagRevision != expected {
		return workspacecatalog.Entry{}, workspacecatalog.ErrConflict
	}
	if s.setErr != nil && !errors.Is(s.setErr, workspacecatalog.ErrDurability) {
		return workspacecatalog.Entry{}, s.setErr
	}
	if !slices.Equal(tags, e.Tags) {
		e.TagRevision++
		e.Tags = append([]string{}, tags...)
		s.entries[id] = e
	}
	e.Tags = append([]string{}, e.Tags...)
	return e, s.setErr
}
func (s *catalogFixtureStore) RecordObservedStartContext(_ context.Context, id string, started time.Time) error {
	s.recordCalls++
	if s.historyErr != nil {
		return s.historyErr
	}
	e := s.entries[id]
	e.LastOpenedUTC = started.UTC().Format(time.RFC3339Nano)
	e.Tags = append([]string{}, e.Tags...)
	s.entries[id] = e
	return nil
}
func (s *catalogFixtureStore) Close() error { s.closed = true; return nil }
func workspaceTestProfile(t *testing.T, s *profiledb.Store, name string) profiledb.Profile {
	t.Helper()
	p, e := s.CreateProfile(profiledb.ProfileDraft{Name: name, Family: profiledb.Chromium, Version: "158.0.0.1", KernelDigest: strings.Repeat("e", 64)})
	if e != nil {
		t.Fatal(e)
	}
	return p
}
func newWorkspaceAppFixture(t *testing.T) (*App, *profiledb.Store, *catalogFixtureStore) {
	t.Helper()
	a, s, _ := atomicSnapshotFixture(t)
	c := &catalogFixtureStore{entries: make(map[string]workspacecatalog.Entry)}
	a.workspaceCatalog.store = c
	return a, s, c
}

func TestWorkspaceCatalogOnlyCurrentActiveMetadata(t *testing.T) {
	a, s, c := newWorkspaceAppFixture(t)
	p := workspaceTestProfile(t, s, "First")
	q := workspaceTestProfile(t, s, "Second")
	arch := workspaceTestProfile(t, s, "Archived")
	arch, e := s.SetProfileArchived(t.Context(), arch.ID, arch.Revision, true)
	if e != nil {
		t.Fatal(e)
	}
	c.entries[arch.ID] = workspacecatalog.Entry{Tags: []string{"ARCHIVED_PRIVATE_LABEL"}, TagRevision: 1}
	out, e := a.GetPreviewProfileSnapshot()
	if e != nil || out.Catalog == nil || out.Consistency != "atomic" || out.Catalog.Source != workspaceCatalogSource || len(out.Catalog.Rows) != 2 || c.readCalls != 1 {
		t.Fatal(out, e)
	}
	for _, row := range out.Catalog.Rows {
		if row.ID != p.ID && row.ID != q.ID || row.Tags == nil || len(row.Tags) != 0 || row.TagRevision != 0 || row.LastOpenedUTC != "" {
			t.Fatal("unexpected initial row", row)
		}
	}
	wire, e := json.Marshal(out)
	if e != nil || strings.Contains(string(wire), arch.ID) || strings.Contains(string(wire), "ARCHIVED_PRIVATE_LABEL") || strings.Contains(string(wire), p.DataDirID) {
		t.Fatal("archived or local payload leaked", e)
	}
	calls := c.readCalls
	for _, ids := range [][]string{nil, {p.ID, p.ID}, {"../invalid"}, {arch.ID}, {strings.Repeat("a", 32), p.ID}} {
		if got, e := a.ListPreviewProfileCatalog(ids); e == nil || got.Rows != nil {
			t.Fatal("invalid scope accepted", e)
		}
	}
	if c.readCalls != calls {
		t.Fatal("invalid IDs reached catalog storage")
	}
	rows, e := a.ListPreviewProfileCatalog([]string{q.ID, p.ID})
	if e != nil || len(rows.Rows) != 2 || rows.Rows[0].ID != q.ID || rows.Rows[1].ID != p.ID {
		t.Fatal("exact ordered rows", e)
	}
	empty, e := a.ListPreviewProfileCatalog([]string{})
	if e != nil || empty.Rows == nil || len(empty.Rows) != 0 || empty.Source != workspaceCatalogSource {
		t.Fatal("empty scope invalid", e)
	}
	// Failed storage cannot become a fabricated initial catalog observation.
	c.readErr = fmt.Errorf("private %s: %w", p.DataDirID, workspacecatalog.ErrCorrupt)
	snap, e := a.GetPreviewProfileSnapshot()
	if e != nil || snap.Catalog != nil || len(snap.Profiles) != 2 {
		t.Fatal("failed catalog invalidated or fabricated profile list", e)
	}
	if got, e := a.ListPreviewProfileCatalog([]string{p.ID}); e != workspacecatalog.ErrCorrupt || got.Rows != nil {
		t.Fatal("storage failure not sanitized", e)
	}
	c.readErr = nil
	c.alterRead = func(m map[string]workspacecatalog.Entry) { delete(m, p.ID) }
	if got, e := a.ListPreviewProfileCatalog([]string{p.ID}); e == nil || got.Rows != nil {
		t.Fatal("missing row synthesized", e)
	}
	c.alterRead = nil
	a.profiles.operations.Lock()
	snap, e = a.GetPreviewProfileSnapshot()
	a.profiles.operations.Unlock()
	if e != nil || snap.Catalog != nil || len(snap.Profiles) != 2 {
		t.Fatal("busy snapshot blocked or preserved incorrect catalog", e)
	}
	a.shutdown(context.Background())
	if !c.closed {
		t.Fatal("catalog was not closed")
	}
}

func TestWorkspaceCatalogTagCASAndConfirmedReadback(t *testing.T) {
	a, s, c := newWorkspaceAppFixture(t)
	p := workspaceTestProfile(t, s, "Editable")
	q := workspaceTestProfile(t, s, "Peer")
	empty, e := a.SetPreviewProfileTags(p.ID, 0, []string{})
	if e != nil || empty.Row.TagRevision != 0 || empty.Row.Tags == nil || empty.Conflict || empty.DurabilityUncertain {
		t.Fatal("initial no-op", e)
	}
	wanted := []string{"项目 A", "local", "😀", "👩‍💻", "می‌روم"}
	got, e := a.SetPreviewProfileTags(p.ID, 0, wanted)
	if e != nil || got.Row.ID != p.ID || got.Row.TagRevision != 1 || !slices.Equal(got.Row.Tags, wanted) || got.Row.LastOpenedUTC != "" || got.Conflict || got.DurabilityUncertain {
		t.Fatal("tag write not confirmed", got, e)
	}
	writes := c.setCalls
	conflict, e := a.SetPreviewProfileTags(p.ID, 0, []string{"stale"})
	if e != nil || !conflict.Conflict || conflict.DurabilityUncertain || conflict.Row.TagRevision != 1 || !slices.Equal(conflict.Row.Tags, wanted) || c.setCalls != writes {
		t.Fatal("stale CAS wrote or did not report current row", e)
	}
	for _, tags := range [][]string{nil, {" "}, {"duplicate", "duplicate"}, {"a\u202eb"}, {"a\x00"}, {"\u200da"}, {"a\u200c"}, {"\uFEFFa"}, {strings.Repeat("界", 33)}} {
		if got, e := a.SetPreviewProfileTags(p.ID, 1, tags); e != workspacecatalog.ErrInvalid || got.Row.ID != "" {
			t.Fatal("invalid tag accepted", e)
		}
	}
	if c.setCalls != writes {
		t.Fatal("invalid tags reached store")
	}
	c.setErr = fmt.Errorf("private path: %w", workspacecatalog.ErrDurability)
	changed, e := a.SetPreviewProfileTags(p.ID, 1, []string{"visible"})
	if e != nil || !changed.DurabilityUncertain || changed.Conflict || changed.Row.TagRevision != 2 || !slices.Equal(changed.Row.Tags, []string{"visible"}) {
		t.Fatal("durability receipt not reconciled", changed, e)
	}
	c.setErr = fmt.Errorf("raw-private-token: %w", workspacecatalog.ErrPublicationUnconfirmed)
	if got, e := a.SetPreviewProfileTags(p.ID, 2, []string{"unconfirmed"}); e != workspacecatalog.ErrPublicationUnconfirmed || got.Row.ID != "" {
		t.Fatal("unconfirmed publication emitted row", e)
	}
	c.setErr = nil
	a.profiles.operations.Lock()
	arch, e := s.SetProfileArchived(t.Context(), p.ID, p.Revision, true)
	a.profiles.operations.Unlock()
	if e != nil {
		t.Fatal(e)
	}
	writes = c.setCalls
	if got, e := a.SetPreviewProfileTags(arch.ID, 2, []string{"blocked"}); e != profiledb.ErrProfileArchived || got.Row.ID != "" || c.setCalls != writes {
		t.Fatal("archived tag mutation reached storage", e)
	}
	if out, e := a.ListPreviewProfileCatalog([]string{arch.ID}); e != profiledb.ErrNotFound || out.Rows != nil {
		t.Fatal("archived catalog escaped active scope", e)
	}
	a.profiles.operations.Lock()
	restored, e := s.SetProfileArchived(t.Context(), arch.ID, arch.Revision, false)
	a.profiles.operations.Unlock()
	if e != nil {
		t.Fatal(e)
	}
	if out, e := a.ListPreviewProfileCatalog([]string{restored.ID}); e != nil || len(out.Rows) != 1 || out.Rows[0].TagRevision != 2 || !slices.Equal(out.Rows[0].Tags, []string{"visible"}) {
		t.Fatal("restoration lost prior catalog", out, e)
	}
	if peer, e := s.GetProfile(q.ID); e != nil || peer != q {
		t.Fatal("unrelated profile changed", e)
	}
	if peer := c.entries[q.ID]; peer.TagRevision != 0 || len(peer.Tags) != 0 || peer.LastOpenedUTC != "" {
		t.Fatal("overwrote peer catalog")
	}
}

func TestWorkspaceCatalogSuccessfulWriteRequiresIndependentExactReadback(t *testing.T) {
	a, s, c := newWorkspaceAppFixture(t)
	p := workspaceTestProfile(t, s, "Readback")
	priorReads := c.readCalls
	c.alterRead = func(m map[string]workspacecatalog.Entry) {
		if c.readCalls == priorReads+2 {
			e := m[p.ID]
			e.Tags = []string{"unexpected readback"}
			m[p.ID] = e
		}
	}
	got, e := a.SetPreviewProfileTags(p.ID, 0, []string{"written"})
	if e != workspacecatalog.ErrPublicationUnconfirmed || got.Row.ID != "" || c.setCalls != 1 {
		t.Fatal("malformed readback became a success or caused replay", e)
	}
	c.alterRead = nil
	rows, e := a.ListPreviewProfileCatalog([]string{p.ID})
	if e != nil || !slices.Equal(rows.Rows[0].Tags, []string{"written"}) || rows.Rows[0].TagRevision != 1 {
		t.Fatal("authoritative reconciliation unavailable", e)
	}
}

func TestWorkspaceCatalogStartHistoryOnlyOwnedSuccessfulReceipt(t *testing.T) {
	a, s, c := newWorkspaceAppFixture(t)
	p := workspaceTestProfile(t, s, "Local")
	f := &executableFixture{profileInstallFixture: profileInstallFixture{installed: kernels.Installed{Ref: kernels.InstallRef{Kernel: kernels.FingerprintChromium, SHA256: p.KernelDigest}, Tag: p.Version}}, exe: filepath.Join(t.TempDir(), "fixture")}
	manager := &processFixture{}
	a.tasks.store = f
	a.processes.manager = manager
	if _, e := a.SetPreviewProfileTags(p.ID, 0, []string{"keep"}); e != nil {
		t.Fatal(e)
	}
	manager.startErr = errors.New("private-exec-failure")
	if _, e := a.StartPreviewProfile(p.ID, p.Revision); e == nil || c.recordCalls != 0 {
		t.Fatal("failed start recorded history", e)
	}
	manager.startErr = nil
	view, e := a.StartPreviewProfile(p.ID, p.Revision)
	if e != nil || view.State != "running" || view.HistoryStatus != "recorded" || c.recordCalls != 1 {
		t.Fatal("successful start history absent", view, e)
	}
	row, e := a.ListPreviewProfileCatalog([]string{p.ID})
	if e != nil || len(row.Rows) != 1 || row.Rows[0].LastOpenedUTC != view.StartedAt || row.Rows[0].TagRevision != 1 || !slices.Equal(row.Rows[0].Tags, []string{"keep"}) {
		t.Fatal("history did not preserve tags or exact time", row, e)
	}
	if e = a.StopPreviewProfile(p.ID); e != nil || c.recordCalls != 1 {
		t.Fatal("stop recorded history", e)
	}
	_ = a.ListPreviewProcesses()
	if c.recordCalls != 1 {
		t.Fatal("poll recorded history")
	}
	c.historyErr = errors.New("private-catalog-path")
	view, e = a.StartPreviewProfile(p.ID, p.Revision)
	if e != nil || view.State != "running" || view.HistoryStatus != "unconfirmed" || c.recordCalls != 2 || view.PID <= 0 {
		t.Fatal("record failure misreported actual launch", view, e)
	}
	if bytes, e := json.Marshal(view); e != nil || strings.Contains(string(bytes), "private-catalog-path") {
		t.Fatal("history failure exposed diagnostic", e)
	}
	calls := c.recordCalls
	for _, status := range []processes.Status{{ProfileID: p.ID, Family: processes.Chromium, State: processes.Failed, PID: 1, StartedAt: time.Now()}, {ProfileID: p.ID, Family: processes.Chromium, State: processes.Running, PID: 0, StartedAt: time.Now()}, {ProfileID: p.ID, Family: processes.Chromium, State: processes.Running, PID: 1}, {ProfileID: p.ID, Family: processes.Firefox, State: processes.Running, PID: 1, StartedAt: time.Now()}, {ProfileID: p.ID, Family: processes.Chromium, State: processes.Running, PID: 1, StartedAt: time.Now(), CleanupUnconfirmed: true}} {
		if e := a.recordWorkspaceStart(p, status); e == nil {
			t.Fatal("invalid observed start accepted")
		}
	}
	if c.recordCalls != calls {
		t.Fatal("invalid launch receipt reached store")
	}
	if got, e := s.GetProfile(p.ID); e != nil || got != p {
		t.Fatal("tag/history modified profile store", e)
	}
}

// Real SQLite survives app shutdown/reopen without changing legacy or native
// browser content. Both App methods and actual preview metadata are used.
func TestWorkspaceCatalogRealStorageReopen(t *testing.T) {
	root := workspaceCatalogTestParent(t)
	profileRoot := filepath.Join(root, "profiles")
	s, e := profiledb.Open(profileRoot)
	if e != nil {
		t.Fatal(e)
	}
	a := NewApp(catalogFixture{})
	a.profiles.store = s
	a.configureWorkspaceCatalog(root)
	defer a.shutdown(context.Background())
	p := workspaceTestProfile(t, s, "SQLite local")
	nativeDir, e := s.PrepareDataDir(p.ID, p.Revision)
	if e != nil {
		t.Fatal(e)
	}
	marker := filepath.Join(nativeDir, "native-marker")
	if e = os.WriteFile(marker, []byte("synthetic-browser-native"), 0600); e != nil {
		t.Fatal(e)
	}
	if snap, e := a.GetPreviewProfileSnapshot(); e != nil || snap.Catalog == nil || len(snap.Catalog.Rows) != 1 || snap.Catalog.Rows[0].TagRevision != 0 {
		t.Fatal("initial SQLite snapshot unavailable", e)
	}
	got, e := a.SetPreviewProfileTags(p.ID, 0, []string{"SQLite persisted"})
	if e != nil || got.Row.TagRevision != 1 {
		t.Fatal("SQLite write failed", e)
	}
	started := time.Now().UTC()
	status := processes.Status{ProfileID: p.ID, Family: processes.Chromium, State: processes.Running, PID: 1, StartedAt: started}
	// Simulated authorized native manager receipt, no real browser in unit test.
	if e = a.recordWorkspaceStart(p, status); e != nil {
		t.Fatal("SQLite history write failed", e)
	}
	a.shutdown(context.Background())
	s, e = profiledb.Open(profileRoot)
	if e != nil {
		t.Fatal(e)
	}
	b := NewApp(catalogFixture{})
	b.profiles.store = s
	b.configureWorkspaceCatalog(root)
	defer b.shutdown(context.Background())
	snap, e := b.GetPreviewProfileSnapshot()
	if e != nil || snap.Catalog == nil || len(snap.Catalog.Rows) != 1 {
		t.Fatal("reopen missing SQLite workspace", e)
	}
	row := snap.Catalog.Rows[0]
	if row.ID != p.ID || row.TagRevision != 1 || !slices.Equal(row.Tags, []string{"SQLite persisted"}) || row.LastOpenedUTC != started.Format(time.RFC3339Nano) {
		t.Fatal("persisted workspace lost state", row)
	}
	if bytes, e := os.ReadFile(marker); e != nil || string(bytes) != "synthetic-browser-native" {
		t.Fatal("native browser data changed", e)
	}
	if actual, e := s.GetProfile(p.ID); e != nil || actual != p {
		t.Fatal("profile metadata changed by catalog", e)
	}
}
