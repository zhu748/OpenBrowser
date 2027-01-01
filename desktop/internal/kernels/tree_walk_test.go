package kernels

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

// A normal, small local payload fixture confirms lexical ordering and
// deterministic bounded error handling independently of archive extraction.
func TestBoundedKernelTreeWalk(t *testing.T) {
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "sub"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"z.txt", "sub/b.txt", "a.txt"} {
		if err := os.WriteFile(filepath.Join(dir, filepath.FromSlash(name)), []byte("fixture"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	r, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	var names []string
	visit := func(name string, _ os.FileInfo) error {
		names = append(names, name)
		return nil
	}
	if err := walkKernelTreeLimits(context.Background(), r, 4, 256, visit); err != nil {
		t.Fatal(err)
	}
	if want := []string{".", "a.txt", "sub", "sub/b.txt", "z.txt"}; !reflect.DeepEqual(names, want) {
		t.Fatalf("walk order = %v want %v", names, want)
	}
	if err := walkKernelTreeLimits(context.Background(), r, 3, 256, visit); !errors.Is(err, ErrIntegrity) {
		t.Fatalf("expected entry quota, got %v", err)
	}
	if err := walkKernelTreeLimits(context.Background(), r, 4, 2, visit); !errors.Is(err, ErrIntegrity) {
		t.Fatalf("expected path quota, got %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := walkKernelTree(ctx, r, visit); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected cancellation, got %v", err)
	}
}
