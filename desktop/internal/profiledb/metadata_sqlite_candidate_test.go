package profiledb

import (
	"context"
	"errors"
	"testing"
)

func TestMetadataSQLiteCandidateSingleOwnerAndConversionGate(t *testing.T) {
	s, _ := fresh(t)
	frozen, e := s.CaptureMetadataSQLiteCheck(t.Context())
	if e != nil {
		t.Fatal(e)
	}
	defer frozen.Close()
	first, e := frozen.PrepareMetadataSQLiteCandidate(t.Context())
	if e != nil {
		t.Fatal(e)
	}
	defer first.Close()
	// Moving the frozen proof makes its previous handle unusable and Close
	// cannot invalidate the candidate's retained source identity.
	if e := frozen.Confirm(t.Context()); !errors.Is(e, ErrInvalid) {
		t.Fatal(e)
	}
	frozen.Close()
	second, e := s.CaptureMetadataSQLiteCheck(t.Context())
	if e != nil {
		t.Fatal(e)
	}
	defer second.Close()
	if _, e = second.PrepareMetadataSQLiteCandidate(t.Context()); !errors.Is(e, ErrBusy) {
		t.Fatal("parallel export admitted", e)
	}
	if _, e = second.Convert(t.Context()); !errors.Is(e, ErrBusy) {
		t.Fatal("parallel heavy check admitted", e)
	}
	owner, e := first.Claim(t.Context())
	if e != nil {
		t.Fatal(e)
	}
	defer owner.Close()
	if _, e = first.Claim(t.Context()); !errors.Is(e, ErrInvalid) {
		t.Fatal("claim replay admitted", e)
	}
	first.Close()
	if e = owner.ConfirmCurrent(t.Context()); e != nil {
		t.Fatal("claimed owner lost proof", e)
	}
	if _, _, e = owner.Material(t.Context()); e != nil {
		t.Fatal(e)
	}
	owner.Close()
	if _, e = second.Convert(t.Context()); e != nil {
		t.Fatal("released gate still busy", e)
	}
	if e = second.Confirm(t.Context()); e != nil {
		t.Fatal(e)
	}
	if _, _, e = owner.Material(t.Context()); !errors.Is(e, ErrInvalid) {
		t.Fatal("closed material exposed", e)
	}
}
func TestMetadataSQLiteCandidateCancelledClaimReleasesGate(t *testing.T) {
	s, _ := fresh(t)
	frozen, e := s.CaptureMetadataSQLiteCheck(t.Context())
	if e != nil {
		t.Fatal(e)
	}
	defer frozen.Close()
	candidate, e := frozen.PrepareMetadataSQLiteCandidate(t.Context())
	if e != nil {
		t.Fatal(e)
	}
	defer candidate.Close()
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, e = candidate.Claim(ctx); !errors.Is(e, context.Canceled) {
		t.Fatal(e)
	}
	if _, e = candidate.Claim(t.Context()); !errors.Is(e, ErrInvalid) {
		t.Fatal("canceled candidate reused", e)
	}
	next, e := s.CaptureMetadataSQLiteCheck(t.Context())
	if e != nil {
		t.Fatal(e)
	}
	defer next.Close()
	if _, e = next.Convert(t.Context()); e != nil {
		t.Fatal(e)
	}
	// Zero value cannot supply an arbitrary image or source.
	if _, e = (&MetadataSQLiteCandidate{}).Claim(t.Context()); !errors.Is(e, ErrInvalid) {
		t.Fatal(e)
	}
	if e = (&MetadataSQLitePublication{}).VerifyImage(t.Context(), []byte("not SQLite")); !errors.Is(e, ErrInvalid) {
		t.Fatal(e)
	}
}
