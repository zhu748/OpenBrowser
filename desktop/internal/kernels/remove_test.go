package kernels

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestCompareTagsOrdersNumerically(t *testing.T) {
	cases := []struct {
		a, b string
		want int
	}{
		{"158.0.8127.107", "150.0.7871.186", 1},
		{"v159.0-beta.54", "v159.0-beta.53", 1},
		{"v159.0", "v159.0-beta.54", 1},
		{"v159.0-rc.1", "v159.0-beta.54", 1},
		{"v159.0-beta.1", "v159.0-alpha.5", 1},
		{"v159.0-beta.54", "v160.0", -1},
		{"1.2.3", "1.2.3", 0},
		{"158.0.8127.107", "158.0.8127.107", 0},
		{"150.0.7871.186", "150.0.7871.186", 0},
	}
	for _, c := range cases {
		if got := CompareTags(c.a, c.b); got != c.want {
			t.Errorf("CompareTags(%q,%q)=%d want %d", c.a, c.b, got, c.want)
		}
		if c.want != 0 && CompareTags(c.b, c.a) != -c.want {
			t.Errorf("asymmetric %q %q", c.a, c.b)
		}
	}
}

func TestStoreRemoveDeletesOnlyTheNamedGeneration(t *testing.T) {
	entry := "bin/camoucat-bin"
	if runtime.GOOS == "darwin" {
		entry = "Camoucat.app/Contents/MacOS/camoucat-bin"
	} else if runtime.GOOS == "windows" {
		entry += ".exe"
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	binary, err := os.ReadFile(exe)
	if err != nil {
		t.Fatal(err)
	}
	bodies := map[string][]byte{}
	mk := func(tag, note string) Version {
		body := zipBytes(t, zipEntry{entry, binary, 0755}, zipEntry{"release-info", []byte(note), 0644})
		v, u := nativePackage(t, tag, body)
		bodies[u] = body
		return v
	}
	a, b := mk("v159.0-beta.52", "a"), mk("v159.0-beta.54", "b")
	cache := newTestCache(t, func(r *http.Request) (*http.Response, error) { return resp(200, bodies[r.URL.String()]), nil })
	s, err := NewStore(t.TempDir(), cache)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	pa, err := s.Install(ctx, a, nil)
	if err != nil {
		t.Fatal(err)
	}
	pb, err := s.Install(ctx, b, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Remove(ctx, InstallRef{Kernel: Camoucat, SHA256: "not-a-sha"}); err == nil {
		t.Fatal("invalid reference accepted")
	}
	if err := s.Remove(ctx, pa.Ref); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Inspect(pa.Ref); !errors.Is(err, ErrNotFound) && err == nil {
		t.Fatal("removed generation still present", err)
	}
	if err := s.Remove(ctx, pa.Ref); !errors.Is(err, ErrNotFound) {
		t.Fatal("second removal must report not found", err)
	}
	if _, err := s.Verify(ctx, pb.Ref); err != nil {
		t.Fatal("other generation damaged", err)
	}
	if _, err := os.Stat(filepath.Join(cache.dir, a.Asset.SHA256+".archive")); err != nil {
		t.Fatal("removal must not touch the archive cache", err)
	}
	removed, failures, err := cache.Clear(ctx)
	if err != nil || removed != 2 || len(failures) != 0 {
		t.Fatal(removed, failures, err)
	}
	if _, err := s.Verify(ctx, pb.Ref); err != nil {
		t.Fatal("cache clear damaged an installed generation", err)
	}
}
