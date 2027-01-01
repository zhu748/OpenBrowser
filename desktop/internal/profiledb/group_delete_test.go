package profiledb

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func TestDeleteEmptyGroupMetadataOnlyPreservesAllActiveAndArchivedReferences(t *testing.T) {
	ctx := context.Background()
	s, root := fresh(t)
	empty, e := s.CreateGroup("Synthetic empty")
	if e != nil {
		t.Fatal(e)
	}
	activeGroup, e := s.CreateGroup("Synthetic active group")
	if e != nil {
		t.Fatal(e)
	}
	archivedGroup, e := s.CreateGroup("Synthetic archived group")
	if e != nil {
		t.Fatal(e)
	}
	d := simple()
	d.GroupID = activeGroup.ID
	active, e := s.CreateProfile(d)
	if e != nil {
		t.Fatal(e)
	}
	d.GroupID = archivedGroup.ID
	old, e := s.CreateProfile(d)
	if e != nil {
		t.Fatal(e)
	}
	activeDir, e := s.PrepareDataDir(active.ID, active.Revision)
	if e != nil {
		t.Fatal(e)
	}
	oldDir, e := s.PrepareDataDir(old.ID, old.Revision)
	if e != nil {
		t.Fatal(e)
	}
	marker(t, activeDir, "retained active browser data")
	marker(t, oldDir, "retained archived browser data")
	archived, e := s.SetProfileArchived(ctx, old.ID, old.Revision, true)
	if e != nil {
		t.Fatal(e)
	}
	before := content(t, filepath.Join(root, stateName))
	for _, tt := range []struct {
		id   string
		rev  Revision
		want error
	}{
		{activeGroup.ID, activeGroup.Revision, ErrGroupInUse},
		{archivedGroup.ID, archivedGroup.Revision, ErrGroupInUse},
		{archivedGroup.ID, archivedGroup.Revision + 1, ErrStale},
		{empty.ID, empty.Revision + 1, ErrStale},
		{"../other", 1, ErrInvalid}, {empty.ID, 0, ErrInvalid},
		{strings.Repeat("0", 32), 1, ErrNotFound},
	} {
		if e = s.DeleteGroupContext(ctx, tt.id, tt.rev); !errors.Is(e, tt.want) {
			t.Fatal(tt, e)
		}
		if !bytes.Equal(before, content(t, filepath.Join(root, stateName))) {
			t.Fatal("refused deletion modified state")
		}
	}
	if e = s.DeleteGroupContext(ctx, empty.ID, empty.Revision); e != nil {
		t.Fatal(e)
	}
	if got, e := s.GetGroup(empty.ID); got != (Group{}) || !errors.Is(e, ErrNotFound) {
		t.Fatal(got, e)
	}
	for _, want := range []Group{activeGroup, archivedGroup} {
		if got, e := s.GetGroup(want.ID); e != nil || got != want {
			t.Fatal(got, e)
		}
	}
	for _, want := range []Profile{active, archived} {
		if got, e := s.GetProfile(want.ID); e != nil || got != want {
			t.Fatal(got, e)
		}
	}
	if len(s.state.RetiredDataDirs) != 0 || string(content(t, filepath.Join(activeDir, fixtureName))) != "retained active browser data" || string(content(t, filepath.Join(oldDir, fixtureName))) != "retained archived browser data" {
		t.Fatal("empty project deletion altered a browser directory")
	}
	if entries, e := os.ReadDir(s.DataRoot()); e != nil || len(entries) != 2 {
		t.Fatal(entries, e)
	}
	s.Close()
	reopened, e := Open(root)
	if e != nil {
		t.Fatal(e)
	}
	defer reopened.Close()
	if _, e = reopened.GetGroup(empty.ID); !errors.Is(e, ErrNotFound) {
		t.Fatal(e)
	}
	if got, e := reopened.GetProfile(archived.ID); e != nil || got != archived {
		t.Fatal(got, e)
	}
}

func TestDeleteGroupContextChecksCancellationAndPublicationTruth(t *testing.T) {
	for _, phase := range []string{"cancel before rename", "cancel after rename", "confirmed flush failure", "unconfirmed publication"} {
		t.Run(phase, func(t *testing.T) {
			s, root := fresh(t)
			g, e := s.CreateGroup("Synthetic empty group")
			if e != nil {
				t.Fatal(e)
			}
			p, e := s.CreateProfile(simple())
			if e != nil {
				t.Fatal(e)
			}
			dir, e := s.PrepareDataDir(p.ID, p.Revision)
			if e != nil {
				t.Fatal(e)
			}
			marker(t, dir, "unrelated retained data")
			path := filepath.Join(root, stateName)
			before := content(t, path)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			realReplace := s.replace
			switch phase {
			case "cancel before rename":
				s.beforePublish = func(*Store, string) error { cancel(); return nil }
			case "cancel after rename":
				s.replace = func(s *Store, stage string) error { e := realReplace(s, stage); cancel(); return e }
			case "confirmed flush failure":
				s.syncDirectory = func(*os.Root, string) error { return errors.New("synthetic final flush failure") }
			default:
				s.syncDirectory = func(*os.Root, string) error { return os.WriteFile(path, before, 0600) }
			}
			e = s.DeleteGroupContext(ctx, g.ID, g.Revision)
			switch phase {
			case "cancel before rename":
				if !errors.Is(e, context.Canceled) || !bytes.Equal(before, content(t, path)) {
					t.Fatal(e)
				}
				if actual, e := s.GetGroup(g.ID); e != nil || actual != g {
					t.Fatal(actual, e)
				}
			case "cancel after rename":
				if e != nil {
					t.Fatal(e)
				}
				if _, e := s.GetGroup(g.ID); !errors.Is(e, ErrNotFound) {
					t.Fatal(e)
				}
			case "confirmed flush failure":
				if !errors.Is(e, ErrDurabilityUncertain) || errors.Is(e, ErrPublicationUnconfirmed) {
					t.Fatal(e)
				}
				if _, e := s.GetGroup(g.ID); !errors.Is(e, ErrNotFound) {
					t.Fatal(e)
				}
			default:
				if !errors.Is(e, ErrPublicationUnconfirmed) || errors.Is(e, ErrDurabilityUncertain) || !bytes.Equal(before, content(t, path)) {
					t.Fatal(e)
				}
				if _, e := s.GetGroup(g.ID); !errors.Is(e, ErrCorrupt) {
					t.Fatal("unconfirmed store resumed", e)
				}
			}
			if string(content(t, filepath.Join(dir, fixtureName))) != "unrelated retained data" {
				t.Fatal("unrelated profile data altered")
			}
		})
	}
}

func TestDeleteEmptyGroupAndProfileCreationSerializeReferences(t *testing.T) {
	for range 8 {
		s, _ := fresh(t)
		g, e := s.CreateGroup("Synthetic race")
		if e != nil {
			t.Fatal(e)
		}
		d := simple()
		d.GroupID = g.ID
		start := make(chan struct{})
		var wg sync.WaitGroup
		var p Profile
		var createErr, deleteErr error
		wg.Go(func() { <-start; p, createErr = s.CreateProfile(d) })
		wg.Go(func() { <-start; deleteErr = s.DeleteGroupContext(context.Background(), g.ID, g.Revision) })
		close(start)
		wg.Wait()
		if createErr == nil {
			if !errors.Is(deleteErr, ErrGroupInUse) {
				t.Fatal("referenced group removed", createErr, deleteErr)
			}
			if actual, e := s.GetProfile(p.ID); e != nil || actual != p {
				t.Fatal(actual, e)
			}
			if _, e := s.GetGroup(g.ID); e != nil {
				t.Fatal(e)
			}
		} else {
			if deleteErr != nil || !errors.Is(createErr, ErrNotFound) {
				t.Fatal(createErr, deleteErr)
			}
			if _, e := s.GetGroup(g.ID); !errors.Is(e, ErrNotFound) {
				t.Fatal(e)
			}
			if rows, e := s.ListProfiles(); e != nil || len(rows) != 0 {
				t.Fatal(rows, e)
			}
			if entries, e := os.ReadDir(s.DataRoot()); e != nil || len(entries) != 0 {
				t.Fatal(entries, e)
			}
		}
		s.Close()
	}
}
