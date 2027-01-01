package kernels

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
)

// Limit direct children before any per-entry metadata walk. With the
// downloader asset bound, all aggregate logical byte counts are safe JS ints.
const maxCacheStatsEntries = 4096

var (
	ErrCacheStatsUnavailable = errors.New("kernel cache statistics unavailable")
	ErrCacheStatsChanged     = errors.New("kernel cache changed during observation")
	ErrCacheStatsLimit       = errors.New("kernel cache statistics entry limit exceeded")
)

// CacheStats reports observed logical directory-entry sizes only. Archive
// names are not evidence of valid archive contents. LockCount is a count of
// ordinary lock-named entries, not a test of whether a lock is held. Neither
// hard-link uniqueness nor physical allocation/reclaimability is asserted.
type CacheStats struct {
	ArchiveCount  int   `json:"archiveCount"`
	ArchiveBytes  int64 `json:"archiveBytes"`
	PartialCount  int   `json:"partialCount"`
	PartialBytes  int64 `json:"partialBytes"`
	LockCount     int   `json:"lockCount"`
	UnknownCount  int   `json:"unknownCount"`
	UnprovenCount int   `json:"unprovenCount"`
}

// CacheStats uses only the cache fixed by normal Store initialization.
func (s *Store) CacheStats(ctx context.Context) (CacheStats, error) {
	if s == nil || s.cache == nil {
		return CacheStats{}, ErrCacheStatsUnavailable
	}
	return s.cache.observeStats(ctx, nil)
}

func (c *Cache) observeStats(ctx context.Context, between func()) (CacheStats, error) {
	if c == nil || c.rootInfo == nil || ctx == nil || ctx.Err() != nil {
		return CacheStats{}, ErrCacheStatsUnavailable
	}
	parent, e := os.OpenRoot(filepath.Dir(c.dir))
	if e != nil {
		return CacheStats{}, ErrCacheStatsUnavailable
	}
	defer parent.Close()
	leaf := filepath.Base(c.dir)
	named, e := parent.Lstat(leaf)
	if e != nil || !sameDirectory(c.rootInfo, named) {
		return CacheStats{}, ErrCacheStatsChanged
	}
	root, e := parent.OpenRoot(leaf)
	if e != nil {
		return CacheStats{}, ErrCacheStatsUnavailable
	}
	defer root.Close()
	checkRoot := func() error {
		if ctx.Err() != nil {
			return ErrCacheStatsUnavailable
		}
		if exactDirectory(parent, leaf, root, c.rootInfo) != nil || exactStoreRoot(c.dir, root, c.rootInfo) != nil {
			return ErrCacheStatsChanged
		}
		return nil
	}
	if e = checkRoot(); e != nil {
		return CacheStats{}, e
	}
	before, e := root.Stat(".")
	if e != nil {
		return CacheStats{}, ErrCacheStatsUnavailable
	}
	first, e := cacheStatsEntries(ctx, root)
	if e != nil {
		return CacheStats{}, e
	}
	if between != nil {
		between()
	} // deterministic synthetic race seam; not a binding
	if e = checkRoot(); e != nil {
		return CacheStats{}, e
	}
	second, e := cacheStatsEntries(ctx, root)
	if e != nil {
		return CacheStats{}, e
	}
	if e = checkRoot(); e != nil {
		return CacheStats{}, e
	}
	after, e := root.Stat(".")
	if e != nil {
		return CacheStats{}, ErrCacheStatsUnavailable
	}
	if !sameDirectory(before, after) || !before.ModTime().Equal(after.ModTime()) || len(first) != len(second) {
		return CacheStats{}, ErrCacheStatsChanged
	}
	var out CacheStats
	for name, a := range first {
		if ctx.Err() != nil {
			return CacheStats{}, ErrCacheStatsUnavailable
		}
		b, ok := second[name]
		if !ok || !os.SameFile(a, b) || a.Size() != b.Size() || a.Mode() != b.Mode() || !a.ModTime().Equal(b.ModTime()) {
			return CacheStats{}, ErrCacheStatsChanged
		}
		stem, ext, ok := strings.Cut(name, ".")
		if !ok || !shaDigest.MatchString("sha256:"+stem) || (ext != "archive" && ext != "part" && ext != "lock") {
			out.UnknownCount++
			continue
		}
		if !a.Mode().IsRegular() || !privateRoot(a) || a.Size() < 0 || a.Size() > maxAssetBytes || (ext == "archive" && a.Size() == 0) || (ext == "lock" && a.Size() != 0) {
			out.UnprovenCount++
			continue
		}
		switch ext {
		case "archive":
			out.ArchiveCount++
			out.ArchiveBytes += a.Size()
		case "part":
			out.PartialCount++
			out.PartialBytes += a.Size()
		case "lock":
			out.LockCount++
		}
	}
	if e = checkRoot(); e != nil {
		return CacheStats{}, e
	}
	return out, nil
}

// Only the directory handle is opened. Lstat obtains per-entry metadata
// without following symbolic links or opening/reading archive/part/lock data.
func cacheStatsEntries(ctx context.Context, root *os.Root) (map[string]os.FileInfo, error) {
	f, e := root.Open(".")
	if e != nil {
		return nil, ErrCacheStatsUnavailable
	}
	names, e := f.Readdirnames(maxCacheStatsEntries + 1)
	closeErr := f.Close()
	if len(names) > maxCacheStatsEntries {
		return nil, ErrCacheStatsLimit
	}
	if e != nil && !errors.Is(e, io.EOF) || closeErr != nil {
		return nil, ErrCacheStatsUnavailable
	}
	out := make(map[string]os.FileInfo, len(names))
	for _, name := range names {
		if ctx.Err() != nil {
			return nil, ErrCacheStatsUnavailable
		}
		if _, duplicate := out[name]; duplicate {
			return nil, ErrCacheStatsChanged
		}
		info, e := root.Lstat(name)
		if errors.Is(e, os.ErrNotExist) {
			return nil, ErrCacheStatsChanged
		}
		if e != nil {
			return nil, ErrCacheStatsUnavailable
		}
		out[name] = info
	}
	return out, nil
}
