package proxies

import (
	"errors"
	"path/filepath"
	"testing"
)

func TestStoreDelete(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "proxies"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	v, err := s.Create(Draft{Name: "Temp", Protocol: HTTP, Host: "127.0.0.1", Port: 8080, Remark: "r"}, RetainAuth())
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Delete(v.ID, v.Revision+1); !errors.Is(err, ErrStale) {
		t.Fatalf("expected ErrStale, got %v", err)
	}
	if err := s.Delete(v.ID, v.Revision); err != nil {
		t.Fatalf("delete failed: %v", err)
	}
	if err := s.Delete(v.ID, v.Revision); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound, got %v", err)
	}
	rows, err := s.List()
	if err != nil || len(rows) != 0 {
		t.Fatalf("expected empty list, got len=%d err=%v", len(rows), err)
	}
}
