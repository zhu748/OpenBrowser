// Immutable, content-addressed cache for verified upstream archives.
// Fetch is a backend API, not a Wails method: pass an exact catalog Version,
// never deserialized frontend metadata. Its returned location is not a capability
// to reopen verified bytes; installers use the pinned descriptor instead.
package kernels

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	maxAssetBytes       int64 = 4 << 30
	defaultDownloadIdle       = 45 * time.Second
)

var ErrIntegrity = errors.New("kernel archive integrity check failed")
var errDownloadIdle = errors.New("kernel archive download stalled")

type Cache struct {
	dir          string
	rootInfo     os.FileInfo // identity established at normal cache initialization
	client       *http.Client
	downloadIdle time.Duration
	syncArchive  func(*os.File) error // pre-publication file flush; injectable for fault tests
}
type Progress func(downloaded, total int64)

func NewCache(dir string) (*Cache, error) {
	if !filepath.IsAbs(dir) {
		return nil, errors.New("kernel cache requires an absolute application-owned directory")
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	fi, err := os.Lstat(dir)
	if err != nil {
		return nil, err
	}
	if !fi.IsDir() || fi.Mode()&os.ModeSymlink != 0 || !privateRoot(fi) {
		return nil, errors.New("invalid cache directory")
	}
	opened, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	defer opened.Close()
	rootInfo, err := opened.Stat(".")
	if err != nil {
		return nil, err
	}
	if err := exactStoreRoot(dir, opened, rootInfo); err != nil {
		return nil, err
	}
	return &Cache{dir: dir, rootInfo: rootInfo, syncArchive: (*os.File).Sync, downloadIdle: defaultDownloadIdle, client: &http.Client{Timeout: 2 * time.Hour, CheckRedirect: downloadRedirect}}, nil
}
func downloadRedirect(r *http.Request, via []*http.Request) error {
	if len(via) > 5 || r.URL.Scheme != "https" || r.URL.User != nil || (r.URL.Host != "release-assets.githubusercontent.com" && r.URL.Host != "objects.githubusercontent.com") {
		return errors.New("refused non-GitHub release redirect")
	}
	r.Header.Del("Authorization")
	r.Header.Del("Cookie")
	return nil
}

type contextReader struct {
	ctx context.Context
	r   io.Reader
}

func (cr contextReader) Read(p []byte) (int, error) {
	if err := cr.ctx.Err(); err != nil {
		return 0, err
	}
	return cr.r.Read(p)
}

// archiveInfoMatches checks a stable opened regular-file identity. The digest
// below remains authoritative; timestamps and size are extra change detection.
func archiveInfoMatches(a, b os.FileInfo, size int64) bool {
	return a.Mode().IsRegular() && b.Mode().IsRegular() &&
		a.Size() == size && b.Size() == size && os.SameFile(a, b) &&
		a.ModTime().Equal(b.ModTime())
}

// verifyArchiveFile reads exactly the declared object through its descriptor,
// independent of the caller's file offset. It never re-opens a pathname.
func verifyArchiveFile(ctx context.Context, f *os.File, a Asset) error {
	if a.Size <= 0 || a.Size > maxAssetBytes {
		return ErrIntegrity
	}
	before, err := f.Stat()
	if err != nil {
		return err
	}
	if !before.Mode().IsRegular() || before.Size() != a.Size {
		return ErrIntegrity
	}
	h := sha256.New()
	n, err := io.Copy(h, contextReader{ctx, io.NewSectionReader(f, 0, a.Size+1)})
	if err != nil {
		return err
	}
	after, err := f.Stat()
	if err != nil {
		return err
	}
	if n != a.Size || hex.EncodeToString(h.Sum(nil)) != a.SHA256 || !archiveInfoMatches(before, after, a.Size) {
		return ErrIntegrity
	}
	return ctx.Err()
}

// archiveNamedAs verifies that a directory entry is still the same regular
// object as the descriptor. This is never used to choose bytes to extract.
func archiveNamedAs(root *os.Root, name string, f *os.File, size int64) error {
	named, err := root.Lstat(name)
	if err != nil {
		return err
	}
	pinned, err := f.Stat()
	if err != nil {
		return err
	}
	if !archiveInfoMatches(named, pinned, size) {
		return ErrIntegrity
	}
	return nil
}

func openVerifiedArchive(ctx context.Context, root *os.Root, name string, a Asset, flags int) (*os.File, error) {
	before, err := root.Lstat(name)
	if err != nil {
		return nil, err
	}
	if !before.Mode().IsRegular() || before.Size() != a.Size {
		return nil, ErrIntegrity
	}
	f, err := root.OpenFile(name, flags, 0)
	if err != nil {
		return nil, err
	}
	fail := func(err error) (*os.File, error) { return nil, errors.Join(err, f.Close()) }
	pinned, err := f.Stat()
	if err != nil {
		return fail(err)
	}
	if !archiveInfoMatches(before, pinned, a.Size) {
		return fail(ErrIntegrity)
	}
	if err := verifyArchiveFile(ctx, f, a); err != nil {
		return fail(err)
	}
	if err := archiveNamedAs(root, name, f, a.Size); err != nil {
		return fail(err)
	}
	return f, nil
}
func waitContext(ctx context.Context, d time.Duration) error {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}
func retryHTTP(status int) bool {
	return status == 408 || status == 500 || status == 502 || status == 503 || status == 504
}

// Fetch populates the cache and returns its location for downloader callers.
// The pathname was verified at observation time, not after this method returns.
// Install must use fetchVerified and consume its pinned, reverified bytes.
// Cancellation preserves a partial transfer; errors never publish partial data.
func (c *Cache) Fetch(ctx context.Context, v Version, notify Progress) (string, error) {
	f, err := c.fetchVerified(ctx, v, notify)
	if err != nil {
		return "", err
	}
	if err := f.Close(); err != nil {
		return "", err
	}
	return filepath.Join(c.dir, v.Asset.SHA256+".archive"), nil
}

// fetchVerified opens the actual verified object under the cache's per-digest
// OS lock. The caller owns the descriptor, even if a later pathname is changed.
// This pins identity, not immutable bytes: Install copies and rehashes into a
// private scratch descriptor before any archive parser sees the content.
func (c *Cache) fetchVerified(ctx context.Context, v Version, notify Progress) (*os.File, error) {
	a := v.Asset
	repo, err := repository(v.Kernel)
	if err != nil {
		return nil, err
	}
	if v.publishedAsset == nil || *v.publishedAsset != a || !validTag(v.Kernel, v.Tag) || a.Size <= 0 || a.Size > maxAssetBytes || !shaDigest.MatchString("sha256:"+a.SHA256) || a.URL != expectedURL(repo, v.Tag, a.Name) {
		return nil, errors.New("expected an unaltered catalog release within download limits")
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(c.dir)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	lock, err := root.OpenFile(a.SHA256+".lock", os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	defer lock.Close()
	for {
		ok, err := tryLock(lock)
		if err != nil {
			return nil, err
		}
		if ok {
			break
		}
		if err := waitContext(ctx, 150*time.Millisecond); err != nil {
			return nil, err
		}
	}
	name := a.SHA256 + ".archive"
	part := a.SHA256 + ".part"
	if f, err := openVerifiedArchive(ctx, root, name, a, os.O_RDONLY); err == nil {
		if notify != nil {
			notify(a.Size, a.Size)
		}
		if err := ctx.Err(); err != nil {
			return nil, errors.Join(err, f.Close())
		}
		return f, nil
	} else if errors.Is(err, ErrIntegrity) {
		if err := root.Remove(name); err != nil {
			return nil, err
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	for attempt := 0; attempt < 3; attempt++ {
		retry, err := c.transfer(ctx, root, part, a, notify)
		if err != nil {
			if !retry || attempt == 2 || ctx.Err() != nil {
				return nil, err
			}
			if err := waitContext(ctx, time.Duration(attempt+1)*500*time.Millisecond); err != nil {
				return nil, err
			}
			continue
		}
		// Even a previous fully-downloaded .part may never have been flushed.
		// Verify its opened object and sync that same writable descriptor before
		// renaming it. os.Root.OpenFile supports delete sharing on Windows.
		f, err := openVerifiedArchive(ctx, root, part, a, os.O_RDWR)
		if err != nil {
			if errors.Is(err, ErrIntegrity) {
				if e := root.Remove(part); e != nil {
					return nil, errors.Join(err, e)
				}
			}
			return nil, err
		}
		fail := func(err error) (*os.File, error) { return nil, errors.Join(err, f.Close()) }
		if err := c.syncArchive(f); err != nil {
			return fail(err)
		}
		if err := ctx.Err(); err != nil {
			return fail(err)
		}
		if err := archiveNamedAs(root, part, f, a.Size); err != nil {
			return fail(err)
		}
		if err := root.Rename(part, name); err != nil {
			return fail(err)
		}
		if err := archiveNamedAs(root, name, f, a.Size); err != nil {
			return fail(err)
		}
		if err := syncDir(c.dir); err != nil {
			return fail(err)
		}
		if notify != nil {
			notify(a.Size, a.Size)
		}
		if err := ctx.Err(); err != nil {
			return fail(err)
		}
		return f, nil
	}
	return nil, errors.New("download attempts exhausted")
}
func (c *Cache) transfer(ctx context.Context, root *os.Root, part string, a Asset, notify Progress) (bool, error) {
	offset := int64(0)
	if fi, e := root.Lstat(part); e == nil {
		if !fi.Mode().IsRegular() || fi.Size() > a.Size {
			return false, errors.New("invalid partial archive")
		}
		offset = fi.Size()
	} else if !errors.Is(e, os.ErrNotExist) {
		return false, e
	}
	if offset == a.Size {
		return false, nil
	}
	requestCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	req, e := http.NewRequestWithContext(requestCtx, "GET", a.URL, nil)
	if e != nil {
		return false, e
	}
	req.Header.Set("Accept-Encoding", "identity")
	req.Header.Set("User-Agent", "OpenBrowser-KernelDownloader")
	if offset > 0 {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-", offset))
	}
	// Bound waiting for headers and each body read independently. A large
	// download may take much longer in total if bytes keep arriving.
	idle := time.AfterFunc(c.downloadIdle, cancel)
	defer idle.Stop()
	res, e := c.client.Do(req)
	if !idle.Stop() {
		if res != nil {
			_ = res.Body.Close()
		}
		if err := ctx.Err(); err != nil {
			return false, err
		}
		return true, errDownloadIdle
	}
	if e != nil {
		return true, e
	}
	defer res.Body.Close()
	if encoding := res.Header.Get("Content-Encoding"); encoding != "" && !strings.EqualFold(encoding, "identity") {
		return false, errors.New("unexpected encoded release asset")
	}
	flags := os.O_WRONLY | os.O_CREATE
	switch res.StatusCode {
	case 200:
		offset = 0
		flags |= os.O_TRUNC
	case 206:
		want := fmt.Sprintf("bytes %d-%d/%d", offset, a.Size-1, a.Size)
		if offset == 0 || res.Header.Get("Content-Range") != want {
			return false, errors.New("release server returned inconsistent Content-Range")
		}
		flags |= os.O_APPEND
	default:
		return retryHTTP(res.StatusCode), fmt.Errorf("release asset: HTTP %d", res.StatusCode)
	}
	if res.ContentLength >= 0 && res.ContentLength != a.Size-offset {
		return false, errors.New("release asset Content-Length does not match catalog")
	}
	out, e := root.OpenFile(part, flags, 0600)
	if e != nil {
		return false, e
	}
	defer out.Close()
	n := offset
	last := time.Now()
	if notify != nil {
		notify(n, a.Size)
	}
	buf := make([]byte, 128<<10)
	for {
		if e := ctx.Err(); e != nil {
			return false, e
		}
		idle.Reset(c.downloadIdle)
		read, re := res.Body.Read(buf)
		stalled := !idle.Stop()
		if read > 0 {
			if int64(read) > a.Size-n {
				return false, errors.New("release asset exceeds declared size")
			}
			written, e := out.Write(buf[:read])
			if e != nil {
				return false, e
			}
			if written != read {
				return false, io.ErrShortWrite
			}
			n += int64(written)
			if notify != nil && time.Since(last) >= 200*time.Millisecond {
				notify(n, a.Size)
				last = time.Now()
			}
		}
		// Preserve bytes received just before a stalled or cancelled read so
		// the next attempt can resume. Never reset a timer whose callback ran.
		if err := ctx.Err(); err != nil {
			return false, err
		}
		if stalled {
			return true, errDownloadIdle
		}
		if re == io.EOF {
			break
		}
		if re != nil {
			return true, re
		}
	}
	if n != a.Size {
		return true, io.ErrUnexpectedEOF
	}
	// Publication performs a verified descriptor flush, including resumed
	// full-sized partials. A close error here must not be ignored.
	return false, out.Close()
}
