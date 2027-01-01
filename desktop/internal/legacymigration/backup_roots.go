package legacymigration

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
)

// Both the originally selected visible directory entry and the opened root
// are checked, rather than trusting EvalSymlinks or an absolute path later.
// The original source is only ever opened read-only.
type backupRoot struct {
	original, canonical string
	root                *os.Root
	identity            os.FileInfo
	private             bool
}

func visibleBackupDir(path string) (os.FileInfo, error) {
	if filepath.Dir(path) == path {
		return nil, ErrDestination
	}
	parent, e := os.OpenRoot(filepath.Dir(path))
	if e != nil {
		return nil, e
	}
	defer parent.Close()
	return parent.Lstat(filepath.Base(path))
}

func openBackupRoot(path string, private bool) (*backupRoot, error) {
	path = filepath.Clean(path)
	if !filepath.IsAbs(path) || !backupLocalPath(path) {
		return nil, ErrDestination
	}
	first, e := visibleBackupDir(path)
	if e != nil || !first.IsDir() || first.Mode()&os.ModeSymlink != 0 {
		return nil, ErrDestination
	}
	canonical, e := canonicalDir(path, private)
	if e != nil || !backupLocalPath(canonical) {
		return nil, ErrDestination
	}
	r, e := os.OpenRoot(canonical)
	if e != nil {
		return nil, ErrDestination
	}
	b := &backupRoot{original: path, canonical: canonical, root: r, identity: first, private: private}
	if e = b.verify(); e != nil {
		_ = r.Close()
		return nil, e
	}
	return b, nil
}

func (b *backupRoot) verify() error {
	actual, e := b.root.Stat(".")
	if e != nil || !actual.IsDir() || !os.SameFile(b.identity, actual) || !backupDirectorySafe(b.root, actual, b.private) {
		return ErrDestination
	}
	for _, path := range []string{b.original, b.canonical} {
		visible, e := visibleBackupDir(path)
		if e != nil || !visible.IsDir() || visible.Mode()&os.ModeSymlink != 0 || !os.SameFile(actual, visible) {
			return ErrDestination
		}
	}
	return nil
}

func (b *backupRoot) sourceVerify() error {
	if e := b.verify(); e != nil {
		return ErrSourceChanged
	}
	return nil
}

// Source handles must match the scanned direct regular-file entries, not
// hardlinks, mounted files or reparse points. Reuse exact identity/digest
// comparisons through the whole frozen cohort's repeated read.
func hashBackupSource(ctx context.Context, src *backupRoot, name string, expected os.FileInfo, dst io.Writer) ([32]byte, error) {
	var sum [32]byte
	if e := ctx.Err(); e != nil {
		return sum, e
	}
	if e := src.sourceVerify(); e != nil {
		return sum, e
	}
	f, e := openRegular(src.root, name)
	if e != nil {
		return sum, ErrSourceChanged
	}
	defer f.Close()
	before, e := f.Stat()
	if e != nil || !unchanged(expected, before) || !backupSourceFileSafe(f, before, src.root, src.identity) {
		return sum, ErrSourceLayout
	}
	h := sha256.New()
	w := io.Writer(h)
	if dst != nil {
		w = io.MultiWriter(h, dst)
	}
	n, e := io.Copy(w, contextReader{ctx, io.LimitReader(f, expected.Size()+1)})
	if e != nil {
		if ctx.Err() != nil {
			return sum, ctx.Err()
		}
		return sum, ErrBackup
	}
	after, e := f.Stat()
	named, ne := src.root.Lstat(name)
	if e != nil || ne != nil || n != expected.Size() || !unchanged(expected, after) || !unchanged(expected, named) ||
		!backupSourceFileSafe(f, after, src.root, src.identity) || src.sourceVerify() != nil {
		return sum, ErrSourceChanged
	}
	copy(sum[:], h.Sum(nil))
	return sum, nil
}

func verifyBackupSource(ctx context.Context, src *backupRoot, initial cohort, hashes map[string][32]byte) error {
	for _, name := range []string{LegacyDatabase, walName, shmName} {
		info, ok := initial[name]
		if !ok {
			continue
		}
		sum, e := hashBackupSource(ctx, src, name, info, nil)
		if e != nil {
			return e
		}
		if sum != hashes[name] {
			return ErrSourceChanged
		}
	}
	after, e := scan(src.root)
	if e != nil || !sameCohort(initial, after) || src.sourceVerify() != nil {
		return ErrSourceChanged
	}
	return nil
}

func captureBackupCohort(ctx context.Context, src *backupRoot, initial cohort, v *backupVFS) (map[string][32]byte, error) {
	hashes := map[string][32]byte{}
	var total int64
	for _, info := range initial {
		if info.Size() < 0 || info.Size() > maxBackupInputBytes-total {
			return nil, ErrBackupCapacity
		}
		total += info.Size()
	}
	for _, pair := range [][2]string{{LegacyDatabase, backupVFSMain}, {walName, backupVFSMain + "-wal"}, {shmName, ""}} {
		name, logical := pair[0], pair[1]
		info, ok := initial[name]
		if !ok {
			continue
		}
		var sum [32]byte
		var e error
		if logical == "" {
			sum, e = hashBackupSource(ctx, src, name, info, nil)
		} else {
			sum, e = v.addSeed(logical, info.Size(), func(w io.Writer) ([32]byte, error) {
				return hashBackupSource(ctx, src, name, info, w)
			})
		}
		if e != nil {
			return nil, e
		}
		hashes[name] = sum
	}
	if e := verifyBackupSource(ctx, src, initial, hashes); e != nil {
		return nil, e
	}
	// The same header checks as the original backup implementation, now on
	// the exact captured scratch descriptors, never reopened by pathname.
	var header [100]byte
	if _, e := io.ReadFull(io.NewSectionReader(v.files[backupVFSMain].file, 0, int64(len(header))), header[:]); e != nil || string(header[:16]) != "SQLite format 3\x00" {
		return nil, ErrIntegrity
	}
	if w, ok := initial[walName]; ok && w.Size() > 0 {
		if header[18] != 2 || header[19] != 2 {
			return nil, ErrSourceLayout
		}
		pageSize := uint32(binary.BigEndian.Uint16(header[16:18]))
		if pageSize == 1 {
			pageSize = 65536
		}
		if pageSize < 512 || pageSize > 65536 || pageSize&(pageSize-1) != 0 {
			return nil, ErrIntegrity
		}
		var wh [32]byte
		if _, e := io.ReadFull(io.NewSectionReader(v.files[backupVFSMain+"-wal"].file, 0, int64(len(wh))), wh[:]); e != nil {
			return nil, ErrIntegrity
		}
		magic := binary.BigEndian.Uint32(wh[:4])
		if (magic != 0x377f0682 && magic != 0x377f0683) || binary.BigEndian.Uint32(wh[4:8]) != 3007000 ||
			binary.BigEndian.Uint32(wh[8:12]) != pageSize || (w.Size()-32)%int64(pageSize+24) != 0 {
			return nil, ErrIntegrity
		}
	}
	return hashes, nil
}

// Bind the fixed cohort names, sizes and per-file hashes without exposing
// paths or opaque record contents. This is a local checksum, not provenance.
func cohortDigest(initial cohort, hashes map[string][32]byte) string {
	h := sha256.New()
	for _, name := range []string{LegacyDatabase, walName, shmName} {
		fi, ok := initial[name]
		if !ok {
			continue
		}
		_, _ = h.Write([]byte(name + "\x00"))
		var size [8]byte
		binary.BigEndian.PutUint64(size[:], uint64(fi.Size()))
		_, _ = h.Write(size[:])
		sum := hashes[name]
		_, _ = h.Write(sum[:])
	}
	return hex.EncodeToString(h.Sum(nil))
}

func noBackupSidecars(root *os.Root) bool {
	for _, suffix := range []string{"-wal", "-shm", "-journal"} {
		if _, e := root.Lstat(BackupFilename + suffix); !errors.Is(e, os.ErrNotExist) {
			return false
		}
	}
	return true
}
