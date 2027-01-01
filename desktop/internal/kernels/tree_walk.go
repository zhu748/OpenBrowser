package kernels

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
)

// Avoid fs.ReadDir/WalkDir's unbounded full-directory materialization before
// callbacks can enforce limits. Even an accidentally damaged on-disk tree
// (not just a freshly extracted archive) must honor the entry and path budget.
func boundedKernelDir(ctx context.Context, root *os.Root, name string, limit int) ([]fs.DirEntry, error) {
	if limit < 0 {
		return nil, ErrIntegrity
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	before, err := root.Lstat(name)
	if err != nil {
		return nil, err
	}
	if !privateDirectory(before) {
		return nil, ErrIntegrity
	}
	f, err := root.Open(name)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	actual, err := f.Stat()
	if err != nil || !sameDirectory(before, actual) {
		return nil, errors.Join(ErrIntegrity, err)
	}
	var entries []fs.DirEntry
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		batch, err := f.ReadDir(min(256, limit-len(entries)+1))
		if len(batch) > limit-len(entries) {
			return nil, errors.Join(ErrIntegrity, errors.New("kernel tree entry limit exceeded"))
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
	visible, err := root.Lstat(name)
	if err != nil || !sameDirectory(before, visible) || before.Mode() != visible.Mode() || !before.ModTime().Equal(visible.ModTime()) {
		return nil, errors.Join(ErrIntegrity, err)
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
	return entries, ctx.Err()
}

// Same lexical depth-first order as fs.WalkDir, so the installed tree digest
// format and existing manifests remain unchanged. Bound discovered children
// before recursing, not only those whose later callback happens to run.
func walkKernelTree(ctx context.Context, root *os.Root, visit func(string, os.FileInfo) error) error {
	return walkKernelTreeLimits(ctx, root, maxTreePaths, maxPathIndexBytes, visit)
}

func walkKernelTreeLimits(ctx context.Context, root *os.Root, entries, pathBytes int, visit func(string, os.FileInfo) error) error {
	var walk func(string, int) error
	walk = func(name string, depth int) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if name != "." && (depth > maxPathDepth || !portablePath(name)) {
			return ErrIntegrity
		}
		local := filepath.FromSlash(name)
		info, err := root.Lstat(local)
		if err != nil {
			return err
		}
		if err := visit(name, info); err != nil {
			return err
		}
		if !info.IsDir() {
			return nil
		}
		children, err := boundedKernelDir(ctx, root, local, entries)
		if err != nil {
			return err
		}
		entries -= len(children)
		for _, child := range children {
			if !safeComponent(child.Name()) {
				return ErrIntegrity
			}
			full := path.Join(name, child.Name())
			if depth+1 > maxPathDepth || !portablePath(full) {
				return ErrIntegrity
			}
			n := len(full) + len(strings.ToLower(full))
			if n > pathBytes {
				return errors.Join(ErrIntegrity, errors.New("kernel tree path index exceeds limits"))
			}
			pathBytes -= n
		}
		for _, child := range children {
			if err := walk(path.Join(name, child.Name()), depth+1); err != nil {
				return err
			}
		}
		// A directory replaced after the listing or during child traversal must
		// not be treated as the same tree the visitor already observed.
		visible, err := root.Lstat(local)
		if err != nil || !sameDirectory(info, visible) || info.Mode() != visible.Mode() || !info.ModTime().Equal(visible.ModTime()) {
			return errors.Join(ErrIntegrity, err)
		}
		return nil
	}
	if entries < 0 || pathBytes < 0 {
		return ErrIntegrity
	}
	return walk(".", 0)
}
