package templates

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestDeleteExactReferenceAndReopen(t *testing.T) {
	s, dir := fresh(t)
	p, e := s.Create(draft())
	if e != nil {
		t.Fatal(e)
	}
	other, e := s.Create(draft()) // deliberately same name, distinct ID
	if e != nil {
		t.Fatal(e)
	}
	before := body(t, dir)
	for _, tc := range []struct {
		id   string
		rev  uint64
		name string
		want error
	}{
		{p.ID, p.Revision + 1, p.Name, ErrStale},
		{p.ID, p.Revision, "Other", ErrStale},
		{p.ID, p.Revision, " " + p.Name, ErrInvalid},
		{"../../secret", p.Revision, p.Name, ErrInvalid},
		{p.ID, 0, p.Name, ErrInvalid},
	} {
		if e := s.DeleteContext(context.Background(), tc.id, tc.rev, tc.name); !errors.Is(e, tc.want) || !bytes.Equal(before, body(t, dir)) {
			t.Fatal("nonmatching selection mutated store", e)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if e = s.DeleteContext(ctx, p.ID, p.Revision, p.Name); !errors.Is(e, context.Canceled) || !bytes.Equal(before, body(t, dir)) {
		t.Fatal("cancelled deletion", e)
	}
	e = s.DeleteContext(context.Background(), p.ID, p.Revision, p.Name)
	if runtime.GOOS == "windows" {
		if !errors.Is(e, ErrDurability) {
			t.Fatal(e)
		}
	} else if e != nil {
		t.Fatal(e)
	}
	if _, e = s.Get(p.ID); !errors.Is(e, ErrNotFound) {
		t.Fatal(e)
	}
	if got, e := s.Get(other.ID); e != nil || got != other {
		t.Fatal("other reference changed", e)
	}
	if e = s.DeleteContext(context.Background(), p.ID, p.Revision, p.Name); !errors.Is(e, ErrNotFound) {
		t.Fatal("repeat accepted", e)
	}
	if _, e = s.Update(p.ID, p.Revision, draft()); !errors.Is(e, ErrNotFound) {
		t.Fatal("deleted record resurrected", e)
	}
	if e = s.Close(); e != nil {
		t.Fatal(e)
	}
	reopened, e := Open(dir)
	if e != nil {
		t.Fatal(e)
	}
	defer reopened.Close()
	if rows, e := reopened.List(); e != nil || len(rows) != 1 || rows[0] != other {
		t.Fatal("reopen mismatch", e)
	}
}

func TestDeletePublicationFailuresNeverReplay(t *testing.T) {
	t.Run("before publication", func(t *testing.T) {
		s, dir := fresh(t)
		p, e := s.Create(draft())
		if e != nil {
			t.Fatal(e)
		}
		before := body(t, dir)
		s.rename = func(*os.Root, string, string) error { return errors.New("synthetic rename failure") }
		if e = s.DeleteContext(context.Background(), p.ID, p.Revision, p.Name); !errors.Is(e, ErrIO) || !bytes.Equal(before, body(t, dir)) {
			t.Fatal(e)
		}
		if _, e = os.Stat(filepath.Join(dir, stageName)); !errors.Is(e, os.ErrNotExist) {
			t.Fatal("stage not cleaned", e)
		}
	})
	t.Run("durability uncertain", func(t *testing.T) {
		s, _ := fresh(t)
		p, e := s.Create(draft())
		if e != nil {
			t.Fatal(e)
		}
		s.sync = func(*os.Root) error { return errors.New("synthetic sync failure") }
		if e = s.DeleteContext(context.Background(), p.ID, p.Revision, p.Name); !errors.Is(e, ErrDurability) {
			t.Fatal(e)
		}
		if rows, e := s.List(); e != nil || rows == nil || len(rows) != 0 {
			t.Fatal("absence not confirmed", e)
		}
		if e = s.DeleteContext(context.Background(), p.ID, p.Revision, p.Name); !errors.Is(e, ErrNotFound) {
			t.Fatal(e)
		}
	})
	t.Run("readback mismatch", func(t *testing.T) {
		s, dir := fresh(t)
		p, e := s.Create(draft())
		if e != nil {
			t.Fatal(e)
		}
		before := body(t, dir)
		s.sync = func(*os.Root) error { put(t, dir, before); return nil }
		if e = s.DeleteContext(context.Background(), p.ID, p.Revision, p.Name); !errors.Is(e, ErrPublicationUnconfirmed) {
			t.Fatal("unverified receipt", e)
		}
		if _, e = s.Get(p.ID); e != nil {
			t.Fatal(e)
		}
	})
	t.Run("rename outcome unconfirmed", func(t *testing.T) {
		s, _ := fresh(t)
		p, e := s.Create(draft())
		if e != nil {
			t.Fatal(e)
		}
		s.rename = func(root *os.Root, a, b string) error {
			if e := root.Rename(a, b); e != nil {
				return e
			}
			return errors.New("synthetic ambiguous rename")
		}
		if e = s.DeleteContext(context.Background(), p.ID, p.Revision, p.Name); !errors.Is(e, ErrPublicationUnconfirmed) {
			t.Fatal("ambiguous rename trusted", e)
		}
		if _, e = s.Get(p.ID); !errors.Is(e, ErrNotFound) {
			t.Fatal(e)
		}
	})
}

func TestDeleteAndUpdateRaceOnlyOneWins(t *testing.T) {
	s, _ := fresh(t)
	p, e := s.Create(draft())
	if e != nil {
		t.Fatal(e)
	}
	d := draft()
	d.Name = "Revised"
	start := make(chan struct{})
	deleted := make(chan error, 1)
	updated := make(chan error, 1)
	go func() { <-start; deleted <- s.DeleteContext(context.Background(), p.ID, p.Revision, p.Name) }()
	go func() { <-start; _, e := s.Update(p.ID, p.Revision, d); updated <- e }()
	close(start)
	de, ue := <-deleted, <-updated
	if ue == nil {
		if !errors.Is(de, ErrStale) {
			t.Fatal(de)
		}
		if got, e := s.Get(p.ID); e != nil || got.Revision != 2 || got.Name != d.Name {
			t.Fatal(e)
		}
	} else {
		if !errors.Is(ue, ErrNotFound) || !(de == nil || runtime.GOOS == "windows" && errors.Is(de, ErrDurability)) {
			t.Fatal(de, ue)
		}
		if _, e := s.Get(p.ID); !errors.Is(e, ErrNotFound) {
			t.Fatal(e)
		}
	}
}
