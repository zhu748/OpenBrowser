package profiledb

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestMetadataSQLiteCheckProofLifecycle(t *testing.T) {
	s, root := fresh(t)
	if _, e := s.CaptureMetadataSQLiteCheck(nil); !errors.Is(e, ErrInvalid) {
		t.Fatal(e)
	}
	s.mu.Lock()
	if _, e := s.CaptureMetadataSQLiteCheck(t.Context()); !errors.Is(e, ErrBusy) {
		t.Fatal(e)
	}
	s.mu.Unlock()
	c, e := s.CaptureMetadataSQLiteCheck(t.Context())
	if e != nil {
		t.Fatal(e)
	}
	defer c.Close()
	if e = c.Confirm(t.Context()); !errors.Is(e, ErrInvalid) {
		t.Fatal("confirmed before conversion", e)
	}
	if _, e = c.Convert(nil); !errors.Is(e, ErrInvalid) {
		t.Fatal(e)
	}
	if _, e = c.Convert(t.Context()); e != nil {
		t.Fatal(e)
	}
	if e = c.Confirm(t.Context()); e != nil {
		t.Fatal(e)
	}
	if _, e = c.Convert(t.Context()); !errors.Is(e, ErrInvalid) {
		t.Fatal("conversion replayed", e)
	}
	// Change the real synthetic store after the conversion. Confirmation
	// cannot report old counts even if the new metadata is valid.
	if _, e = s.CreateGroup("Synthetic new group"); e != nil {
		t.Fatal(e)
	}
	if e = c.Confirm(t.Context()); !errors.Is(e, ErrMetadataSQLiteChanged) {
		t.Fatal("stale source confirmed", e)
	}
	c.Close()
	if e = c.Confirm(t.Context()); !errors.Is(e, ErrInvalid) {
		t.Fatal(e)
	}
	broken, e := s.CaptureMetadataSQLiteCheck(t.Context())
	if e != nil {
		t.Fatal(e)
	}
	defer broken.Close()
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, e = broken.Convert(ctx); !errors.Is(e, context.Canceled) {
		t.Fatal(e)
	}
	if e = broken.Confirm(t.Context()); !errors.Is(e, ErrInvalid) {
		t.Fatal("failed conversion approved", e)
	}
	// An external change of bytes at the same path is not adopted.
	f := filepath.Join(root, stateName)
	raw := content(t, f)
	if e = os.WriteFile(f, append(raw, '\n'), 0600); e != nil {
		t.Fatal(e)
	}
	if _, e = s.CaptureMetadataSQLiteCheck(t.Context()); e == nil {
		t.Fatal("modified source accepted")
	}
}
