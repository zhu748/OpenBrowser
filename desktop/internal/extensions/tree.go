package extensions

import (
	"archive/zip"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/cases"
	"golang.org/x/text/unicode/norm"
)

const (
	maxArchiveBytes  = 128 << 20
	maxTreeBytes     = 256 << 20
	maxFileBytes     = 64 << 20
	maxEntries       = 4096
	maxPathBytes     = 512
	maxDepth         = 32
	maxManifestBytes = 1 << 20
)

type treeBudget struct {
	entries map[string]treePath
	files   int
	bytes   int64
}
type treePath struct {
	actual        string
	dir, explicit bool
}

func newTreeBudget() *treeBudget { return &treeBudget{entries: map[string]treePath{}} }

func portablePath(raw string) (string, error) {
	if raw == "" || len(raw) > maxPathBytes || !utf8.ValidString(raw) || strings.Contains(raw, "\\") || path.IsAbs(raw) {
		return "", ErrUnsafePackage
	}
	parts := strings.Split(raw, "/")
	if len(parts) > maxDepth {
		return "", ErrPackageLimit
	}
	for _, part := range parts {
		if part == "" || part == "." || part == ".." || len(part) > 128 || strings.HasSuffix(part, " ") || strings.HasSuffix(part, ".") || strings.ContainsAny(part, ":<>|\"?*") {
			return "", ErrUnsafePackage
		}
		for _, r := range part {
			if unicode.IsControl(r) || unicode.Is(unicode.Bidi_Control, r) {
				return "", ErrUnsafePackage
			}
		}
		reserved := strings.ToUpper(strings.SplitN(part, ".", 2)[0])
		switch reserved {
		case "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9", "COM¹", "COM²", "COM³", "LPT¹", "LPT²", "LPT³":
			return "", ErrUnsafePackage
		}
	}
	return raw, nil
}
func foldedPath(name string) string { return cases.Fold().String(norm.NFC.String(name)) }

// Include implicit parent directories in the collision and count budget, so
// A/file and a/other, file versus directory, and canonical Unicode aliases
// cannot become differently interpreted entries across filesystems.
func (b *treeBudget) add(name string, dir bool, size int64) error {
	if _, err := portablePath(name); err != nil {
		return err
	}
	parts := strings.Split(name, "/")
	for i := range parts {
		actual := strings.Join(parts[:i+1], "/")
		key := foldedPath(actual)
		last := i == len(parts)-1
		isDir := !last || dir
		if old, ok := b.entries[key]; ok {
			if old.actual != actual || old.dir != isDir || last && old.explicit {
				return ErrUnsafePackage
			}
			if last {
				old.explicit = true
				b.entries[key] = old
			}
		} else {
			if len(b.entries) >= maxEntries {
				return ErrPackageLimit
			}
			b.entries[key] = treePath{actual: actual, dir: isDir, explicit: last}
		}
	}
	if !dir {
		if size < 0 || size > maxFileBytes || size > maxTreeBytes-b.bytes {
			return ErrPackageLimit
		}
		if name == "manifest.json" && size > maxManifestBytes {
			return ErrInvalidManifest
		}
		b.files++
		b.bytes += size
	}
	return nil
}

type ctxReader struct {
	ctx context.Context
	r   io.Reader
}

func (r ctxReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.r.Read(p)
}

func checkFileIdentity(root *os.Root, name string, original os.FileInfo, f *os.File) error {
	current, err := root.Lstat(filepath.FromSlash(name))
	if err != nil {
		return err
	}
	opened, err := f.Stat()
	if err != nil {
		return err
	}
	if !original.Mode().IsRegular() || !current.Mode().IsRegular() || !opened.Mode().IsRegular() || !os.SameFile(original, opened) || !os.SameFile(current, opened) || original.Size() != opened.Size() {
		return ErrUnsafePackage
	}
	if err := singleLink(f); err != nil {
		return err
	}
	return nil
}
func openRegular(root *os.Root, name string, original os.FileInfo) (*os.File, error) {
	f, err := root.OpenFile(filepath.FromSlash(name), sourceOpenFlags(), 0)
	if err != nil {
		return nil, err
	}
	if err := checkFileIdentity(root, name, original, f); err != nil {
		return nil, errors.Join(err, f.Close())
	}
	return f, nil
}
func copyRegular(ctx context.Context, dst *os.Root, name string, reader io.Reader, size int64) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if parent := path.Dir(name); parent != "." {
		if err := dst.MkdirAll(filepath.FromSlash(parent), 0700); err != nil {
			return err
		}
	}
	f, err := dst.OpenFile(filepath.FromSlash(name), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	n, copyErr := io.Copy(f, io.LimitReader(ctxReader{ctx, reader}, size+1))
	if copyErr == nil && n != size {
		copyErr = fmt.Errorf("%w: entry length changed", ErrUnsafePackage)
	}
	return errors.Join(copyErr, f.Sync(), f.Close())
}

// Walk one real, rooted directory at a time. Unlike fs.WalkDir (which
// materializes every entry before calling the visitor), this reads at most
// the package entry budget and rejects unexpectedly broad/deep trees.
func walkTree(ctx context.Context, root *os.Root, visit func(string, os.FileInfo) error) error {
	total := 0
	var descend func(string) error
	descend = func(parent string) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		original, err := root.Lstat(filepath.FromSlash(parent))
		if err != nil {
			return err
		}
		if !original.IsDir() || original.Mode()&os.ModeSymlink != 0 {
			return ErrUnsafePackage
		}
		f, err := root.Open(filepath.FromSlash(parent))
		if err != nil {
			return err
		}
		opened, e := f.Stat()
		if e != nil || !opened.IsDir() || !os.SameFile(original, opened) {
			return errors.Join(ErrUnsafePackage, e, f.Close())
		}
		rows, e := f.ReadDir(maxEntries - total + 1)
		if errors.Is(e, io.EOF) {
			e = nil
		}
		e = errors.Join(e, f.Close())
		if e != nil {
			return e
		}
		if len(rows) > maxEntries-total {
			return ErrPackageLimit
		}
		total += len(rows)
		sort.Slice(rows, func(i, j int) bool { return rows[i].Name() < rows[j].Name() })
		for _, entry := range rows {
			if err := ctx.Err(); err != nil {
				return err
			}
			name := entry.Name()
			if parent != "." {
				name = parent + "/" + name
			}
			if _, err := portablePath(name); err != nil {
				return err
			}
			info, err := root.Lstat(filepath.FromSlash(name))
			if err != nil {
				return err
			}
			if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() && !info.Mode().IsRegular() {
				return ErrUnsafePackage
			}
			if err := visit(name, info); err != nil {
				return err
			}
			if info.IsDir() {
				if err := descend(name); err != nil {
					return err
				}
			}
		}
		return nil
	}
	return descend(".")
}

func copyDirectory(ctx context.Context, src, dst *os.Root) error {
	b := newTreeBudget()
	return walkTree(ctx, src, func(name string, info os.FileInfo) error {
		if info.IsDir() {
			if err := b.add(name, true, 0); err != nil {
				return err
			}
			return dst.Mkdir(filepath.FromSlash(name), 0700)
		}
		if err := b.add(name, false, info.Size()); err != nil {
			return err
		}
		f, err := openRegular(src, name, info)
		if err != nil {
			return err
		}
		copyErr := copyRegular(ctx, dst, name, f, info.Size())
		if copyErr == nil {
			copyErr = checkFileIdentity(src, name, info, f)
		}
		if copyErr == nil {
			after, e := f.Stat()
			if e != nil {
				copyErr = e
			} else if !after.ModTime().Equal(info.ModTime()) {
				copyErr = ErrUnsafePackage
			}
		}
		return errors.Join(copyErr, f.Close())
	})
}

type zipDirectory struct {
	off, size int64
	entries   int
}

// Check the EOCD and every central-directory fixed header BEFORE calling
// archive/zip. This bounds the count/archive metadata allocations even when a
// hostile archive lies about its entry count. Multi-disk/ZIP64/SFX/CRX
// containers are deliberately unsupported.
func inspectZip(f *os.File, size int64) (zipDirectory, error) {
	if size < 22 || size > maxArchiveBytes {
		return zipDirectory{}, ErrPackageLimit
	}
	var first [4]byte
	if _, err := f.ReadAt(first[:], 0); err != nil {
		return zipDirectory{}, err
	}
	if binary.LittleEndian.Uint32(first[:]) != 0x04034b50 {
		return zipDirectory{}, ErrUnsupportedFormat
	}
	n := min(size, int64(22+65535))
	end := make([]byte, n)
	if _, err := f.ReadAt(end, size-n); err != nil {
		return zipDirectory{}, err
	}
	var e []byte
	var eocdOffset int64
	for i := len(end) - 22; i >= 0; i-- {
		if binary.LittleEndian.Uint32(end[i:i+4]) == 0x06054b50 && i+22+int(binary.LittleEndian.Uint16(end[i+20:i+22])) == len(end) {
			e = end[i : i+22]
			eocdOffset = size - n + int64(i)
			break
		}
	}
	if e == nil {
		return zipDirectory{}, ErrUnsafePackage
	}
	u16 := binary.LittleEndian.Uint16
	u32 := binary.LittleEndian.Uint32
	here, total := u16(e[8:10]), u16(e[10:12])
	csize, off := int64(u32(e[12:16])), int64(u32(e[16:20]))
	if u16(e[4:6]) != 0 || u16(e[6:8]) != 0 || here != total || total == 0xffff || csize == 0xffffffff || off == 0xffffffff {
		return zipDirectory{}, ErrUnsupportedFormat
	}
	if total == 0 || int(total) > maxEntries || csize > 8<<20 {
		return zipDirectory{}, ErrPackageLimit
	}
	if off < 4 || csize < 46 || off+csize != eocdOffset {
		return zipDirectory{}, ErrUnsafePackage
	}
	var header [46]byte
	cursor := off
	count := 0
	for cursor < off+csize {
		if off+csize-cursor < 46 {
			return zipDirectory{}, ErrUnsafePackage
		}
		if _, err := f.ReadAt(header[:], cursor); err != nil {
			return zipDirectory{}, err
		}
		if u32(header[:4]) != 0x02014b50 || u16(header[34:36]) != 0 {
			return zipDirectory{}, ErrUnsafePackage
		}
		nameLen := int64(u16(header[28:30]))
		extra := int64(u16(header[30:32]))
		comment := int64(u16(header[32:34]))
		if nameLen == 0 || nameLen > maxPathBytes {
			return zipDirectory{}, ErrUnsafePackage
		}
		cursor += 46 + nameLen + extra + comment
		count++
		if count > maxEntries || count > int(total) || cursor > off+csize {
			return zipDirectory{}, ErrUnsafePackage
		}
	}
	if count != int(total) || cursor != off+csize {
		return zipDirectory{}, ErrUnsafePackage
	}
	return zipDirectory{off, csize, count}, nil
}
func copyArchive(ctx context.Context, f *os.File, size int64, dst *os.Root) error {
	directory, err := inspectZip(f, size)
	if err != nil {
		return err
	}
	zr, err := zip.NewReader(f, size)
	if err != nil {
		return errors.Join(ErrUnsafePackage, err)
	}
	if len(zr.File) != directory.entries {
		return ErrUnsafePackage
	}
	b := newTreeBudget()
	for _, entry := range zr.File {
		if err := ctx.Err(); err != nil {
			return err
		}
		if entry.NonUTF8 || entry.Flags&1 != 0 || (entry.Method != zip.Store && entry.Method != zip.Deflate) {
			return ErrUnsupportedFormat
		}
		if entry.UncompressedSize64 > maxFileBytes || entry.CompressedSize64 > maxArchiveBytes {
			return ErrPackageLimit
		}
		mode := entry.Mode()
		dir := strings.HasSuffix(entry.Name, "/")
		if mode&os.ModeSymlink != 0 || dir != mode.IsDir() || (!dir && !mode.IsRegular()) || (dir && entry.UncompressedSize64 != 0) {
			return ErrUnsafePackage
		}
		name := strings.TrimSuffix(entry.Name, "/")
		if err := b.add(name, dir, int64(entry.UncompressedSize64)); err != nil {
			return err
		}
		dataOff, err := entry.DataOffset()
		if err != nil {
			return errors.Join(ErrUnsafePackage, err)
		}
		if dataOff < 0 || dataOff > directory.off || entry.CompressedSize64 > uint64(directory.off-dataOff) {
			return ErrUnsafePackage
		}
		if dir {
			if err := dst.MkdirAll(filepath.FromSlash(name), 0700); err != nil {
				return err
			}
			continue
		}
		r, err := entry.Open()
		if err != nil {
			return errors.Join(ErrUnsafePackage, err)
		}
		copyErr := copyRegular(ctx, dst, name, r, int64(entry.UncompressedSize64))
		if err := errors.Join(copyErr, r.Close()); err != nil {
			return err
		}
	}
	return nil
}

// Hash the staged tree itself, in lexical path order with unambiguous framing.
// Archive ordering/compression and original absolute path are never identity.
func treeDigest(ctx context.Context, root *os.Root) (string, int, int64, error) {
	h := sha256.New()
	b := newTreeBudget()
	err := walkTree(ctx, root, func(name string, info os.FileInfo) error {
		if err := b.add(name, info.IsDir(), info.Size()); err != nil {
			return err
		}
		var frame [8]byte
		if info.IsDir() {
			_, _ = h.Write([]byte{'D'})
		} else {
			_, _ = h.Write([]byte{'F'})
		}
		binary.BigEndian.PutUint64(frame[:], uint64(len(name)))
		_, _ = h.Write(frame[:])
		_, _ = io.WriteString(h, name)
		if info.IsDir() {
			return nil
		}
		binary.BigEndian.PutUint64(frame[:], uint64(info.Size()))
		_, _ = h.Write(frame[:])
		f, err := openRegular(root, name, info)
		if err != nil {
			return err
		}
		n, copyErr := io.Copy(h, io.LimitReader(ctxReader{ctx, f}, info.Size()+1))
		if copyErr == nil && n != info.Size() {
			copyErr = ErrUnsafePackage
		}
		if copyErr == nil {
			copyErr = checkFileIdentity(root, name, info, f)
		}
		return errors.Join(copyErr, f.Close())
	})
	if err != nil {
		return "", 0, 0, err
	}
	return hex.EncodeToString(h.Sum(nil)), b.files, b.bytes, nil
}
