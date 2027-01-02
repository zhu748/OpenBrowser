package profiledb

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
)

const archivePendingMarker = ".openbrowser-supervisor.pending"
const archiveLeaseFile = ".openbrowser-supervisor.lock"

func archiveProfileFixture(t *testing.T) (*Store, string, Profile, string) {
	t.Helper()
	s, root := fresh(t)
	g, e := s.CreateGroup("Synthetic group")
	if e != nil {
		t.Fatal(e)
	}
	d := simple()
	d.GroupID = g.ID
	p, e := s.CreateProfile(d)
	if e != nil {
		t.Fatal(e)
	}
	p, e = s.SetProfileFavorite(p.ID, p.Revision, true)
	if e != nil {
		t.Fatal(e)
	}
	p, e = s.SetProfileRemark(p.ID, p.Revision, "synthetic note")
	if e != nil {
		t.Fatal(e)
	}
	dir, e := s.PrepareDataDir(p.ID, p.Revision)
	if e != nil {
		t.Fatal(e)
	}
	marker(t, dir, "synthetic retained browser bytes")
	return s, root, p, dir
}

func TestArchiveAndRestorePreserveProfileAndDataAcrossReopen(t *testing.T) {
	ctx := context.Background()
	s, root, p, dir := archiveProfileFixture(t)
	path := filepath.Join(root, stateName)
	if bytes.Contains(content(t, path), []byte(`"archived"`)) {
		t.Fatal("false archive changed prior schema representation")
	}
	expected := p
	expected.Archived = true
	expected.Revision++
	got, e := s.SetProfileArchived(ctx, p.ID, p.Revision, true)
	if e != nil || !sameProfile(got, expected) {
		t.Fatal(got, e)
	}
	if s.state.RetiredDataDirs[p.DataDirID] || len(s.state.RetiredDataDirs) != 0 {
		t.Fatal("archive retired the data ID")
	}
	if !bytes.Contains(content(t, path), []byte(`"archived":true`)) {
		t.Fatal("archive flag not persisted")
	}
	if _, e = s.SetProfileArchived(ctx, p.ID, p.Revision, true); !errors.Is(e, ErrStale) {
		t.Fatal(e)
	}
	if got, e := s.SetProfileArchived(ctx, p.ID, expected.Revision, true); got != (Profile{}) || !errors.Is(e, ErrArchiveTransition) {
		t.Fatal(got, e)
	}
	if got, e := s.GetProfile(p.ID); e != nil || got != expected {
		t.Fatal(got, e)
	}
	if rows, e := s.ListProfiles(); e != nil || len(rows) != 1 || rows[0] != expected {
		t.Fatal(rows, e)
	}
	if paths, e := s.PrepareDataDirs([]Profile{expected}); e != nil || paths[p.ID] != dir {
		t.Fatal("archived recovery path not resolved", paths, e)
	}
	if _, e = s.PrepareDataDir(p.ID, expected.Revision); !errors.Is(e, ErrProfileArchived) {
		t.Fatal(e)
	}
	if e = s.DeleteGroup(p.GroupID, 1); !errors.Is(e, ErrGroupInUse) {
		t.Fatal("archive lost group reference", e)
	}
	if e = s.Close(); e != nil {
		t.Fatal(e)
	}
	s2, e := Open(root)
	if e != nil {
		t.Fatal(e)
	}
	defer s2.Close()
	if got, e := s2.GetProfile(p.ID); e != nil || got != expected {
		t.Fatal(got, e)
	}
	// Strict decoders that understand all current non-archive fields but
	// not the archive field must not silently reactivate a profile.
	// Separately, genuinely older binaries also reject preview numbering.
	type oldProfile struct {
		ID string
		ProfileDraft
		DataDirID     string
		Revision      Revision
		Favorite      bool
		Remark        string
		PreviewNumber uint64
	}
	type oldSnapshot struct {
		Schema                 int
		Groups                 map[string]Group
		Profiles               map[string]oldProfile
		RetiredDataDirs        map[string]bool
		PreviewNumberHighWater uint64
	}
	oldDecode := func() error {
		d := json.NewDecoder(bytes.NewReader(content(t, path)))
		d.DisallowUnknownFields()
		var old oldSnapshot
		return d.Decode(&old)
	}
	if e = oldDecode(); e == nil {
		t.Fatal("old schema decoder silently adopted archive flag")
	}
	expected.Revision++
	expected.Archived = false
	if got, e = s2.SetProfileArchived(ctx, p.ID, got.Revision, false); e != nil || got != expected {
		t.Fatal(got, e)
	}
	// Once every archive flag is false, omission restores the previous
	// schema-2 shape (assuming that binary knows the other modern fields).
	if bytes.Contains(content(t, path), []byte(`"archived"`)) || oldDecode() != nil {
		t.Fatal("restored snapshot no longer old-shape compatible")
	}
	if got, e := s2.PrepareDataDir(p.ID, expected.Revision); e != nil || got != dir {
		t.Fatal(got, e)
	}
	if entries, e := os.ReadDir(s2.DataRoot()); e != nil || len(entries) != 1 || entries[0].Name() != p.DataDirID {
		t.Fatal(entries, e)
	}
	if string(content(t, filepath.Join(dir, fixtureName))) != "synthetic retained browser bytes" || len(s2.state.RetiredDataDirs) != 0 {
		t.Fatal("archive/restore altered data or retired IDs")
	}
	if got, e := s2.SetProfileArchived(ctx, p.ID, expected.Revision, false); got != (Profile{}) || !errors.Is(e, ErrArchiveTransition) {
		t.Fatal(got, e)
	}
}

func TestArchivedProfileRefusesOrdinaryMetadataPinAndPathMutation(t *testing.T) {
	s, root, p, dir := archiveProfileFixture(t)
	arch, e := s.SetProfileArchived(context.Background(), p.ID, p.Revision, true)
	if e != nil {
		t.Fatal(e)
	}
	before := content(t, filepath.Join(root, stateName))
	held, e := os.OpenRoot(dir)
	if e != nil {
		t.Fatal(e)
	}
	defer held.Close()
	rev := arch.Revision
	if r, e := s.SetProfileFavorite(p.ID, rev, p.Favorite); r != (Profile{}) || !errors.Is(e, ErrProfileArchived) {
		t.Fatal(r, e)
	}
	if r, e := s.SetProfileRemark(p.ID, rev, p.Remark); r != (Profile{}) || !errors.Is(e, ErrProfileArchived) {
		t.Fatal(r, e)
	}
	if r, e := s.UpdateProfile(p.ID, rev, p.ProfileDraft); r != (Profile{}) || !errors.Is(e, ErrProfileArchived) {
		t.Fatal(r, e)
	}
	if e = s.DeleteProfile(p.ID, rev); !errors.Is(e, ErrProfileArchived) {
		t.Fatal(e)
	}
	if r, e := s.PrepareDataDir(p.ID, rev); r != "" || !errors.Is(e, ErrProfileArchived) {
		t.Fatal(r, e)
	}
	if e = s.CheckDataDirIdentity(p.ID, rev, held); !errors.Is(e, ErrProfileArchived) {
		t.Fatal(e)
	}
	if c, e := s.PrepareGeneration(p.ID, rev, bumped(p)); c != nil || !errors.Is(e, ErrProfileArchived) {
		t.Fatal(c, e)
	}
	if !bytes.Equal(before, content(t, filepath.Join(root, stateName))) || string(content(t, filepath.Join(dir, fixtureName))) != "synthetic retained browser bytes" {
		t.Fatal("archived mutation altered data")
	}
}

func TestArchiveAndRestoreRequireStoppedLeaseAndNoRecovery(t *testing.T) {
	ctx := context.Background()
	s, root, p, dir := archiveProfileFixture(t)
	transition := func(p Profile, archived bool) (Profile, error) {
		return s.SetProfileArchived(ctx, p.ID, p.Revision, archived)
	}
	for _, archived := range []bool{true, false} {
		before := content(t, filepath.Join(root, stateName))
		lease, e := processes.AcquireStoppedDataLease(s.DataRoot(), dir)
		if e != nil {
			t.Fatal(e)
		}
		if got, e := transition(p, archived); got != (Profile{}) || !errors.Is(e, processes.ErrBusy) {
			_ = lease.Close()
			t.Fatal(got, e)
		}
		if e = lease.Close(); e != nil {
			t.Fatal(e)
		}
		markerFile := filepath.Join(dir, archivePendingMarker)
		mustWrite(t, markerFile, []byte("unresolved synthetic marker"))
		if got, e := transition(p, archived); got != (Profile{}) || !errors.Is(e, processes.ErrRecoveryRequired) {
			t.Fatal(got, e)
		}
		if !bytes.Equal(before, content(t, filepath.Join(root, stateName))) || string(content(t, markerFile)) != "unresolved synthetic marker" {
			t.Fatal("recovery request changed prior state")
		}
		// This test removes only the marker it created, never a real marker.
		if e = os.Remove(markerFile); e != nil {
			t.Fatal(e)
		}
		p, e = transition(p, archived)
		if e != nil || p.Archived != archived {
			t.Fatal(p, e)
		}
	}
	if string(content(t, filepath.Join(dir, fixtureName))) != "synthetic retained browser bytes" {
		t.Fatal("payload changed")
	}
}

func TestArchiveRejectsPendingGenerationAndRevisionExhaustion(t *testing.T) {
	s, root, p, _ := archiveProfileFixture(t)
	c, e := s.PrepareGeneration(p.ID, p.Revision, bumped(p))
	if e != nil {
		t.Fatal(e)
	}
	if got, e := s.SetProfileArchived(context.Background(), p.ID, p.Revision, true); got != (Profile{}) || !errors.Is(e, ErrCandidatePending) {
		t.Fatal(got, e)
	}
	s.DiscardGeneration(c)
	// Simulate a persisted revision ceiling only in an explicitly closed
	// synthetic DB, not by changing an open store's state proof.
	if e = s.Close(); e != nil {
		t.Fatal(e)
	}
	path := filepath.Join(root, stateName)
	var snap snapshot
	if e = json.Unmarshal(content(t, path), &snap); e != nil {
		t.Fatal(e)
	}
	p.Revision = maxRevisions
	snap.Profiles[p.ID] = p
	b, e := json.Marshal(snap)
	if e != nil {
		t.Fatal(e)
	}
	mustWrite(t, path, b)
	r, e := Open(root)
	if e != nil {
		t.Fatal(e)
	}
	defer r.Close()
	if got, e := r.SetProfileArchived(context.Background(), p.ID, p.Revision, true); got != (Profile{}) || !errors.Is(e, ErrCapacity) {
		t.Fatal(got, e)
	}
}

func TestArchivePublicationRechecksLeaseIdentityRecoveryAndCancellation(t *testing.T) {
	for _, kind := range []string{"lease replaced", "recovery appeared", "data directory replaced", "cancel before rename", "cancel after rename", "flush uncertain", "recovery after rename"} {
		t.Run(kind, func(t *testing.T) {
			s, root, p, dir := archiveProfileFixture(t)
			path := filepath.Join(root, stateName)
			before := content(t, path)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			expected := p
			expected.Archived = true
			expected.Revision++
			realReplace := s.replace
			syncError := errors.New("synthetic final sync error")
			switch kind {
			case "cancel after rename":
				s.replace = func(s *Store, stage string) error { e := realReplace(s, stage); cancel(); return e }
			case "flush uncertain":
				s.syncDirectory = func(*os.Root, string) error { return syncError }
			case "recovery after rename":
				s.syncDirectory = func(*os.Root, string) error {
					return os.WriteFile(filepath.Join(dir, archivePendingMarker), []byte("recovery"), 0600)
				}
			default:
				s.beforePublish = func(*Store, string) error {
					switch kind {
					case "lease replaced":
						path := filepath.Join(dir, archiveLeaseFile)
						if e := os.Rename(path, path+".moved"); e != nil {
							return e
						}
						return os.WriteFile(path, nil, 0600)
					case "recovery appeared":
						return os.WriteFile(filepath.Join(dir, archivePendingMarker), []byte("recovery"), 0600)
					case "data directory replaced":
						if e := os.Rename(dir, dir+".moved"); e != nil {
							return e
						}
						return os.Mkdir(dir, 0700)
					default:
						cancel()
						return nil
					}
				}
			}
			got, e := s.SetProfileArchived(ctx, p.ID, p.Revision, true)
			switch kind {
			case "cancel after rename":
				if e != nil || got != expected {
					t.Fatal(got, e)
				}
			case "flush uncertain":
				if !errors.Is(e, ErrDurabilityUncertain) || got != expected {
					t.Fatal(got, e)
				}
			case "recovery after rename":
				if !errors.Is(e, ErrPublicationUnconfirmed) || errors.Is(e, ErrDurabilityUncertain) || got != (Profile{}) {
					t.Fatal(got, e)
				}
				if _, e = s.GetProfile(p.ID); !errors.Is(e, ErrCorrupt) {
					t.Fatal("uncertain store resumed", e)
				}
			default:
				want := map[string]error{"lease replaced": processes.ErrLeaseChanged, "recovery appeared": processes.ErrRecoveryRequired, "data directory replaced": processes.ErrLeaseChanged, "cancel before rename": context.Canceled}[kind]
				if runtime.GOOS == "windows" && e != nil && !errors.Is(e, want) && (kind == "lease replaced" || kind == "data directory replaced") {
					t.Skipf("host denied synthetic substitution: %v", e)
				}
				if !errors.Is(e, want) || got != (Profile{}) {
					t.Fatal(got, e, want)
				}
				if !bytes.Equal(before, content(t, path)) {
					t.Fatal("prepublication refusal changed metadata")
				}
			}
			src := dir
			if kind == "data directory replaced" {
				src += ".moved"
			}
			if string(content(t, filepath.Join(src, fixtureName))) != "synthetic retained browser bytes" {
				t.Fatal("payload changed")
			}
		})
	}
}
func TestArchiveFlagMalformedNullDoesNotReactivate(t *testing.T) {
	s, root, p, _ := archiveProfileFixture(t)
	_, e := s.SetProfileArchived(context.Background(), p.ID, p.Revision, true)
	if e != nil {
		t.Fatal(e)
	}
	if e = s.Close(); e != nil {
		t.Fatal(e)
	}
	path := filepath.Join(root, stateName)
	raw := content(t, path)
	for _, bad := range []string{"null", `"true"`, "0", "{}"} {
		altered := bytes.Replace(raw, []byte(`"archived":true`), []byte(`"archived":`+bad), 1)
		mustWrite(t, path, altered)
		if r, e := Open(root); r != nil || !errors.Is(e, ErrCorrupt) {
			if r != nil {
				r.Close()
			}
			t.Fatal(bad, e)
		}
		if !bytes.Equal(altered, content(t, path)) {
			t.Fatal("malformed archive silently repaired")
		}
	}
	mustWrite(t, path, raw)
	r, e := Open(root)
	if e != nil {
		t.Fatal(e)
	}
	defer r.Close()
	actual, e := r.GetProfile(p.ID)
	if e != nil || !actual.Archived || !strings.Contains(string(content(t, path)), `"archived":true`) {
		t.Fatal(actual, e)
	}
}
