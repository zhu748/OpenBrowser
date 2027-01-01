package profiledb

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

func TestListActiveSnapshotOneProofSortedAndDetached(t *testing.T) {
	s, root := fresh(t)
	g1, e := s.CreateGroup("Active group")
	if e != nil {
		t.Fatal(e)
	}
	g2, e := s.CreateGroup("Archived-only group")
	if e != nil {
		t.Fatal(e)
	}
	g3, e := s.CreateGroup("Empty group")
	if e != nil {
		t.Fatal(e)
	}
	d := simple()
	d.GroupID = g1.ID
	p1, e := s.CreateProfile(d)
	if e != nil {
		t.Fatal(e)
	}
	p1, e = s.SetProfileFavorite(p1.ID, p1.Revision, true)
	if e != nil {
		t.Fatal(e)
	}
	p1, e = s.SetProfileRemark(p1.ID, p1.Revision, "local display note")
	if e != nil {
		t.Fatal(e)
	}
	p2, e := s.CreateProfile(simple()) // explicit unassigned active profile
	if e != nil {
		t.Fatal(e)
	}
	d.GroupID = g2.ID
	p3, e := s.CreateProfile(d)
	if e != nil {
		t.Fatal(e)
	}
	p3, e = s.SetProfileArchived(context.Background(), p3.ID, p3.Revision, true)
	if e != nil {
		t.Fatal(e)
	}
	path := filepath.Join(root, stateName)
	before := content(t, path)

	checks := 0
	s.onStateProof = func() { checks++ }
	defer func() { s.onStateProof = nil }()
	all, e := s.ListProfiles()
	if e != nil || len(all) != 3 {
		t.Fatal("old all-record reader changed", e)
	}
	oldGroups, e := s.ListGroups()
	if e != nil || len(oldGroups) != 3 || checks != 2 {
		t.Fatalf("separate lists proofs=%d: %v", checks, e)
	}
	if !slices.Contains(all, p3) {
		t.Fatal("archived recovery/history profile disappeared from internal reader")
	}
	wantP := []Profile{p1, p2}
	slices.SortFunc(wantP, func(a, b Profile) int { return cmpID(a.ID, b.ID) })
	wantG := []Group{g1, g2, g3}
	slices.SortFunc(wantG, func(a, b Group) int { return cmpID(a.ID, b.ID) })
	t.Logf("separate profile and group list state proofs: %d", checks)
	// Match the existing recovery-input reader sequence without performing
	// a browser or process observation. Archived profiles must remain among
	// recovery inputs even when excluded from the active display catalog.
	readRecoveryInputs := func() {
		t.Helper()
		rows, e := s.ListProfiles()
		if e != nil {
			t.Fatal(e)
		}
		paths, e := s.PrepareDataDirs(rows)
		if e != nil || len(paths) != len(rows) || paths[p3.ID] == "" {
			t.Fatal("archived recovery input missing", e)
		}
	}
	readRecoveryInputs()
	if checks != 5 {
		t.Fatalf("separate metadata plus recovery-input proofs: %d", checks)
	}
	t.Logf("separate metadata plus recovery-input proofs: %d", checks)
	checks = 0
	profiles, groups, e := s.ListActiveSnapshot()
	if e != nil || checks != 1 || !slices.Equal(profiles, wantP) || !slices.Equal(groups, wantG) || !slices.Equal(groups, oldGroups) {
		t.Fatalf("active snapshot wrong or not one proof: %d %v", checks, e)
	}
	t.Logf("combined active catalog state proofs: %d", checks)
	readRecoveryInputs()
	if checks != 4 {
		t.Fatalf("combined metadata plus recovery-input proofs: %d", checks)
	}
	t.Logf("combined metadata plus recovery-input proofs: %d", checks)
	// The returned scalars and slices are detached, not aliases to store maps.
	profiles[0].Name = "mutated caller copy"
	profiles[0].Archived = true
	groups[0].Name = "mutated caller copy"
	checks = 0
	profiles, groups, e = s.ListActiveSnapshot()
	if e != nil || checks != 1 || !slices.Equal(profiles, wantP) || !slices.Equal(groups, wantG) {
		t.Fatal("caller modified cached state or proof count", checks, e)
	}
	if !bytes.Equal(before, content(t, path)) {
		t.Fatal("read rewrote authoritative metadata")
	}
}

func cmpID(a, b string) int {
	if a < b {
		return -1
	}
	if a > b {
		return 1
	}
	return 0
}

func TestListActiveSnapshotEmptyAndArchivedOnly(t *testing.T) {
	s, root := fresh(t)
	before := content(t, filepath.Join(root, stateName))
	p, g, e := s.ListActiveSnapshot()
	if e != nil || p == nil || g == nil || len(p) != 0 || len(g) != 0 || !bytes.Equal(before, content(t, filepath.Join(root, stateName))) {
		t.Fatal("successful empty catalog not explicit or changed bytes", e)
	}
	group, e := s.CreateGroup("Retained group")
	if e != nil {
		t.Fatal(e)
	}
	d := simple()
	d.GroupID = group.ID
	row, e := s.CreateProfile(d)
	if e != nil {
		t.Fatal(e)
	}
	archived, e := s.SetProfileArchived(context.Background(), row.ID, row.Revision, true)
	if e != nil {
		t.Fatal(e)
	}
	before = content(t, filepath.Join(root, stateName))
	p, g, e = s.ListActiveSnapshot()
	if e != nil || p == nil || len(p) != 0 || !slices.Equal(g, []Group{group}) {
		t.Fatal("archived-only catalog lost its groups or exposed archived row", e)
	}
	if !bytes.Equal(before, content(t, filepath.Join(root, stateName))) {
		t.Fatal("archived-only read rewrote metadata")
	}
	restored, e := s.SetProfileArchived(context.Background(), archived.ID, archived.Revision, false)
	if e != nil {
		t.Fatal(e)
	}
	p, g, e = s.ListActiveSnapshot()
	if e != nil || !slices.Equal(p, []Profile{restored}) || !slices.Equal(g, []Group{group}) {
		t.Fatal("restored profile absent from new snapshot", e)
	}
}

func TestListActiveSnapshotSerializedWithMutation(t *testing.T) {
	s, _ := fresh(t)
	oldGroup, e := s.CreateGroup("Old group")
	if e != nil {
		t.Fatal(e)
	}
	newGroup, e := s.CreateGroup("New group")
	if e != nil {
		t.Fatal(e)
	}
	d := simple()
	d.GroupID = oldGroup.ID
	oldProfile, e := s.CreateProfile(d)
	if e != nil {
		t.Fatal(e)
	}
	d.GroupID = newGroup.ID
	d.Name = "Moved display record"

	type observation struct {
		profiles []Profile
		groups   []Group
		err      error
	}
	type mutation struct {
		profile Profile
		err     error
	}
	entered, release := make(chan struct{}), make(chan struct{})
	first := true
	s.onStateProof = func() {
		if first {
			first = false
			close(entered)
			<-release
		}
	}
	// Keep the test bounded even if a regression stops a worker unexpectedly.
	released := false
	unblock := func() {
		if !released {
			released = true
			close(release)
		}
	}
	defer unblock()
	results := make(chan observation, 1)
	go func() {
		p, g, e := s.ListActiveSnapshot()
		results <- observation{p, g, e}
	}()
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("snapshot did not reach one state proof")
	}
	if s.mu.TryLock() {
		s.mu.Unlock()
		t.Fatal("state proof not under the catalog mutex")
	}
	started := make(chan struct{})
	done := make(chan mutation, 1)
	go func() {
		close(started)
		row, e := s.UpdateProfile(oldProfile.ID, oldProfile.Revision, d)
		if e == nil {
			e = s.DeleteGroup(oldGroup.ID, oldGroup.Revision)
		}
		done <- mutation{row, e}
	}()
	<-started
	// The writer cannot publish until the original coherent observation has
	// been copied and the store mutex released.
	unblock()
	var before observation
	select {
	case before = <-results:
	case <-time.After(10 * time.Second):
		t.Fatal("snapshot read stalled")
	}
	var moved mutation
	select {
	case moved = <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("metadata mutation stalled")
	}
	s.onStateProof = nil
	if before.err != nil || !slices.Equal(before.profiles, []Profile{oldProfile}) ||
		len(before.groups) != 2 || !slices.Contains(before.groups, oldGroup) || !slices.Contains(before.groups, newGroup) {
		t.Fatal("first observation tore across mutation", before.err)
	}
	if moved.err != nil || moved.profile.GroupID != newGroup.ID || moved.profile.Revision != oldProfile.Revision+1 {
		t.Fatal("fixture mutation failed", moved.err)
	}
	p, g, e := s.ListActiveSnapshot()
	if e != nil || !slices.Equal(p, []Profile{moved.profile}) || !slices.Equal(g, []Group{newGroup}) {
		t.Fatal("second observation did not reflect committed mutation", e)
	}
}

func TestListActiveSnapshotCorruptOrClosedNoPartial(t *testing.T) {
	t.Run("same-size edited bytes", func(t *testing.T) {
		s, root := fresh(t)
		p, e := s.CreateProfile(simple())
		if e != nil {
			t.Fatal(e)
		}
		path := filepath.Join(root, stateName)
		before := content(t, path)
		modified := bytes.Replace(before, []byte(p.Name), []byte("改名窗口"), 1)
		if bytes.Equal(before, modified) || len(before) != len(modified) {
			t.Fatal("fixture must change content without changing size")
		}
		mustWrite(t, path, modified)
		if p, g, e := s.ListActiveSnapshot(); p != nil || g != nil || !errors.Is(e, ErrCorrupt) {
			t.Fatal("changed authoritative bytes yielded a catalog", e)
		}
		if !bytes.Equal(modified, content(t, path)) {
			t.Fatal("read reset foreign metadata")
		}
	})
	t.Run("same bytes substituted file", func(t *testing.T) {
		s, root := fresh(t)
		if _, e := s.CreateProfile(simple()); e != nil {
			t.Fatal(e)
		}
		path := filepath.Join(root, stateName)
		before := content(t, path)
		renameSynthetic(t, path, path+".detached")
		mustWrite(t, path, before)
		if p, g, e := s.ListActiveSnapshot(); p != nil || g != nil || !errors.Is(e, ErrCorrupt) {
			t.Fatal("substituted state yielded a catalog", e)
		}
		if !bytes.Equal(before, content(t, path)) || !bytes.Equal(before, content(t, path+".detached")) {
			t.Fatal("substituted file or original was modified")
		}
	})
	t.Run("closed", func(t *testing.T) {
		s, _ := fresh(t)
		if e := s.Close(); e != nil {
			t.Fatal(e)
		}
		if p, g, e := s.ListActiveSnapshot(); p != nil || g != nil || !errors.Is(e, ErrClosed) {
			t.Fatal("closed store reported successful empty catalog", e)
		}
	})
	t.Run("inconsistent retained group ref", func(t *testing.T) {
		s, _ := fresh(t)
		g, e := s.CreateGroup("Group")
		if e != nil {
			t.Fatal(e)
		}
		d := simple()
		d.GroupID = g.ID
		if _, e = s.CreateProfile(d); e != nil {
			t.Fatal(e)
		}
		// Internal-only fault injection: an inconsistent retained map must
		// fail closed, never fabricate an orphan or a partial group catalog.
		delete(s.state.Groups, g.ID)
		if p, g, e := s.ListActiveSnapshot(); p != nil || g != nil || !errors.Is(e, ErrCorrupt) {
			t.Fatal("orphan group observation accepted", e)
		}
	})
	t.Run("inconsistent group map identity", func(t *testing.T) {
		s, _ := fresh(t)
		group, e := s.CreateGroup("Group")
		if e != nil {
			t.Fatal(e)
		}
		originalID := group.ID
		group.ID = fmt.Sprintf("%032x", 0)
		s.state.Groups[originalID] = group
		if p, g, e := s.ListActiveSnapshot(); p != nil || g != nil || !errors.Is(e, ErrCorrupt) {
			t.Fatal("mismatched group identity accepted", e)
		}
	})
	for _, partition := range []string{"profiles", "groups"} {
		t.Run("retained "+partition+" exceeds bound", func(t *testing.T) {
			s, _ := fresh(t)
			// Synthetic internal state only: no 10,001 directories/files
			// created. The read must enforce the bounded catalog invariant.
			for n := 0; n <= maxRows; n++ {
				id := fmt.Sprintf("%032x", n)
				if partition == "profiles" {
					s.state.Profiles[id] = Profile{ID: id}
				} else {
					s.state.Groups[id] = Group{ID: id}
				}
			}
			if p, g, e := s.ListActiveSnapshot(); p != nil || g != nil || !errors.Is(e, ErrCorrupt) {
				t.Fatal("oversized retained metadata escaped bounded reader", e)
			}
		})
	}
}
