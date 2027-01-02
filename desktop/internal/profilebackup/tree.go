package profilebackup

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
)

const leaseFile = ".openbrowser-supervisor.lock"
const recoveryFile = ".openbrowser-supervisor.pending"

type treeInfo struct {
	SHA256  string
	Bytes   int64
	Entries int
}
type record struct {
	Path, Kind, SHA256 string
	Size               int64
	Mode               uint32
}
type cancelReader struct {
	ctx context.Context
	r   io.Reader
}

func (r cancelReader) Read(p []byte) (int, error) {
	if e := r.ctx.Err(); e != nil {
		return 0, e
	}
	return r.r.Read(p)
}
func safePath(path string) bool {
	if path == "." || len(path) > 4096 || !fs.ValidPath(path) || !utf8.ValidString(path) {
		return false
	}
	for _, c := range strings.Split(path, "/") {
		if len(c) > 255 || strings.TrimRight(c, " .") != c || strings.ContainsAny(c, "\\\x00:<>|\"?*") || strings.IndexFunc(c, unicode.IsControl) >= 0 {
			return false
		}
		stem := strings.ToUpper(strings.SplitN(c, ".", 2)[0])
		switch stem {
		case "CON", "AUX", "PRN", "NUL", "CONIN$", "CONOUT$":
			return false
		}
		if len(stem) >= 4 && (strings.HasPrefix(stem, "COM") || strings.HasPrefix(stem, "LPT")) && strings.Contains("123456789¹²³", stem[3:]) {
			return false
		}
	}
	return true
}
func modeFor(fi fs.FileInfo) fs.FileMode {
	if fi.IsDir() {
		return 0700
	}
	return 0600 | (fi.Mode().Perm() & 0100)
}
func isChromiumLockSymlink(name string, fi, base fs.FileInfo) bool {
	if runtime.GOOS == "windows" {
		return false
	}
	switch name {
	case "SingletonLock", "SingletonCookie", "SingletonSocket":
		return fi.Mode()&os.ModeSymlink != 0 && sameFilesystem(base, fi)
	default:
		return false
	}
}
func walk(ctx context.Context, src, dst *os.Root, skipLease bool) (treeInfo, error) {
	digest := sha256.New()
	enc := json.NewEncoder(digest)
	result := treeInfo{}
	seen := map[string]string{}
	base, e := src.Stat(".")
	if e != nil {
		return result, e
	}
	var directories []string
	err := boundedWalk(ctx, src, maxEntries+2, func(name string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if e := ctx.Err(); e != nil {
			return e
		}
		if name == "." {
			return nil
		}
		if processes.IsReservedSupervisorWorkdir(name) {
			// Do not read, copy, import or delete an unconfirmed private
			// launch workspace, even if its marker is unexpectedly absent.
			return fmt.Errorf("%w: unconfirmed browser working directory requires recovery", ErrUnsafe)
		}
		path := filepath.FromSlash(name)
		fi, e := src.Lstat(path)
		if e != nil {
			return e
		}
		if name == leaseFile && skipLease {
			// The caller has already obtained the exact live-supervisor lease.
			if !fi.Mode().IsRegular() {
				return ErrUnsafe
			}
			return nil
		}
		if skipLease && isChromiumLockSymlink(name, fi, base) {
			// Chromium leaves ephemeral ProcessSingleton symlinks behind on POSIX
			// when stopped; never follow or archive them into a backup copy.
			return nil
		}
		if !skipLease && runtime.GOOS != "windows" && fi.Mode().Perm()&0077 != 0 {
			return fmt.Errorf("%w: backup entry permissions are no longer private: %s", ErrUnsafe, name)
		}
		if name == leaseFile || name == recoveryFile || !safePath(name) || !sameFilesystem(base, fi) {
			return fmt.Errorf("%w: %s", ErrUnsafe, name)
		}
		result.Entries++
		if result.Entries > maxEntries {
			return ErrCapacity
		}
		fold := strings.ToLower(name)
		if old, ok := seen[fold]; ok && old != name {
			return ErrUnsafe
		}
		seen[fold] = name
		info := record{Path: name, Mode: uint32(modeFor(fi))}
		switch {
		case fi.IsDir() && fi.Mode()&os.ModeSymlink == 0:
			info.Kind = "dir"
			if dst != nil {
				if e = dst.Mkdir(path, 0700); e != nil {
					return e
				}
				directories = append(directories, path)
			}
		case fi.Mode().IsRegular():
			size := fi.Size()
			if size < 0 || size > maxFile || size > maxBytes-result.Bytes {
				return ErrCapacity
			}
			result.Bytes += size
			info.Kind = "file"
			info.Size = size
			f, e := openRegular(src, path)
			if e != nil {
				return e
			}
			afterOpen, e := f.Stat()
			if e != nil || !afterOpen.Mode().IsRegular() || !os.SameFile(fi, afterOpen) || !sameFilesystem(base, afterOpen) || !noExtraLinks(f) {
				_ = f.Close()
				return ErrUnsafe
			}
			h := sha256.New()
			var writer io.Writer = h
			var out *os.File
			if dst != nil {
				out, e = dst.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, modeFor(fi))
				if e != nil {
					_ = f.Close()
					return e
				}
				writer = io.MultiWriter(h, out)
			}
			n, e := io.Copy(writer, cancelReader{ctx, io.LimitReader(f, size+1)})
			if e == nil && out != nil {
				e = out.Sync()
			}
			if out != nil {
				e = errors.Join(e, out.Close())
			}
			finalInfo, statErr := f.Stat()
			endInfo, endErr := src.Lstat(path)
			unique := noExtraLinks(f)
			e = errors.Join(e, f.Close(), statErr, endErr)
			if e != nil {
				return e
			}
			if n != size || !unique || !os.SameFile(fi, finalInfo) || !os.SameFile(fi, endInfo) || fi.Size() != finalInfo.Size() || fi.Mode() != finalInfo.Mode() || !fi.ModTime().Equal(finalInfo.ModTime()) || !fi.ModTime().Equal(endInfo.ModTime()) {
				return ErrChanged
			}
			info.SHA256 = hex.EncodeToString(h.Sum(nil))
		default:
			return fmt.Errorf("%w: %s", ErrUnsafe, name)
		}
		return enc.Encode(info)
	})
	if err != nil {
		return result, err
	}
	if dst != nil {
		for i := len(directories) - 1; i >= 0; i-- {
			if e := syncDir(dst, directories[i]); e != nil {
				return result, e
			}
		}
		if e := syncDir(dst, "."); e != nil {
			return result, e
		}
	}
	result.SHA256 = hex.EncodeToString(digest.Sum(nil))
	return result, nil
}

// Count storage in all published and unpublished copies, including orphaned
// staging artifacts from an interrupted operation. Never follow a symlink,
// reclaim a directory, or infer it is safe to delete.
func usage(ctx context.Context, r *os.Root, limit int64) (int64, error) {
	var sum int64
	entries := 0
	base, e := r.Stat(".")
	if e != nil {
		return 0, e
	}
	e = boundedWalk(ctx, r, maxEntries*10, func(p string, d fs.DirEntry, e error) error {
		if e != nil {
			return e
		}
		if e = ctx.Err(); e != nil {
			return e
		}
		entries++
		if entries > maxEntries*10 {
			return ErrCapacity
		}
		fi, e := r.Lstat(filepath.FromSlash(p))
		if e != nil {
			return e
		}
		if !sameFilesystem(base, fi) || (!fi.IsDir() && !fi.Mode().IsRegular()) {
			return ErrUnsafe
		}
		if sum > limit-allocationOverhead {
			return ErrCapacity
		}
		sum += allocationOverhead
		if fi.Mode().IsRegular() {
			if fi.Size() < 0 || fi.Size() > limit-sum {
				return ErrCapacity
			}
			sum += fi.Size()
		}
		return nil
	})
	return sum, e
}
