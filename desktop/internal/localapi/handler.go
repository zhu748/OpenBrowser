package localapi

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

const (
	prefix      = "/preview/v1/"
	maxLimit    = 100
	maxOffset   = 1 << 30
	maxResponse = 64 << 10
)

type apiHandler struct {
	source     Source
	controller Controller
	authority  string
	digest     atomic.Pointer[[sha256.Size]byte]
	active     chan struct{}
}

func (a *apiHandler) setTokenDigest(d [sha256.Size]byte) {
	copyD := d
	a.digest.Store(&copyD)
}

func (a *apiHandler) handler(timeout time.Duration) http.Handler {
	// The semaphore is inside the timeout handler so a delayed source cannot
	// consume more than 8 workers even if its client times out first.
	data := http.TimeoutHandler(http.HandlerFunc(a.serveData), timeout, `{"error":"metadata_timeout"}`)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'")
		peer, _, err := net.SplitHostPort(r.RemoteAddr)
		if err != nil || peer != "127.0.0.1" || r.Host != a.authority || r.URL.IsAbs() || r.URL.Host != "" || len(r.Header.Values("Origin")) != 0 || len(r.Header.Values("Sec-Fetch-Site")) != 0 {
			reject(w, http.StatusForbidden, "local_clients_only")
			return
		}
		auth := r.Header.Values("Authorization")
		if len(auth) != 1 || !a.authorized(auth[0]) {
			w.Header().Set("WWW-Authenticate", `Bearer realm="OpenBrowser preview"`)
			reject(w, http.StatusUnauthorized, "authorization_required")
			return
		}
		if len(r.RequestURI) > 256 {
			reject(w, http.StatusRequestURITooLong, "target_too_long")
			return
		}
		if r.URL.RawPath != "" {
			reject(w, http.StatusNotFound, "route_not_found")
			return
		}
		if r.URL.Path == "/mcp" {
			a.serveMCP(w, r)
			return
		}
		if a.serveExtended(w, r) {
			return
		}
		// Per-profile operations accept a bounded JSON body; the metadata
		// routes stay body-less.
		if act, ok := matchAction(r.URL.Path); ok {
			if r.ContentLength > maxActionBody {
				w.Header().Set("Connection", "close")
				reject(w, http.StatusRequestEntityTooLarge, "body_too_large")
				return
			}
			a.serveAction(w, r, act)
			return
		}
		if r.ContentLength != 0 || len(r.TransferEncoding) != 0 {
			w.Header().Set("Connection", "close")
			reject(w, http.StatusRequestEntityTooLarge, "body_not_allowed")
			return
		}
		switch r.URL.Path {
		case prefix + "status", prefix + "profiles", prefix + "groups", prefix + "processes":
		default:
			reject(w, http.StatusNotFound, "route_not_found")
			return
		}
		if r.URL.RawPath != "" {
			reject(w, http.StatusNotFound, "route_not_found")
			return
		}
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", "GET")
			reject(w, http.StatusMethodNotAllowed, "method_not_allowed")
			return
		}
		data.ServeHTTP(w, r)
	})
}
func (a *apiHandler) authorized(value string) bool {
	const scheme = "Bearer "
	if len(value) != len(scheme)+43 || !strings.EqualFold(value[:len(scheme)], scheme) {
		return false
	}
	cur := a.digest.Load()
	if cur == nil {
		return false
	}
	got := sha256.Sum256([]byte(value[len(scheme):]))
	return subtle.ConstantTimeCompare(got[:], cur[:]) == 1
}

func (a *apiHandler) serveData(w http.ResponseWriter, r *http.Request) {
	select {
	case a.active <- struct{}{}:
		defer func() { <-a.active }()
	default:
		reject(w, http.StatusServiceUnavailable, "busy")
		return
	}
	if r.URL.Path == prefix+"status" {
		if r.URL.RawQuery != "" || r.URL.ForceQuery {
			reject(w, 400, "invalid_query")
			return
		}
		readOnly := a.controller == nil
		_, _ = fmt.Fprintf(w, `{"service":"openbrowser-preview","apiVersion":1,"readOnly":%t}`, readOnly)
		return
	}
	offset, limit, ok := pagination(r.URL.RawQuery)
	if !ok || r.URL.ForceQuery {
		reject(w, 400, "invalid_query")
		return
	}
	switch r.URL.Path {
	case prefix + "profiles":
		sendPage(w, r.Context(), offset, limit, a.source.Profiles, Profile.valid)
	case prefix + "groups":
		sendPage(w, r.Context(), offset, limit, a.source.Groups, Group.valid)
	case prefix + "processes":
		sendPage(w, r.Context(), offset, limit, a.source.Processes, Process.valid)
	}
}

// Strict ASCII query grammar; no secrets, IDs, URLs or arbitrary filters.
func pagination(raw string) (offset, limit int, ok bool) {
	offset, limit = 0, 50
	if raw == "" {
		return offset, limit, true
	}
	seen := map[string]bool{}
	for part := range strings.SplitSeq(raw, "&") {
		key, val, found := strings.Cut(part, "=")
		if !found || seen[key] || val == "" || (len(val) > 1 && val[0] == '0') {
			return 0, 0, false
		}
		for i := 0; i < len(val); i++ {
			if val[i] < '0' || val[i] > '9' {
				return 0, 0, false
			}
		}
		n, err := strconv.ParseUint(val, 10, 31)
		if err != nil {
			return 0, 0, false
		}
		switch key {
		case "offset":
			if n > maxOffset {
				return 0, 0, false
			}
			offset = int(n)
		case "limit":
			if n < 1 || n > maxLimit {
				return 0, 0, false
			}
			limit = int(n)
		default:
			return 0, 0, false
		}
		seen[key] = true
	}
	return offset, limit, true
}

type page[T any] struct {
	Items      []T  `json:"items"`
	NextOffset *int `json:"nextOffset"`
}

func sendPage[T any](w http.ResponseWriter, ctx context.Context, offset, limit int, read func(context.Context, int, int) ([]T, error), valid func(T) bool) {
	rows, err := read(ctx, offset, limit+1)
	if err != nil || ctx.Err() != nil || len(rows) > limit+1 {
		reject(w, 503, "metadata_unavailable")
		return
	}
	for _, row := range rows {
		if !valid(row) {
			reject(w, 503, "metadata_unavailable")
			return
		}
	}
	p := page[T]{Items: rows}
	if p.Items == nil {
		p.Items = []T{}
	}
	if len(rows) > limit {
		next := offset + limit
		if next > maxOffset {
			reject(w, 503, "metadata_unavailable")
			return
		}
		p.NextOffset = &next
		p.Items = rows[:limit]
	}
	body, err := json.Marshal(p)
	if err != nil || len(body) > maxResponse {
		reject(w, 503, "metadata_unavailable")
		return
	}
	_, _ = w.Write(body)
}
func reject(w http.ResponseWriter, status int, code string) {
	// All codes are fixed package constants: never reflect URLs, auth or a source error.
	w.WriteHeader(status)
	_, _ = w.Write([]byte(`{"error":"` + code + `"}`))
}
