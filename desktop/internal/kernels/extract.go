package kernels

import (
	"archive/tar"
	"archive/zip"
	"context"
	"encoding/binary"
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
	// Account for implicit parent directories before touching the filesystem.
	maxTreePaths      = 2 * maxFiles
	maxPathDepth      = 128
	maxPathIndexBytes = 64 << 20
	// ZIP directory preflight happens before archive/zip can allocate its
	// central-directory entries. TAR counts raw decompressed bytes, not
	// merely regular payloads returned by tar.Reader.Next.
	maxZipDirectoryBytes int64 = 64 << 20
	maxTarStreamBytes    int64 = maxExpanded + (256 << 20)
	maxTarHeaderBytes    int64 = 8 << 20
)

type extractTree struct {
	root           *os.Root
	ctx            context.Context
	entries        int
	total          int64
	pathIndexBytes int
	seen           map[string]string
	links          []entryLink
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
	if !portablePath(n) || strings.Count(n, "/")+1 > maxPathDepth {
		return "", fmt.Errorf("unsafe archive path %q", raw)
	}
	// Reject collisions in parent directory spelling even on case-sensitive hosts.
	// Construct each spelling once, then slice at component boundaries;
	// repeatedly concatenating prefixes would create quadratic temporary data.
	folded := strings.ToLower(n)
	parts, foldParts := strings.Split(n, "/"), strings.Split(folded, "/")
	pos, foldPos := 0, 0
	for i, c := range parts {
		if i > 0 {
			pos++
			foldPos++
		}
		pos += len(c)
		foldPos += len(foldParts[i])
		cur, k := n[:pos], folded[:foldPos]
		if old, ok := t.seen[k]; ok {
			if old != cur {
				return "", errors.New("archive has ambiguous case-colliding names")
			}
		} else {
			size := len(k) + len(cur)
			if len(t.seen) >= maxTreePaths || size > maxPathIndexBytes-t.pathIndexBytes {
				return "", errors.New("archive path index exceeds extraction limits")
			}
			t.seen[k] = cur
			t.pathIndexBytes += size
		}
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
	if target == "" || len(target) > 4096 || strings.Count(target, "/")+1 > maxPathDepth || strings.HasPrefix(target, "/") || strings.ContainsAny(target, "\\:\x00") {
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
	if !portablePath(dest) || strings.Count(dest, "/")+1 > maxPathDepth {
		return errors.New("archive link leaves extraction directory")
	}
	if len(target) > maxPathIndexBytes-t.pathIndexBytes {
		return errors.New("archive link index exceeds extraction limits")
	}
	t.pathIndexBytes += len(target)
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

// contextReaderAt applies cancellation during ZIP end/directory scanning and
// archive/zip central-header parsing, which happens before file extraction.
type contextReaderAt struct {
	ctx context.Context
	r   io.ReaderAt
}

func (a contextReaderAt) ReadAt(p []byte, off int64) (int, error) {
	if e := a.ctx.Err(); e != nil {
		return 0, e
	}
	return a.r.ReadAt(p, off)
}

// preflightZIP validates a bounded, single-volume central directory before
// handing any bytes to archive/zip. The stdlib allocates one File per parsed
// header and accepts truncated 16-bit counts; checking only its returned
// length is too late. Require the actual fixed-header count/byte span to
// match the terminal EOCD (including ordinary ZIP64).
func preflightZIP(ctx context.Context, source io.ReaderAt, size int64) error {
	const (
		eocdSize          = 22
		eocdSig           = 0x06054b50
		zip64LocatorSize  = 20
		zip64LocatorSig   = 0x07064b50
		zip64EndSize      = 56
		zip64EndSig       = 0x06064b50
		centralHeaderSize = 46
		centralSig        = 0x02014b50
	)
	if size < eocdSize || size > maxAssetBytes {
		return errors.New("invalid ZIP size")
	}
	r := contextReaderAt{ctx, source}
	read := func(p []byte, off int64) error {
		if off < 0 || int64(len(p)) > size-off {
			return errors.New("invalid ZIP directory span")
		}
		n, e := r.ReadAt(p, off)
		if e != nil {
			return e
		}
		if n != len(p) {
			return io.ErrUnexpectedEOF
		}
		return nil
	}
	u16 := binary.LittleEndian.Uint16
	u32 := binary.LittleEndian.Uint32
	u64 := binary.LittleEndian.Uint64
	tail := make([]byte, min(size, int64(eocdSize+65535)))
	if e := read(tail, size-int64(len(tail))); e != nil {
		return e
	}
	p := -1
	for i := len(tail) - eocdSize; i >= 0; i-- {
		if u32(tail[i:]) == eocdSig {
			// Match the stdlib's last-signature selection. Do not skip a fake
			// EOCD inside a comment and then pass an archive whose parser
			// would instead trust that unchecked record.
			if i+eocdSize+int(u16(tail[i+20:])) != len(tail) {
				return errors.New("ambiguous ZIP directory end")
			}
			p = i
			break
		}
	}
	if p < 0 {
		return errors.New("missing bounded ZIP directory end")
	}
	end := tail[p:]
	endPos := size - int64(len(tail)-p)
	if u16(end[4:]) != 0 || u16(end[6:]) != 0 {
		return errors.New("multi-volume ZIP unsupported")
	}
	diskRecords := uint64(u16(end[8:]))
	count := uint64(u16(end[10:]))
	directorySize := uint64(u32(end[12:]))
	directoryOffset := uint64(u32(end[16:]))
	centralEnd := endPos
	var locator [zip64LocatorSize]byte
	hasLocator := false
	if endPos >= zip64LocatorSize {
		if e := read(locator[:], endPos-zip64LocatorSize); e != nil {
			return e
		}
		hasLocator = u32(locator[:]) == zip64LocatorSig
	}
	needs64 := count == 0xffff || directorySize == 0xffffffff || directoryOffset == 0xffffffff
	if needs64 {
		if !hasLocator || u32(locator[4:]) != 0 || u32(locator[16:]) != 1 {
			return errors.New("invalid single-volume ZIP64 locator")
		}
		pos64 := u64(locator[8:])
		locatorPos := uint64(endPos - zip64LocatorSize)
		if pos64 > locatorPos || locatorPos-pos64 < zip64EndSize {
			return errors.New("invalid ZIP64 directory end")
		}
		var z64 [zip64EndSize]byte
		if e := read(z64[:], int64(pos64)); e != nil {
			return e
		}
		bytes64 := u64(z64[4:])
		if u32(z64[:]) != zip64EndSig || bytes64 < 44 || bytes64 > 1<<20 || bytes64+12 != locatorPos-pos64 || u32(z64[16:]) != 0 || u32(z64[20:]) != 0 {
			return errors.New("unsupported ZIP64 directory end")
		}
		disk64, count64 := u64(z64[24:]), u64(z64[32:])
		size64, offset64 := u64(z64[40:]), u64(z64[48:])
		agree := func(old, new, sentinel uint64) bool { return old == sentinel || old == new }
		if disk64 != count64 || !agree(diskRecords, disk64, 0xffff) || !agree(count, count64, 0xffff) || !agree(directorySize, size64, 0xffffffff) || !agree(directoryOffset, offset64, 0xffffffff) {
			return errors.New("inconsistent ZIP64 directory counts")
		}
		diskRecords, count, directorySize, directoryOffset = disk64, count64, size64, offset64
		centralEnd = int64(pos64)
	}
	if diskRecords != count || count > maxFiles || directorySize > uint64(maxZipDirectoryBytes) || directoryOffset > uint64(centralEnd) || directorySize != uint64(centralEnd)-directoryOffset || count > directorySize/centralHeaderSize {
		return errors.New("ZIP central directory exceeds limits or is inconsistent")
	}
	pos := int64(directoryOffset)
	var header [centralHeaderSize]byte
	for range count {
		if centralEnd-pos < centralHeaderSize {
			return errors.New("truncated ZIP central directory")
		}
		if e := read(header[:], pos); e != nil {
			return e
		}
		if u32(header[:]) != centralSig {
			return errors.New("invalid ZIP central header")
		}
		nameLen := int64(u16(header[28:]))
		extraLen := int64(u16(header[30:]))
		commentLen := int64(u16(header[32:]))
		recordSize := centralHeaderSize + nameLen + extraLen + commentLen
		if nameLen < 1 || nameLen > 4096 || recordSize > centralEnd-pos || u16(header[34:]) != 0 {
			return errors.New("ZIP central record exceeds bounds")
		}
		pos += recordSize
	}
	if pos != centralEnd {
		return errors.New("ZIP central directory entry count mismatch")
	}
	return ctx.Err()
}

func extractZIP(ctx context.Context, archive string, target *os.Root) error {
	f, e := os.Open(archive)
	if e != nil {
		return e
	}
	defer f.Close()
	fi, e := f.Stat()
	if e != nil {
		return e
	}
	return extractZIPFile(ctx, f, fi.Size(), target)
}

// The caller owns the already-open archive descriptor. Use the same verified
// bytes for parsing/extraction, never reopen its pathname.
func extractZIPFile(ctx context.Context, archive *os.File, size int64, target *os.Root) error {
	if e := checkArchiveDescriptor(archive, size); e != nil {
		return e
	}
	if e := preflightZIP(ctx, archive, size); e != nil {
		return e
	}
	z, e := zip.NewReader(contextReaderAt{ctx, archive}, size)
	if e != nil {
		return e
	}
	if len(z.File) > maxFiles {
		return errors.New("archive contains too many entries")
	}
	tree := newTree(ctx, target)
	type planned struct {
		file *zip.File
		name string
		mode fs.FileMode
	}
	plans := make([]planned, 0, len(z.File))
	var compressed, expanded uint64
	// Validate every declared range, path and size before any filesystem
	// materialization. Even overlapping references to the same compressed
	// bytes cannot cause more than archive-size aggregate compressed input.
	for _, v := range z.File {
		if e := ctx.Err(); e != nil {
			return e
		}
		if v.CompressedSize64 > uint64(size)-compressed {
			return errors.New("ZIP compressed data exceeds archive size")
		}
		compressed += v.CompressedSize64
		offset, e := v.DataOffset()
		if e != nil {
			return e
		}
		if offset < 0 || offset > size || v.CompressedSize64 > uint64(size-offset) {
			return errors.New("ZIP entry data range leaves archive")
		}
		mode := v.Mode()
		switch {
		case mode.IsDir():
			if v.UncompressedSize64 != 0 {
				return errors.New("ZIP directory has unexpected file data")
			}
		case mode.IsRegular():
			if v.UncompressedSize64 > uint64(maxEntry) || v.UncompressedSize64 > uint64(maxExpanded)-expanded {
				return errors.New("archive exceeds extraction limits")
			}
			expanded += v.UncompressedSize64
		case mode&fs.ModeSymlink != 0:
			if v.UncompressedSize64 == 0 || v.UncompressedSize64 > 4096 {
				return errors.New("invalid ZIP link size")
			}
		default:
			return errors.New("unsupported archive entry type")
		}
		name, e := tree.record(v.Name, mode.IsDir())
		if e != nil {
			return e
		}
		plans = append(plans, planned{v, name, mode})
	}
	for _, entry := range plans {
		v, mode, name := entry.file, entry.mode, entry.name
		if mode.IsDir() {
			if e := tree.dir(name); e != nil {
				return e
			}
			continue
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

// tarBudget limits all decoded stream bytes, including internal PAX/GNU
// extensions and padding which archive/tar may consume inside a single Next.
type tarBudget struct {
	ctx                        context.Context
	r                          io.Reader
	remaining, headerRemaining int64
	inHeader                   bool
}

func (t *tarBudget) Read(p []byte) (int, error) {
	if e := t.ctx.Err(); e != nil {
		return 0, e
	}
	limit := t.remaining
	if t.inHeader {
		limit = min(limit, t.headerRemaining)
	}
	if len(p) == 0 {
		return 0, nil
	}
	if limit <= 0 {
		return 0, errors.New("TAR decoded stream or header exceeds extraction limit")
	}
	if int64(len(p)) > limit {
		p = p[:limit]
	}
	n, e := t.r.Read(p)
	t.remaining -= int64(n)
	if t.inHeader {
		t.headerRemaining -= int64(n)
	}
	return n, e
}
func extractTAR(ctx context.Context, input io.Reader, target *os.Root) error {
	return extractTARWithLimits(ctx, input, target, maxTarStreamBytes, maxTarHeaderBytes)
}
func extractTARWithLimits(ctx context.Context, input io.Reader, target *os.Root, streamLimit, headerLimit int64) error {
	tree := newTree(ctx, target)
	budget := &tarBudget{ctx: ctx, r: input, remaining: streamLimit}
	tr := tar.NewReader(budget)
	for {
		if e := ctx.Err(); e != nil {
			return e
		}
		budget.inHeader = true
		budget.headerRemaining = headerLimit
		h, e := tr.Next()
		budget.inHeader = false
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
			e = errors.New("unsupported tar entry type")
		}
		if e != nil {
			return e
		}
	}
	return tree.finish()
}
func checkArchiveDescriptor(f *os.File, size int64) error {
	if f == nil || size <= 0 || size > maxAssetBytes {
		return errors.New("invalid archive descriptor size")
	}
	fi, e := f.Stat()
	if e != nil {
		return e
	}
	if !fi.Mode().IsRegular() || fi.Size() != size {
		return errors.New("archive descriptor is not exact regular file")
	}
	return nil
}
func extractXZ(ctx context.Context, archive string, target *os.Root) error {
	f, e := os.Open(archive)
	if e != nil {
		return e
	}
	defer f.Close()
	fi, e := f.Stat()
	if e != nil {
		return e
	}
	return extractXZFile(ctx, f, fi.Size(), target)
}

// Like ZIP extraction, the verified descriptor is owned by the caller.
func extractXZFile(ctx context.Context, archive *os.File, size int64, target *os.Root) error {
	if e := checkArchiveDescriptor(archive, size); e != nil {
		return e
	}
	if e := ctx.Err(); e != nil {
		return e
	}
	// Never run tar or a command from the archive; xz only decodes bounded bytes.
	cmd := exec.CommandContext(ctx, "/usr/bin/xz", "--decompress", "--stdout", "--memlimit-decompress=256MiB", "--threads=1")
	cmd.Env = []string{"LC_ALL=C"}
	cmd.Stdin = io.NewSectionReader(archive, 0, size)
	p, e := cmd.StdoutPipe()
	if e != nil {
		return e
	}
	if e = cmd.Start(); e != nil {
		return fmt.Errorf("system XZ decompressor: %w", e)
	}
	e = extractTAR(ctx, p, target)
	if e == nil {
		b, err := io.ReadAll(io.LimitReader(contextReader{ctx, p}, (1<<20)+1))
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
