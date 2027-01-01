package profilebackup

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"sort"
)

// Unlike fs.ReadDir/fs.WalkDir, never materialize an unbounded directory
// before checking the operation's capacity or cancellation. Stable sorted
// traversal preserves the existing on-disk digest format.
func boundedReadDir(ctx context.Context, r *os.Root, name string, limit int) ([]fs.DirEntry, error) {
	if limit < 0 {
		return nil, ErrCapacity
	}
	if e := ctx.Err(); e != nil {
		return nil, e
	}
	before, e := r.Lstat(name)
	if e != nil {
		return nil, e
	}
	base, e := r.Stat(".")
	if e != nil {
		return nil, e
	}
	if !before.IsDir() || !sameFilesystem(base, before) {
		return nil, ErrUnsafe
	}
	f, e := r.Open(name)
	if e != nil {
		return nil, e
	}
	defer f.Close()
	held, e := f.Stat()
	if e != nil || !os.SameFile(before, held) {
		return nil, ErrChanged
	}
	var entries []fs.DirEntry
	for {
		if e = ctx.Err(); e != nil {
			return nil, e
		}
		n := min(256, limit-len(entries)+1)
		batch, err := f.ReadDir(n)
		if len(batch) > limit-len(entries) {
			return nil, ErrCapacity
		}
		entries = append(entries, batch...)
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, err
		}
		if len(batch) == 0 {
			break
		}
	}
	visible, e := r.Lstat(name)
	if e != nil || !os.SameFile(before, visible) || !before.ModTime().Equal(visible.ModTime()) || before.Mode() != visible.Mode() {
		return nil, ErrChanged
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
	return entries, ctx.Err()
}

func boundedWalk(ctx context.Context, r *os.Root, limit int, visit func(string, fs.DirEntry, error) error) error {
	if limit < 1 {
		return ErrCapacity
	}
	if e := ctx.Err(); e != nil {
		return e
	}
	base, e := r.Stat(".")
	if e != nil {
		return e
	}
	remaining := limit - 1
	var walk func(string, fs.DirEntry) error
	walk = func(name string, entry fs.DirEntry) error {
		if e := ctx.Err(); e != nil {
			return e
		}
		if e := visit(name, entry, nil); e != nil {
			return e
		}
		if !entry.IsDir() {
			return nil
		}
		children, e := boundedReadDir(ctx, r, filepath.FromSlash(name), remaining)
		if e != nil {
			return e
		}
		remaining -= len(children)
		for _, child := range children {
			if e = walk(path.Join(name, child.Name()), child); e != nil {
				return e
			}
		}
		return nil
	}
	return walk(".", fs.FileInfoToDirEntry(base))
}
