// Package legacymigration creates local, coherent SQLite backups from an
// explicitly frozen and isolated legacy artifact cohort. It does not discover
// user profiles, decrypt records, read OS keys, execute browser configuration,
// or access live legacy application roots.
package legacymigration

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

const (
	LegacyDatabase       = "openbrowser-data.db"
	BackupFilename       = "legacy-sqlite-snapshot.sqlite"
	walName              = LegacyDatabase + "-wal"
	shmName              = LegacyDatabase + "-shm"
	journalName          = LegacyDatabase + "-journal"
	maxCohortBytes int64 = 8 << 30
)

var (
	ErrOfflineRequired   = errors.New("explicitly frozen offline SQLite artifact cohort required")
	ErrSourceLayout      = errors.New("unsupported offline SQLite artifact layout; source preserved")
	ErrSourceChanged     = errors.New("offline SQLite artifact cohort changed; source preserved")
	ErrDestination       = errors.New("private separate snapshot destination required")
	ErrDestinationExists = errors.New("snapshot destination exists; not replaced")
	ErrBackup            = errors.New("SQLite backup failed; source preserved")
	ErrIntegrity         = errors.New("SQLite snapshot integrity check failed; source preserved")
	ErrSchema            = errors.New("unsupported legacy SQLite schema; source preserved")
	ErrDurability        = errors.New("snapshot published; disk durability could not be confirmed")
)

// Existing directories only; no accidental path creation inside source.
// Windows remote volumes are not supported for an offline local snapshot.
func canonicalDir(dir string, private bool) (string, error) {
	if !filepath.IsAbs(dir) {
		return "", ErrDestination
	}
	if runtime.GOOS == "windows" && strings.HasPrefix(filepath.VolumeName(dir), `\\`) {
		return "", ErrDestination
	}
	st, e := os.Lstat(dir)
	if e != nil || !st.IsDir() || st.Mode()&os.ModeSymlink != 0 {
		return "", ErrDestination
	}
	if private && runtime.GOOS != "windows" && st.Mode().Perm()&0077 != 0 {
		return "", ErrDestination
	}
	c, e := filepath.EvalSymlinks(dir)
	if e != nil {
		return "", ErrDestination
	}
	return c, nil
}

func within(root, path string) bool {
	rel, e := filepath.Rel(root, path)
	return e == nil && (rel == "." || (!filepath.IsAbs(rel) && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))))
}

type cohort map[string]os.FileInfo

func scan(r *os.Root) (cohort, error) {
	f, e := r.Open(".")
	if e != nil {
		return nil, ErrSourceLayout
	}
	entries, e := f.ReadDir(4)
	f.Close()
	if e != nil && !errors.Is(e, io.EOF) {
		return nil, ErrSourceLayout
	}
	if len(entries) > 3 {
		return nil, ErrSourceLayout
	}
	out := make(cohort)
	var total int64
	for _, entry := range entries {
		name := entry.Name()
		switch name {
		case LegacyDatabase, walName, shmName:
		default:
			// A rollback journal requires original-host recovery (possibly
			// a multi-database super-journal). Do not follow it. Reject all
			// other files to avoid using a live application root.
			return nil, ErrSourceLayout
		}
		info, e := r.Lstat(name)
		if e != nil || !info.Mode().IsRegular() || info.Size() < 0 || info.Size() > maxCohortBytes-total {
			return nil, ErrSourceLayout
		}
		out[name] = info
		total += info.Size()
	}
	if db, ok := out[LegacyDatabase]; !ok || db.Size() < 100 {
		return nil, ErrSourceLayout
	}
	if _, ok := out[shmName]; ok {
		if _, wal := out[walName]; !wal {
			return nil, ErrSourceLayout
		}
	}
	return out, nil
}
func unchanged(a, b os.FileInfo) bool {
	return os.SameFile(a, b) && a.Size() == b.Size() && a.ModTime().Equal(b.ModTime()) && b.Mode().IsRegular()
}
func sameCohort(a, b cohort) bool {
	if len(a) != len(b) {
		return false
	}
	for n, old := range a {
		now, ok := b[n]
		if !ok || !unchanged(old, now) {
			return false
		}
	}
	return true
}

type contextReader struct {
	ctx context.Context
	r   io.Reader
}

func (c contextReader) Read(p []byte) (int, error) {
	if e := c.ctx.Err(); e != nil {
		return 0, e
	}
	return c.r.Read(p)
}

func hashFile(ctx context.Context, r *os.Root, name string, expected os.FileInfo, dst io.Writer) ([32]byte, error) {
	var result [32]byte
	if e := ctx.Err(); e != nil {
		return result, e
	}
	f, e := openRegular(r, name)
	if e != nil {
		return result, ErrSourceChanged
	}
	defer f.Close()
	before, e := f.Stat()
	if e != nil || !unchanged(expected, before) {
		return result, ErrSourceChanged
	}
	h := sha256.New()
	w := io.Writer(h)
	if dst != nil {
		w = io.MultiWriter(h, dst)
	}
	n, e := io.Copy(w, contextReader{ctx, io.LimitReader(f, expected.Size()+1)})
	if e != nil {
		if ctx.Err() != nil {
			return result, ctx.Err()
		}
		if dst != nil {
			return result, ErrBackup
		}
		return result, ErrSourceChanged
	}
	after, e := f.Stat()
	if e != nil || !unchanged(expected, after) || n != expected.Size() {
		return result, ErrSourceChanged
	}
	byPath, e := r.Lstat(name)
	if e != nil || !unchanged(expected, byPath) {
		return result, ErrSourceChanged
	}
	copy(result[:], h.Sum(nil))
	return result, nil
}

// Capture the durable DB + optional WAL together. SQLite will rebuild its
// transient shared-memory index in staging. Verify bytes again before any
// recovery begins; this detects accidental changes but is not a substitute
// for the caller's independent guarantee of quiescence.
func capture(ctx context.Context, src *os.Root, initial cohort, stage string) (map[string][32]byte, error) {
	hashes := map[string][32]byte{}
	for _, name := range []string{LegacyDatabase, walName, shmName} {
		info, ok := initial[name]
		if !ok {
			continue
		}
		if name == shmName {
			sum, e := hashFile(ctx, src, name, info, nil)
			if e != nil {
				return nil, e
			}
			hashes[name] = sum
			continue
		}
		f, e := os.OpenFile(filepath.Join(stage, name), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if e != nil {
			return nil, ErrBackup
		}
		sum, readErr := hashFile(ctx, src, name, info, f)
		closeErr := f.Close()
		if readErr != nil {
			return nil, readErr
		}
		if closeErr != nil {
			return nil, ErrBackup
		}
		hashes[name] = sum
	}
	if e := verifyCohort(ctx, src, initial, hashes); e != nil {
		return nil, e
	}
	// SQLite owns page/WAL validation. Additional minimal header check avoids
	// silently ignoring an unexpected nonempty WAL beside a rollback-mode DB.
	db, e := os.Open(filepath.Join(stage, LegacyDatabase))
	if e != nil {
		return nil, ErrBackup
	}
	var header [100]byte
	_, e = io.ReadFull(db, header[:])
	db.Close()
	if e != nil || string(header[:16]) != "SQLite format 3\x00" {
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
		wf, e := os.Open(filepath.Join(stage, walName))
		if e != nil {
			return nil, ErrBackup
		}
		var wh [32]byte
		_, e = io.ReadFull(wf, wh[:])
		wf.Close()
		if e != nil {
			return nil, ErrIntegrity
		}
		magic := binary.BigEndian.Uint32(wh[:4])
		// The actual checkpoint/backup is done by SQLite; only fail
		// closed on plainly malformed/truncated artifact headers here.
		if (magic != 0x377f0682 && magic != 0x377f0683) || binary.BigEndian.Uint32(wh[4:8]) != 3007000 ||
			binary.BigEndian.Uint32(wh[8:12]) != pageSize || (w.Size()-32)%int64(pageSize+24) != 0 {
			return nil, ErrIntegrity
		}
	}
	return hashes, nil
}

func verifyCohort(ctx context.Context, src *os.Root, initial cohort, hashes map[string][32]byte) error {
	for _, name := range []string{LegacyDatabase, walName, shmName} {
		info, ok := initial[name]
		if !ok {
			continue
		}
		sum, e := hashFile(ctx, src, name, info, nil)
		if e != nil {
			return e
		}
		if sum != hashes[name] {
			return ErrSourceChanged
		}
	}
	after, e := scan(src)
	if e != nil || !sameCohort(initial, after) {
		return ErrSourceChanged
	}
	return nil
}
