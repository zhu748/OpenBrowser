package profiledb

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestExactKernelReferencesSingleProofAndNoMutation(t *testing.T) {
	s, root := fresh(t)
	d := simple()
	pin := d.Pin()
	for i := 0; i < 2; i++ {
		p, e := s.CreateProfile(d)
		if e != nil {
			t.Fatal(e)
		}
		if i == 1 {
			if _, e = s.SetProfileArchived(context.Background(), p.ID, p.Revision, true); e != nil {
				t.Fatal(e)
			}
		}
	}
	for _, other := range []ProfileDraft{
		{Name: "Other digest", Family: d.Family, Version: d.Version, KernelDigest: strings.Repeat("b", 64)},
		{Name: "Other tag", Family: d.Family, Version: "146.0.0.0", KernelDigest: d.KernelDigest},
		{Name: "Other family", Family: Firefox, Version: d.Version, KernelDigest: d.KernelDigest},
	} {
		if _, e := s.CreateProfile(other); e != nil {
			t.Fatal(e)
		}
	}
	before := content(t, filepath.Join(root, stateName))
	n := 0
	s.onStateProof = func() { n++ }
	got, e := s.CountKernelReferences(context.Background(), pin)
	if e != nil || got != (KernelReferences{Active: 1, Archived: 1}) || n != 1 {
		t.Fatalf("references %+v proof count %d err %v", got, n, e)
	}
	zero := pin
	zero.KernelDigest = strings.Repeat("c", 64)
	if got, e = s.CountKernelReferences(context.Background(), zero); e != nil || got != (KernelReferences{}) {
		t.Fatal(got, e)
	}
	if !bytes.Equal(before, content(t, filepath.Join(root, stateName))) {
		t.Fatal("unexpected write")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, e = s.CountKernelReferences(ctx, pin); !errors.Is(e, context.Canceled) {
		t.Fatal(e)
	}
	s.mu.Lock()
	_, e = s.CountKernelReferences(context.Background(), pin)
	s.mu.Unlock()
	if !errors.Is(e, ErrBusy) {
		t.Fatal(e)
	}
	if _, e = s.CountKernelReferences(context.Background(), KernelPin{}); !errors.Is(e, ErrInvalid) {
		t.Fatal(e)
	}
	s.onStateProof = nil
	if e = s.Close(); e != nil {
		t.Fatal(e)
	}
	reopened, e := Open(root)
	if e != nil {
		t.Fatal(e)
	}
	defer reopened.Close()
	if got, e = reopened.CountKernelReferences(context.Background(), pin); e != nil || got != (KernelReferences{Active: 1, Archived: 1}) {
		t.Fatal(got, e)
	}
	if e = os.WriteFile(filepath.Join(root, stateName), append(before, '\n'), 0600); e != nil {
		t.Fatal(e)
	}
	if got, e = reopened.CountKernelReferences(context.Background(), pin); e == nil || got != (KernelReferences{}) {
		t.Fatal("unconfirmed metadata counted", got, e)
	}
}
