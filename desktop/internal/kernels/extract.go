package kernels

import (
	"archive/tar"
	"archive/zip"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strings"
	"unicode/utf8"
)

const (
	maxFiles          = 100000
	maxExpanded int64 = 12 << 30
	maxEntry    int64 = 4 << 30
)

type extractTree struct {
	root    *os.Root
	ctx     context.Context
	entries int
	total   int64
	seen    map[string]string
	links   []entryLink
}
type entryLink struct {
	name, target string
	hard         bool
}

func newTree(ctx context.Context, root *os.Root) *extractTree {
	return &extractTree{root: root, ctx: ctx, seen: map[string]string{}}
}
func safeComponent(c string) bool {
	if c == "" || c == "." || c == ".." || len(c) > 255 || strings.ContainsAny(c, "\\:\x00<>|\"?*") || strings.TrimRight(c, " .") != c {
		return false
	}
	for _, v := range c {
		if v < 32 {
			return false
		}
	}
	stem := strings.ToUpper(strings.SplitN(c, ".", 2)[0])
	switch stem {
	case "CON", "NUL", "AUX", "PRN", "CONIN$", "CONOUT$":
		return false
	}
	if len(stem) >= 4 && (strings.HasPrefix(stem, "COM") || strings.HasPrefix(stem, "LPT")) && strings.Contains("123456789¹²³", stem[3:]) {
		return false
	}
	return true
}
func portablePath(s string) bool {
	if !utf8.ValidString(s) || s == "." || !fs.ValidPath(s) || len(s) > 4096 {
		return false
	}
	for _, c := range strings.Split(s, "/") {
		if !safeComponent(c) {
			return false
		}
	}
	return true
}
func (t *extractTree) record(raw string, dir bool) (string, error) {
	if err := t.ctx.Err(); err != nil {
		return "", err
	}
	t.entries++
	if t.entries > maxFiles {
		return "", errors.New("archive contains too many entries")
	}
	n := strings.TrimPrefix(raw, "./")
	if dir {
		n = strings.TrimSuffix(n, "/")
	}
	if !portablePath(n) {
		return "", fmt.Errorf("unsafe archive path %q", raw)
	}
	// Reject collisions in parent directory spelling even on case-sensitive hosts.
	cur := ""
	for _, c := range strings.Split(n, "/") {
		if cur != "" {
			cur += "/"
		}
		cur += c
		k := strings.ToLower(cur)
		if old, ok := t.seen[k]; ok && old != cur {
			return "", errors.New("archive has ambiguous case-colliding names")
		}
		t.seen[k] = cur
	}
	return filepath.FromSlash(n), nil
}
func (t *extractTree) dir(name string) error { return t.root.MkdirAll(name, 0755) }
func (t *extractTree) file(name string, size int64, mode fs.FileMode, r io.Reader) error {
	if size < 0 || size > maxEntry || size > maxExpanded-t.total {
		return errors.New("archive exceeds extraction limits")
	}
	t.total += size
	if e := t.dir(filepath.Dir(name)); e != nil {
		return e
	}
	perm := fs.FileMode(0644)
	if mode&0111 != 0 {
		perm = 0755
	}
	f, e := t.root.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, perm)
	if e != nil {
		return e
	}
	n, e := io.Copy(f, contextReader{t.ctx, io.LimitReader(r, size+1)})
	if e == nil && n == size {
		e = f.Sync()
	}
	closeErr := f.Close()
	if e != nil {
		return e
	}
	if n != size {
		return errors.New("incorrect expanded entry size")
	}
	return closeErr
}
func (t *extractTree) link(name, target string, hard bool) error {
	if target == "" || len(target) > 4096 || strings.HasPrefix(target, "/") || strings.ContainsAny(target, "\\:\x00") {
		return errors.New("unsafe archive link")
	}
	for _, c := range strings.Split(target, "/") {
		if c != "." && c != ".." && !safeComponent(c) {
			return errors.New("unsafe archive link component")
		}
	}
	dest := target
	if !hard {
		dest = path.Join(path.Dir(filepath.ToSlash(name)), target)
	}
	if !portablePath(dest) {
		return errors.New("archive link leaves extraction directory")
	}
	t.links = append(t.links, entryLink{name, target, hard})
	return nil
}
func (t *extractTree) finish() error {
	// All directories and regular files are complete before any link is created;
	// no file can subsequently be written through a link supplied by the archive.
	for _, l := range t.links {
		if e := t.ctx.Err(); e != nil {
			return e
		}
		if e := t.dir(filepath.Dir(l.name)); e != nil {
			return e
		}
		var e error
		if l.hard {
			fi, er := t.root.Lstat(filepath.FromSlash(l.target))
			if er != nil || !fi.Mode().IsRegular() {
				return errors.New("invalid hard link target")
			}
			e = t.root.Link(filepath.FromSlash(l.target), l.name)
		} else {
			e = t.root.Symlink(filepath.FromSlash(l.target), l.name)
		}
		if e != nil {
			return e
		}
	}
	// Root.Stat must resolve each complete link chain without escaping the root.
	for _, l := range t.links {
		if _, e := t.root.Stat(l.name); e != nil {
			return fmt.Errorf("unresolved or escaping link %s: %w", l.name, e)
		}
	}
	return nil
}
func extractZIP(ctx context.Context, archive string, target *os.Root) error {
	z, e := zip.OpenReader(archive)
	if e != nil {
		return e
	}
	defer z.Close()
	if len(z.File) > maxFiles {
		return errors.New("archive contains too many entries")
	}
	tree := newTree(ctx, target)
	for _, v := range z.File {
		mode := v.Mode()
		dir := mode.IsDir()
		name, e := tree.record(v.Name, dir)
		if e != nil {
			return e
		}
		if dir {
			if e := tree.dir(name); e != nil {
				return e
			}
			continue
		}
		if v.UncompressedSize64 > uint64(maxEntry) {
			return errors.New("archive entry too large")
		}
		r, e := v.Open()
		if e != nil {
			return e
		}
		switch {
		case mode.IsRegular():
			e = tree.file(name, int64(v.UncompressedSize64), mode, r)
		case mode&fs.ModeSymlink != 0:
			var b []byte
			b, e = io.ReadAll(io.LimitReader(r, 4097))
			if e == nil {
				e = tree.link(name, string(b), false)
			}
		default:
			e = errors.New("unsupported archive entry type")
		}
		ce := r.Close()
		if e != nil {
			return e
		}
		if ce != nil {
			return ce
		}
	}
	return tree.finish()
}
func extractTAR(ctx context.Context, input io.Reader, target *os.Root) error {
	tree := newTree(ctx, target)
	tr := tar.NewReader(input)
	for {
		h, e := tr.Next()
		if e == io.EOF {
			break
		}
		if e != nil {
			return e
		}
		name, e := tree.record(h.Name, h.Typeflag == tar.TypeDir)
		if e != nil {
			return e
		}
		switch h.Typeflag {
		case tar.TypeDir:
			e = tree.dir(name)
		case tar.TypeReg, tar.TypeRegA:
			e = tree.file(name, h.Size, h.FileInfo().Mode(), tr)
		case tar.TypeSymlink, tar.TypeLink:
			e = tree.link(name, h.Linkname, h.Typeflag == tar.TypeLink)
		default:
			return errors.New("unsupported tar entry type")
		}
		if e != nil {
			return e
		}
	}
	return tree.finish()
}
func extractXZ(ctx context.Context, archive string, target *os.Root) error {
	f, e := os.Open(archive)
	if e != nil {
		return e
	}
	defer f.Close()
	// Never run tar or a command from the archive; xz only decodes bytes. A
	// missing host decompressor is an explicit unsupported installation result.
	cmd := exec.CommandContext(ctx, "/usr/bin/xz", "--decompress", "--stdout", "--memlimit-decompress=256MiB", "--threads=1")
	cmd.Env = []string{"LC_ALL=C"}
	cmd.Stdin = f
	p, e := cmd.StdoutPipe()
	if e != nil {
		return e
	}
	if e = cmd.Start(); e != nil {
		return fmt.Errorf("system XZ decompressor: %w", e)
	}
	e = extractTAR(ctx, p, target)
	if e == nil {
		b, err := io.ReadAll(io.LimitReader(p, (1<<20)+1))
		if err != nil {
			e = err
		} else if len(b) > 1<<20 || strings.Trim(string(b), "\x00") != "" {
			e = errors.New("unexpected trailing tar contents")
		}
	}
	if e != nil {
		_ = p.Close()
		_ = cmd.Process.Kill()
	}
	waitErr := cmd.Wait()
	if e != nil {
		return e
	}
	return waitErr
}
