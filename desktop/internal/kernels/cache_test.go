package kernels

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func downloadVersion(body []byte) Version {
	id := Camoucat
	repo, _ := repository(id)
	tag := "v159.0-beta.54"
	r := sample(id, tag, "camoucat-159.0-beta.54-win.x86_64.zip", 11)
	r.Assets[0].Size = int64(len(body))
	r.Assets[0].Digest = fmt.Sprintf("sha256:%x", sha256.Sum256(body))
	v, _ := selectVersion(id, repo, Platform{"windows", "amd64"}, r)
	return v
}
func newTestCache(t *testing.T, rt roundTripFunc) *Cache {
	t.Helper()
	c, e := NewCache(t.TempDir())
	if e != nil {
		t.Fatal(e)
	}
	c.client.Transport = rt
	return c
}
func resp(status int, content []byte) *http.Response {
	return &http.Response{StatusCode: status, ContentLength: int64(len(content)), Header: http.Header{}, Body: io.NopCloser(bytes.NewReader(content))}
}
func TestCacheResumesValidatesAndReuses(t *testing.T) {
	body := []byte("download from official repository")
	v := downloadVersion(body)
	requests := 0
	cut := 8
	c := newTestCache(t, func(r *http.Request) (*http.Response, error) {
		requests++
		if r.Header.Get("Range") != fmt.Sprintf("bytes=%d-", cut) {
			t.Fatal("missing expected Range")
		}
		rs := resp(206, body[cut:])
		rs.Header.Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", cut, len(body)-1, len(body)))
		return rs, nil
	})
	if e := os.WriteFile(filepath.Join(c.dir, v.Asset.SHA256+".part"), body[:cut], 0600); e != nil {
		t.Fatal(e)
	}
	for range 2 {
		path, e := c.Fetch(context.Background(), v, nil)
		if e != nil {
			t.Fatal(e)
		}
		got, e := os.ReadFile(path)
		if e != nil || !bytes.Equal(got, body) {
			t.Fatal(e)
		}
	}
	if requests != 1 {
		t.Fatal(requests)
	}
}
func TestCacheIgnoresRangeViaRestart(t *testing.T) {
	body := []byte("a complete archive")
	v := downloadVersion(body)
	c := newTestCache(t, func(r *http.Request) (*http.Response, error) { return resp(200, body), nil })
	if e := os.WriteFile(filepath.Join(c.dir, v.Asset.SHA256+".part"), []byte("bogus"), 0600); e != nil {
		t.Fatal(e)
	}
	if _, e := c.Fetch(context.Background(), v, nil); e != nil {
		t.Fatal(e)
	}
}

type cacheReadFunc func([]byte) (int, error)

func (f cacheReadFunc) Read(p []byte) (int, error) { return f(p) }

func TestCacheRetriesIdleHeadersAndResumesIdleBody(t *testing.T) {
	body := []byte("partial bytes must survive a stalled response")
	v := downloadVersion(body)
	const cut = 8
	attempts := 0
	c := newTestCache(t, func(r *http.Request) (*http.Response, error) {
		attempts++
		switch attempts {
		case 1:
			<-r.Context().Done()
			return nil, r.Context().Err()
		case 2:
			if r.Header.Get("Range") != "" {
				t.Fatal("a request without headers cannot have produced bytes")
			}
			rs := resp(200, body)
			blocked := cacheReadFunc(func([]byte) (int, error) {
				<-r.Context().Done()
				return 0, r.Context().Err()
			})
			rs.Body = io.NopCloser(io.MultiReader(bytes.NewReader(body[:cut]), blocked))
			return rs, nil
		case 3:
			if r.Header.Get("Range") != fmt.Sprintf("bytes=%d-", cut) {
				t.Fatal("idle-body retry did not resume the received offset")
			}
			rs := resp(206, body[cut:])
			rs.Header.Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", cut, len(body)-1, len(body)))
			return rs, nil
		default:
			t.Fatal("too many retry attempts")
			return nil, nil
		}
	})
	c.downloadIdle = 150 * time.Millisecond
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	path, e := c.Fetch(ctx, v, nil)
	if e != nil {
		t.Fatal(e)
	}
	if b, e := os.ReadFile(path); e != nil || !bytes.Equal(b, body) || attempts != 3 {
		t.Fatalf("archive was not verified after resuming: attempts=%d err=%v", attempts, e)
	}
}
func TestCacheRejectsIntegrityAndMutation(t *testing.T) {
	body := []byte("good")
	v := downloadVersion(body)
	requests := 0
	c := newTestCache(t, func(r *http.Request) (*http.Response, error) { requests++; return resp(200, []byte("fake")), nil })
	if _, e := c.Fetch(context.Background(), v, nil); !errors.Is(e, ErrIntegrity) {
		t.Fatal(e)
	}
	for _, suffix := range []string{".part", ".archive"} {
		if _, e := os.Stat(filepath.Join(c.dir, v.Asset.SHA256+suffix)); !errors.Is(e, os.ErrNotExist) {
			t.Fatal("bad data exposed", e)
		}
	}
	modified := v
	modified.Asset.URL = "https://example.com/a.zip"
	if _, e := c.Fetch(context.Background(), modified, nil); e == nil {
		t.Fatal("accepted modified catalog handle")
	}
	if requests != 1 {
		t.Fatal(requests)
	}
}
func TestCacheWrongRangeDoesNotAppend(t *testing.T) {
	body := []byte("abcdefgh")
	v := downloadVersion(body)
	c := newTestCache(t, func(r *http.Request) (*http.Response, error) {
		rs := resp(206, body[3:])
		rs.Header.Set("Content-Range", "bytes 2-6/7")
		return rs, nil
	})
	part := filepath.Join(c.dir, v.Asset.SHA256+".part")
	if e := os.WriteFile(part, body[:3], 0600); e != nil {
		t.Fatal(e)
	}
	if _, e := c.Fetch(context.Background(), v, nil); e == nil {
		t.Fatal("accepted wrong range")
	}
	b, e := os.ReadFile(part)
	if e != nil || !bytes.Equal(b, body[:3]) {
		t.Fatal("corrupted partial", e)
	}
}
func TestCacheCoalescesConcurrentFetch(t *testing.T) {
	var calls atomic.Int32
	body := []byte("ok")
	v := downloadVersion(body)
	c := newTestCache(t, func(r *http.Request) (*http.Response, error) {
		calls.Add(1)
		time.Sleep(30 * time.Millisecond)
		return resp(200, body), nil
	})
	var wg sync.WaitGroup
	errs := make(chan error, 5)
	for range 5 {
		wg.Add(1)
		go func() { defer wg.Done(); _, e := c.Fetch(context.Background(), v, nil); errs <- e }()
	}
	wg.Wait()
	close(errs)
	for e := range errs {
		if e != nil {
			t.Fatal(e)
		}
	}
	if calls.Load() != 1 {
		t.Fatal(calls.Load())
	}
}
func TestCacheContextCancelAndRetry(t *testing.T) {
	body := []byte("1234")
	v := downloadVersion(body)
	calls := 0
	c := newTestCache(t, func(r *http.Request) (*http.Response, error) {
		calls++
		if calls == 1 {
			return resp(503, nil), nil
		}
		return resp(200, body), nil
	})
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, e := c.Fetch(ctx, v, nil); !errors.Is(e, context.Canceled) {
		t.Fatal(e)
	}
	if _, e := c.Fetch(context.Background(), v, nil); e != nil || calls != 2 {
		t.Fatal(e, calls)
	}
}
func TestDownloadRedirect(t *testing.T) {
	for _, raw := range []string{"http://release-assets.githubusercontent.com/a", "https://example.com", "https://objects.githubusercontent.com.evil.com", "https://user@objects.githubusercontent.com", "https://objects.githubusercontent.com:444"} {
		u, _ := url.Parse(raw)
		if e := downloadRedirect(&http.Request{URL: u}, nil); e == nil {
			t.Fatal(raw)
		}
	}
	u, _ := url.Parse("https://release-assets.githubusercontent.com/download/a")
	h := http.Header{"Authorization": {"Bearer test"}, "Cookie": {"id=x"}}
	if e := downloadRedirect(&http.Request{URL: u, Header: h}, nil); e != nil || strings.Join(h.Values("Authorization"), "") != "" || h.Get("Cookie") != "" {
		t.Fatal(e, h)
	}
}
