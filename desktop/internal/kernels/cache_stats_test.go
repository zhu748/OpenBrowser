package kernels

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func statsCache(t *testing.T) *Cache {
	t.Helper()
	c, e := NewCache(filepath.Join(t.TempDir(), "kernel-cache"))
	if e != nil {
		t.Fatal(e)
	}
	return c
}
func statsFile(t *testing.T, c *Cache, name, body string) string {
	t.Helper()
	p := filepath.Join(c.dir, name)
	if e := os.WriteFile(p, []byte(body), 0600); e != nil {
		t.Fatal(e)
	}
	return p
}
func TestCacheStatsStableAggregateOnly(t *testing.T) {
	c := statsCache(t)
	ctx := context.Background()
	if got, e := c.observeStats(ctx, nil); e != nil || got != (CacheStats{}) {
		t.Fatal(got, e)
	}
	a, b, d := strings.Repeat("a", 64), strings.Repeat("b", 64), strings.Repeat("d", 64)
	statsFile(t, c, a+".archive", "not a valid archive")
	statsFile(t, c, a+".part", "partial")
	statsFile(t, c, b+".part", "")
	statsFile(t, c, b+".lock", "")
	statsFile(t, c, d+".archive", "")
	statsFile(t, c, "legacy-secret-filename", "never read")
	if e := os.Mkdir(filepath.Join(c.dir, d+".part"), 0700); e != nil {
		t.Fatal(e)
	}
	statsFile(t, c, filepath.Join(d+".part", "nested.archive"), "not counted")
	before, e := os.ReadDir(c.dir)
	if e != nil {
		t.Fatal(e)
	}
	got, e := c.observeStats(ctx, nil)
	want := CacheStats{ArchiveCount: 1, ArchiveBytes: 19, PartialCount: 2, PartialBytes: 7, LockCount: 1, UnknownCount: 1, UnprovenCount: 2}
	if e != nil || got != want {
		t.Fatal(got, want, e)
	}
	after, e := os.ReadDir(c.dir)
	if e != nil || len(before) != len(after) {
		t.Fatal("modified cache", e)
	}
}
func TestCacheStatsNeverFollowsSymlinks(t *testing.T) {
	c := statsCache(t)
	outside := filepath.Join(t.TempDir(), "untouched")
	if e := os.WriteFile(outside, []byte("synthetic secret"), 0600); e != nil {
		t.Fatal(e)
	}
	if e := os.Symlink(outside, filepath.Join(c.dir, strings.Repeat("f", 64)+".archive")); e != nil {
		t.Skip("symlink creation unsupported", e)
	}
	got, e := c.observeStats(context.Background(), nil)
	if e != nil || got != (CacheStats{UnprovenCount: 1}) {
		t.Fatal(got, e)
	}
	b, e := os.ReadFile(outside)
	if e != nil || string(b) != "synthetic secret" {
		t.Fatal("target changed", e)
	}
}
func TestCacheStatsChangesFailClosed(t *testing.T) {
	name := strings.Repeat("a", 64) + ".archive"
	for _, kind := range []string{"add", "remove", "resize", "modtime", "replace", "root"} {
		t.Run(kind, func(t *testing.T) {
			c := statsCache(t)
			p := statsFile(t, c, name, "same size")
			info, e := os.Stat(p)
			if e != nil {
				t.Fatal(e)
			}
			dirInfo, e := os.Stat(c.dir)
			if e != nil {
				t.Fatal(e)
			}
			got, e := c.observeStats(context.Background(), func() {
				switch kind {
				case "add":
					statsFile(t, c, "new", "")
				case "remove":
					if e := os.Remove(p); e != nil {
						t.Fatal(e)
					}
				case "resize":
					if e := os.Truncate(p, 0); e != nil {
						t.Fatal(e)
					}
				case "modtime":
					if e := os.Chtimes(p, time.Now(), info.ModTime().Add(-time.Hour)); e != nil {
						t.Fatal(e)
					}
				case "replace":
					if e := os.Rename(p, p+".old"); e != nil {
						t.Fatal(e)
					}
					statsFile(t, c, name, "same size")
					if e := os.Chtimes(p, time.Now(), info.ModTime()); e != nil {
						t.Fatal(e)
					}
					if e := os.Remove(p + ".old"); e != nil {
						t.Fatal(e)
					}
					// Preserve size, file modification time, directory modification
					// time and name. The identity comparison alone must reject.
					if e := os.Chtimes(c.dir, time.Now(), dirInfo.ModTime()); e != nil {
						t.Fatal(e)
					}
				case "root":
					if e := os.Rename(c.dir, c.dir+"-old"); e != nil {
						t.Skip("directory rename unsupported", e)
					}
					if e := os.Mkdir(c.dir, 0700); e != nil {
						t.Fatal(e)
					}
				}
			})
			if !errors.Is(e, ErrCacheStatsChanged) || got != (CacheStats{}) {
				t.Fatal(got, e)
			}
		})
	}
}
func TestCacheStatsBoundedAndCancellation(t *testing.T) {
	c := statsCache(t)
	for i := range maxCacheStatsEntries + 1 {
		statsFile(t, c, fmt.Sprintf("unknown-%d", i), "")
	}
	if got, e := c.observeStats(context.Background(), nil); !errors.Is(e, ErrCacheStatsLimit) || got != (CacheStats{}) {
		t.Fatal(got, e)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if got, e := c.observeStats(ctx, nil); !errors.Is(e, ErrCacheStatsUnavailable) || got != (CacheStats{}) {
		t.Fatal(got, e)
	}
}
