package kernels

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestCatalogCooldownHeaderEvidence(t *testing.T) {
	now := time.Date(2027, 1, 1, 12, 0, 0, 0, time.UTC)
	future := fmt.Sprint(now.Add(2 * time.Minute).Unix())
	expired := fmt.Sprint(now.Add(-time.Second).Unix())
	for _, tc := range []struct {
		name    string
		status  int
		headers map[string][]string
		want    time.Duration
	}{
		{"429 no header", 429, nil, time.Minute},
		{"429 malformed header", 429, map[string][]string{"Retry-After": {"not seconds"}}, time.Minute},
		{"429 valid seconds", 429, map[string][]string{"Retry-After": {"11"}}, 11 * time.Second},
		{"403 seconds", 403, map[string][]string{"Retry-After": {"37"}}, 37 * time.Second},
		{"403 HTTP date", 403, map[string][]string{"Retry-After": {now.Add(2 * time.Second).Format(http.TimeFormat)}}, 2 * time.Second},
		{"403 zero remaining", 403, map[string][]string{"X-RateLimit-Remaining": {"0"}, "X-RateLimit-Reset": {future}}, 2 * time.Minute},
		{"respect later server delay", 429, map[string][]string{"Retry-After": {"37"}, "X-RateLimit-Remaining": {"0"}, "X-RateLimit-Reset": {future}}, 2 * time.Minute},
		{"bare permission", 403, nil, 0},
		{"nonzero remaining", 403, map[string][]string{"X-RateLimit-Remaining": {"1"}, "X-RateLimit-Reset": {future}}, 0},
		{"remaining unknown", 403, map[string][]string{"X-RateLimit-Reset": {future}}, 0},
		{"missing reset", 403, map[string][]string{"X-RateLimit-Remaining": {"0"}}, 0},
		{"expired reset", 403, map[string][]string{"X-RateLimit-Remaining": {"0"}, "X-RateLimit-Reset": {expired}}, 0},
		{"expired retry date", 403, map[string][]string{"Retry-After": {now.Add(-time.Minute).Format(http.TimeFormat)}}, 0},
		{"zero retry", 403, map[string][]string{"Retry-After": {"0"}}, 0},
		{"negative retry", 403, map[string][]string{"Retry-After": {"-7"}}, 0},
		{"huge retry", 403, map[string][]string{"Retry-After": {"9223372036854775807"}}, 0},
		{"malformed retry", 403, map[string][]string{"Retry-After": {"12x"}}, 0},
		{"ambiguous retry", 403, map[string][]string{"Retry-After": {"12", "24"}}, 0},
		{"ambiguous remaining", 403, map[string][]string{"X-RateLimit-Remaining": {"0", "1"}, "X-RateLimit-Reset": {future}}, 0},
		{"other status ignored", 503, map[string][]string{"Retry-After": {"137"}}, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := http.Header{}
			for name, values := range tc.headers {
				for _, value := range values {
					h.Add(name, value)
				}
			}
			until := catalogCooldown(tc.status, h, now)
			if tc.want == 0 {
				if !until.IsZero() {
					t.Fatal("unproven rate-limit evidence", until)
				}
			} else if !until.Equal(now.Add(tc.want)) {
				t.Fatalf("got %s want %s", until, now.Add(tc.want))
			}
		})
	}
}
func catalogResponse(req *http.Request, status int, h http.Header, raw string) (*http.Response, error) {
	return &http.Response{Request: req, StatusCode: status, Header: h, Body: io.NopCloser(strings.NewReader(raw))}, nil
}

func TestCatalogCooldownSharedAndNoUnvalidatedStaleFallback(t *testing.T) {
	c := NewCatalog()
	clock := time.Date(2027, 1, 1, 12, 0, 0, 0, time.UTC)
	c.now = func() time.Time { return clock }
	calls := 0
	p := Platform{"linux", "amd64"}
	id := Camoucat
	c.client.Transport = roundTripFunc(func(req *http.Request) (*http.Response, error) {
		calls++
		if req.URL.Host != "api.github.com" {
			t.Fatal(req.URL)
		}
		switch calls {
		case 1:
			h := http.Header{}
			h.Set("ETag", `"abc"`)
			return catalogResponse(req, 200, h, `[]`)
		case 2:
			h := http.Header{}
			h.Set("Retry-After", "37")
			if req.Header.Get("If-None-Match") != `"abc"` {
				t.Fatal("did not revalidate cache")
			}
			return catalogResponse(req, 403, h, "private response text must be ignored")
		case 3:
			if req.Header.Get("If-None-Match") != `"abc"` {
				t.Fatal("no conditional revalidation after cooldown")
			}
			return catalogResponse(req, 304, nil, "")
		default:
			t.Fatal("unexpected network call")
			return nil, errors.New("unexpected request")
		}
	})
	if rows, err := c.List(t.Context(), id, p); err != nil || rows == nil {
		t.Fatal(rows, err)
	}
	if rows, err := c.List(t.Context(), id, p); rows != nil || err != ErrCatalogRateLimited {
		t.Fatal("rate response returned stale data", rows, err)
	}
	for _, engine := range []KernelID{Camoucat, FingerprintChromium} {
		if rows, err := c.List(t.Context(), engine, p); rows != nil || err != ErrCatalogRateLimited || calls != 2 {
			t.Fatal("cooldown not shared", rows, err, calls)
		}
	}
	clock = clock.Add(36 * time.Second)
	if _, err := c.List(t.Context(), id, p); err != ErrCatalogRateLimited || calls != 2 {
		t.Fatal("early cooldown expiry", err, calls)
	}
	clock = clock.Add(time.Second)
	if rows, err := c.List(t.Context(), id, p); err != nil || rows == nil || calls != 3 {
		t.Fatal("cooldown did not seek fresh conditional result", rows, err, calls)
	}
}

func TestCatalogPermission403IsNotCachedAsRateLimit(t *testing.T) {
	c := NewCatalog()
	calls := 0
	c.client.Transport = roundTripFunc(func(req *http.Request) (*http.Response, error) {
		calls++
		if calls == 1 {
			return catalogResponse(req, 403, nil, "untrusted body says rate limited")
		}
		return catalogResponse(req, 200, nil, `[]`)
	})
	if rows, err := c.List(t.Context(), Camoucat, HostPlatform()); rows != nil || err == nil || errors.Is(err, ErrCatalogRateLimited) {
		t.Fatal("permission refusal misclassified", rows, err)
	}
	if _, err := c.List(t.Context(), FingerprintChromium, HostPlatform()); err != nil || calls != 2 {
		t.Fatal("permission refusal suppressed other catalog", err, calls)
	}
}

func TestCatalogCooldownQueuedRequestAndCancellation(t *testing.T) {
	c := NewCatalog()
	var calls atomic.Int32
	entered, release := make(chan struct{}), make(chan struct{})
	c.client.Transport = roundTripFunc(func(req *http.Request) (*http.Response, error) {
		if calls.Add(1) != 1 {
			return nil, errors.New("unexpected second network call")
		}
		close(entered)
		select {
		case <-release:
		case <-req.Context().Done():
			return nil, req.Context().Err()
		}
		return catalogResponse(req, 429, nil, "")
	})
	first, second := make(chan error, 1), make(chan error, 1)
	go func() { _, e := c.List(t.Context(), Camoucat, HostPlatform()); first <- e }()
	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatal("transport not entered")
	}
	go func() { _, e := c.List(t.Context(), FingerprintChromium, HostPlatform()); second <- e }()
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := c.List(ctx, Camoucat, HostPlatform()); !errors.Is(err, context.Canceled) {
		t.Fatal("waiting request ignored cancellation", err)
	}
	close(release)
	for _, ch := range []chan error{first, second} {
		select {
		case err := <-ch:
			if err != ErrCatalogRateLimited {
				t.Fatal("queued call did not observe cooldown", err)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("catalog request blocked")
		}
	}
	if calls.Load() != 1 {
		t.Fatal("requests were not paced", calls.Load())
	}
}
