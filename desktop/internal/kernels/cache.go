// Immutable, content-addressed cache for verified upstream archives.
// Fetch is a backend API, not a Wails method: pass an exact catalog Version,
// never deserialized frontend metadata. It does not execute any downloaded file.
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

const maxAssetBytes int64 = 4 << 30

var ErrIntegrity = errors.New("kernel archive integrity check failed")

type Cache struct {
	dir    string
	client *http.Client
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
	return &Cache{dir: dir, client: &http.Client{Timeout: 2 * time.Hour, CheckRedirect: downloadRedirect}}, nil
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
func checkArchive(ctx context.Context, root *os.Root, name string, a Asset) error {
	fi, err := root.Lstat(name)
	if err != nil {
		return err
	}
	if !fi.Mode().IsRegular() || fi.Size() != a.Size {
		return ErrIntegrity
	}
	f, err := root.Open(name)
	if err != nil {
		return err
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, contextReader{ctx, io.LimitReader(f, a.Size+1)})
	if err != nil {
		return err
	}
	if n != a.Size || hex.EncodeToString(h.Sum(nil)) != a.SHA256 {
		return ErrIntegrity
	}
	return nil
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

// Fetch returns a verified archive in the local cache. Cancellation preserves
// a partial transfer for the next invocation; errors never publish partial data.
// Concurrent processes coordinate without stale PID files (OS releases locks).
func (c *Cache) Fetch(ctx context.Context, v Version, notify Progress) (string, error) {
	a := v.Asset
	repo, err := repository(v.Kernel)
	if err != nil {
		return "", err
	}
	if v.publishedAsset == nil || *v.publishedAsset != a || !validTag(v.Kernel, v.Tag) || a.Size <= 0 || a.Size > maxAssetBytes || !shaDigest.MatchString("sha256:"+a.SHA256) || a.URL != expectedURL(repo, v.Tag, a.Name) {
		return "", errors.New("expected an unaltered catalog release within download limits")
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	root, err := os.OpenRoot(c.dir)
	if err != nil {
		return "", err
	}
	defer root.Close()
	lock, err := root.OpenFile(a.SHA256+".lock", os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return "", err
	}
	defer lock.Close()
	for {
		ok, err := tryLock(lock)
		if err != nil {
			return "", err
		}
		if ok {
			break
		}
		if err := waitContext(ctx, 150*time.Millisecond); err != nil {
			return "", err
		}
	}
	name := a.SHA256 + ".archive"
	part := a.SHA256 + ".part"
	if err := checkArchive(ctx, root, name, a); err == nil {
		if notify != nil {
			notify(a.Size, a.Size)
		}
		return filepath.Join(c.dir, name), nil
	} else if errors.Is(err, ErrIntegrity) {
		if err := root.Remove(name); err != nil {
			return "", err
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	for attempt := 0; attempt < 3; attempt++ {
		retry, err := c.transfer(ctx, root, part, a, notify)
		if err != nil {
			if !retry || attempt == 2 || ctx.Err() != nil {
				return "", err
			}
			if err := waitContext(ctx, time.Duration(attempt+1)*500*time.Millisecond); err != nil {
				return "", err
			}
			continue
		}
		if err := checkArchive(ctx, root, part, a); err != nil {
			if errors.Is(err, ErrIntegrity) {
				if e := root.Remove(part); e != nil {
					return "", errors.Join(err, e)
				}
			}
			return "", err
		}
		if err := root.Rename(part, name); err != nil {
			return "", err
		}
		if err := syncDir(c.dir); err != nil {
			return "", err
		}
		if notify != nil {
			notify(a.Size, a.Size)
		}
		return filepath.Join(c.dir, name), nil
	}
	return "", errors.New("download attempts exhausted")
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
	req, e := http.NewRequestWithContext(ctx, "GET", a.URL, nil)
	if e != nil {
		return false, e
	}
	req.Header.Set("Accept-Encoding", "identity")
	req.Header.Set("User-Agent", "OpenBrowser-KernelDownloader")
	if offset > 0 {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-", offset))
	}
	res, e := c.client.Do(req)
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
		read, re := res.Body.Read(buf)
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
	return false, out.Sync()
}
