package accounts

import (
	"errors"
	"path/filepath"
	"testing"
)

func TestStoreDelete(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "accounts"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	a, err := s.Create(AccountDraft{Label: "Shop-01", Platform: "Demo", Remark: "note"})
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Delete(a.ID, a.Revision+1); !errors.Is(err, ErrStale) {
		t.Fatalf("expected ErrStale, got %v", err)
	}
	if err := s.Delete(a.ID, a.Revision); err != nil {
		t.Fatalf("delete failed: %v", err)
	}
	if err := s.Delete(a.ID, a.Revision); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound, got %v", err)
	}
	rows, err := s.List()
	if err != nil || len(rows) != 0 {
		t.Fatalf("expected empty list, got len=%d err=%v", len(rows), err)
	}
}
