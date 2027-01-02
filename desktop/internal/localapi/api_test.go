package localapi

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

const (
	host = "127.0.0.1:43017"
	pID  = "0123456789abcdef0123456789abcdef"
	gID  = "abcdef0123456789abcdef0123456789"
)

var testToken = strings.Repeat("t", 43)

type catalog struct {
	profiles []profiledb.Profile
	groups   []profiledb.Group
	err      error
}

func (c catalog) ListProfiles() ([]profiledb.Profile, error) { return c.profiles, c.err }
func (c catalog) ListGroups() ([]profiledb.Group, error)     { return c.groups, c.err }
func example(t *testing.T) Source {
	t.Helper()
	c := catalog{
		profiles: []profiledb.Profile{{ID: pID, ProfileDraft: profiledb.ProfileDraft{Name: "PRIVATE profile label", GroupID: gID, Family: profiledb.Chromium, Version: "v140.1", KernelDigest: "PRIVATE digest"}, DataDirID: "PRIVATE path", Revision: 3}},
		groups:   []profiledb.Group{{ID: gID, Name: "PRIVATE group label", Revision: 2}},
	}
	s, err := FromStores(c, func() []processes.Status {
		return []processes.Status{{ProfileID: pID, State: processes.Failed, PID: 98765, Detail: "PRIVATE /data/file", CleanupUnconfirmed: true}}
	})
	if err != nil {
		t.Fatal(err)
	}
	return s
}
func handler(s Source, timeout time.Duration) http.Handler {
	h := &apiHandler{source: s, authority: host, active: make(chan struct{}, 8)}
	h.setTokenDigest(sha256.Sum256([]byte(testToken)))
	return h.handler(timeout)
}
func request(method, target string) *http.Request {
	r := httptest.NewRequest(method, target, nil)
	r.Host = host
	r.RemoteAddr = "127.0.0.1:59131"
	r.Header.Set("Authorization", "Bearer "+testToken)
	return r
}
func invoke(h http.Handler, r *http.Request) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}
func TestRoutesAndProjection(t *testing.T) {
	h := handler(example(t), time.Second)
	for route, want := range map[string]string{
		"status":    `{"service":"openbrowser-preview","apiVersion":1,"readOnly":true}`,
		"profiles":  `{"items":[{"id":"` + pID + `","groupId":"` + gID + `","family":"chromium","version":"v140.1","revision":3}],"nextOffset":null}`,
		"groups":    `{"items":[{"id":"` + gID + `","revision":2}],"nextOffset":null}`,
		"processes": `{"items":[{"profileId":"` + pID + `","state":"failed","cleanupUnconfirmed":true}],"nextOffset":null}`,
	} {
		t.Run(route, func(t *testing.T) {
			w := invoke(h, request("GET", prefix+route))
			var a, b any
			if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &a) != nil || json.Unmarshal([]byte(want), &b) != nil || !reflect.DeepEqual(a, b) {
				t.Fatalf("%d %s", w.Code, w.Body.String())
			}
			if w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("X-Content-Type-Options") != "nosniff" || w.Header().Get("Access-Control-Allow-Origin") != "" {
				t.Fatal(w.Header())
			}
		})
	}
}

type override struct {
	Source
	groups func(context.Context, int, int) ([]Group, error)
}

func (o override) Groups(ctx context.Context, offset, count int) ([]Group, error) {
	return o.groups(ctx, offset, count)
}
func TestBoundaries(t *testing.T) {
	var calls atomic.Int32
	h := handler(override{example(t), func(context.Context, int, int) ([]Group, error) { calls.Add(1); return nil, nil }}, time.Second)
	base := prefix + "groups"
	for _, tt := range []struct {
		name   string
		method string
		path   string
		edit   func(*http.Request)
		code   int
	}{
		{"no bearer", "GET", base, func(r *http.Request) { r.Header.Del("Authorization") }, 401},
		{"wrong token", "GET", base, func(r *http.Request) { r.Header.Set("Authorization", "Bearer "+strings.Repeat("a", 43)) }, 401},
		{"ambiguous auth", "GET", base, func(r *http.Request) { r.Header.Add("Authorization", "Bearer "+testToken) }, 401},
		{"query credential", "GET", base + "?token=PRIVATE", func(r *http.Request) { r.Header.Del("Authorization") }, 401},
		{"status is private", "GET", prefix + "status", func(r *http.Request) { r.Header.Del("Authorization") }, 401},
		{"no external host", "GET", base, func(r *http.Request) { r.Host = "example.invalid:43017" }, 403},
		{"wrong port", "GET", base, func(r *http.Request) { r.Host = "127.0.0.1:1" }, 403},
		{"not loopback", "GET", base, func(r *http.Request) { r.RemoteAddr = "192.0.2.1:50"; r.Header.Set("X-Forwarded-For", "127.0.0.1") }, 403},
		{"browser origin", "GET", base, func(r *http.Request) { r.Header.Set("Origin", "null") }, 403},
		{"browser has fetch metadata", "GET", base, func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "cross-site") }, 403},
		{"absolute target", "GET", "http://127.0.0.1:43017" + base, nil, 403},
		{"method not allowed", "POST", base, nil, 405},
		{"head not supported", "HEAD", base, nil, 405},
		{"legacy route not supported", "GET", "/api/profiles", nil, 404},
		{"unknown management action", "POST", "/api/browser/start", nil, 404},
		{"encoded alias", "GET", prefix + "%67roups", nil, 404},
		{"body rejected", "GET", base, func(r *http.Request) { r.ContentLength = 2; r.Body = io.NopCloser(strings.NewReader("{}")) }, 413},
		{"chunked rejected", "GET", base, func(r *http.Request) { r.ContentLength = -1; r.TransferEncoding = []string{"chunked"} }, 413},
		{"long target", "GET", base + "?" + strings.Repeat("1", 270), nil, 414},
		{"no status filters", "GET", prefix + "status?limit=1", nil, 400},
	} {
		t.Run(tt.name, func(t *testing.T) {
			r := request(tt.method, tt.path)
			if tt.edit != nil {
				tt.edit(r)
			}
			w := invoke(h, r)
			if w.Code != tt.code || strings.Contains(w.Body.String(), "PRIVATE") || strings.Contains(w.Body.String(), testToken) {
				t.Fatalf("%d: %s", w.Code, w.Body.String())
			}
			if tt.code == 405 && w.Header().Get("Allow") != "GET" {
				t.Fatal("missing Allow")
			}
		})
	}
	for _, raw := range []string{"?", "?offset=-1", "?limit=0", "?limit=101", "?limit=02", "?limit=1&limit=2", "?a=1", "?secret=PRIVATE", "?offset=4294967295", "?offset=%31", "?offset=1&", "?limit=1+2", "?offset=abc"} {
		if w := invoke(h, request("GET", base+raw)); w.Code != 400 {
			t.Errorf("%s -> %d", raw, w.Code)
		}
	}
	if calls.Load() != 0 {
		t.Fatalf("boundary rejection hit source %d times", calls.Load())
	}
}
func TestPageAndErrors(t *testing.T) {
	ctx := context.Background()
	groups := []profiledb.Group{{ID: pID, Revision: 1}, {ID: gID, Revision: 2}}
	s, err := FromStores(catalog{groups: groups}, nil)
	if err != nil {
		t.Fatal(err)
	}
	h := handler(s, time.Second)
	for path, want := range map[string]string{"groups?limit=1": `"nextOffset":1`, "groups?limit=1&offset=1": gID, "groups?offset=999": `{"items":[],"nextOffset":null}`, "processes": `{"items":[],"nextOffset":null}`} {
		w := invoke(h, request("GET", prefix+path))
		if w.Code != 200 || !strings.Contains(w.Body.String(), want) {
			t.Errorf("%s -> %d %s", path, w.Code, w.Body.String())
		}
	}
	if _, err = s.Groups(ctx, -1, 1); err == nil {
		t.Error("adapter accepted negative offset")
	}
	if _, err = s.Groups(ctx, 1, maxLimit+2); err == nil {
		t.Error("adapter accepted unbounded count")
	}
	stopped, cancel := context.WithCancel(ctx)
	cancel()
	if _, err = s.Groups(stopped, 0, 1); !errors.Is(err, context.Canceled) {
		t.Error("adapter ignored cancel")
	}
	for _, bad := range []func(context.Context, int, int) ([]Group, error){
		func(context.Context, int, int) ([]Group, error) { return nil, errors.New("PRIVATE-host-path") },
		func(context.Context, int, int) ([]Group, error) {
			return []Group{{ID: "PRIVATE path", Revision: 1}}, nil
		},
		func(context.Context, int, int) ([]Group, error) { return make([]Group, 102), nil },
	} {
		w := invoke(handler(override{s, bad}, time.Second), request("GET", prefix+"groups"))
		if w.Code != 503 || strings.Contains(w.Body.String(), "PRIVATE") {
			t.Fatalf("%d %s", w.Code, w.Body.String())
		}
	}
}
func TestSourceTimeout(t *testing.T) {
	done := make(chan struct{})
	s := override{example(t), func(ctx context.Context, _, _ int) ([]Group, error) {
		defer close(done)
		<-ctx.Done()
		return nil, ctx.Err()
	}}
	w := invoke(handler(s, 20*time.Millisecond), request("GET", prefix+"groups"))
	if w.Code != 503 {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("source not canceled")
	}
}
func TestLoopbackLifecycle(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	s, token, err := Start(ctx, example(t))
	if errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
		t.Skip("loopback TCP denied by runtime", err)
	}
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	raw, err := base64.RawURLEncoding.DecodeString(token)
	if err != nil || len(raw) != 32 {
		t.Fatal("invalid generated token")
	}
	ip, port, err := net.SplitHostPort(s.Address())
	if err != nil || ip != "127.0.0.1" || port == "0" {
		t.Fatal("unexpected listener", s.Address())
	}
	tr := &http.Transport{DisableKeepAlives: true}
	defer tr.CloseIdleConnections()
	client := &http.Client{Transport: tr, Timeout: time.Second}
	target := "http://" + s.Address() + prefix + "profiles"
	for i, tok := range []string{"", token} {
		r, _ := http.NewRequest("GET", target, nil)
		if tok != "" {
			r.Header.Set("Authorization", "Bearer "+tok)
		}
		resp, err := client.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		b, err := io.ReadAll(resp.Body)
		resp.Body.Close()
		if err != nil || resp.StatusCode != []int{401, 200}[i] || strings.Contains(string(b), token) {
			t.Fatalf("unexpected response: %d", resp.StatusCode)
		}
	}
	cancel()
	select {
	case <-s.Done():
	case <-time.After(4 * time.Second):
		t.Fatal("listener did not close on cancel")
	}
	s.Close()
	if resp, err := client.Get(target); err == nil {
		resp.Body.Close()
		t.Fatal("listener still reachable")
	}
	s2, token2, err := Start(context.Background(), example(t))
	if err != nil {
		t.Fatal(err)
	}
	defer s2.Close()
	if token2 == token {
		t.Fatal("token was reused")
	}
	if _, _, err = Start(ctx, example(t)); !errors.Is(err, context.Canceled) {
		t.Fatal("started under canceled context")
	}
}

func TestStoreReadOnlyIntegration(t *testing.T) {
	store, err := profiledb.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	g, err := store.CreateGroup("sensitive-group-label")
	if err != nil {
		t.Fatal(err)
	}
	p, err := store.CreateProfile(profiledb.ProfileDraft{Name: "sensitive-profile-label", GroupID: g.ID, Family: profiledb.Firefox, Version: "v147.0", KernelDigest: strings.Repeat("b", 64)})
	if err != nil {
		t.Fatal(err)
	}
	s, err := FromStores(store, nil)
	if err != nil {
		t.Fatal(err)
	}
	h := handler(s, time.Second)
	w := invoke(h, request("GET", prefix+"profiles"))
	var data page[Profile]
	if err = json.Unmarshal(w.Body.Bytes(), &data); err != nil {
		t.Fatal(err)
	}
	if w.Code != 200 || len(data.Items) != 1 || data.Items[0].ID != p.ID || data.Items[0].GroupID != g.ID || data.Items[0].Revision != p.Revision {
		t.Fatal("incorrect projected preview record")
	}
	for _, private := range []string{p.DataDirID, p.KernelDigest, p.Name, g.Name, store.DataRoot()} {
		if strings.Contains(w.Body.String(), private) {
			t.Fatal("private field in response")
		}
	}
	unchanged, err := store.GetProfile(p.ID)
	if err != nil || unchanged != p {
		t.Fatal("read changed the stored record", err)
	}
	if err = store.Close(); err != nil {
		t.Fatal(err)
	}
	w = invoke(h, request("GET", prefix+"groups"))
	if w.Code != 503 || w.Body.String() != `{"error":"metadata_unavailable"}` {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
}

func TestWorkerCapacity(t *testing.T) {
	began := make(chan struct{}, 8)
	release := make(chan struct{})
	s := override{example(t), func(ctx context.Context, _, _ int) ([]Group, error) {
		began <- struct{}{}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-release:
			return nil, nil
		}
	}}
	h := handler(s, 3*time.Second)
	done := make(chan int, 8)
	for i := 0; i < 8; i++ {
		go func() { done <- invoke(h, request("GET", prefix+"groups")).Code }()
	}
	for i := 0; i < 8; i++ {
		select {
		case <-began:
		case <-time.After(time.Second):
			t.Fatal("worker did not start")
		}
	}
	w := invoke(h, request("GET", prefix+"groups"))
	if w.Code != 503 || w.Body.String() != `{"error":"busy"}` {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
	close(release)
	for i := 0; i < 8; i++ {
		select {
		case code := <-done:
			if code != 200 {
				t.Fatal(code)
			}
		case <-time.After(time.Second):
			t.Fatal("worker did not return")
		}
	}
}

func TestConnectionCapacityAndClose(t *testing.T) {
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
		t.Skip("loopback denied", err)
	}
	if err != nil {
		t.Fatal(err)
	}
	b := withCapacity(l, 1)
	defer b.Close()
	dial := func() net.Conn {
		c, e := net.DialTimeout("tcp4", l.Addr().String(), time.Second)
		if e != nil {
			t.Fatal(e)
		}
		return c
	}
	client := dial()
	defer client.Close()
	c, err := b.Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	client2 := dial()
	defer client2.Close()
	next := make(chan net.Conn, 1)
	go func() { n, _ := b.Accept(); next <- n }()
	select {
	case <-next:
		t.Fatal("accepted beyond capacity")
	case <-time.After(20 * time.Millisecond):
	}
	c.Close()
	c.Close()
	var second net.Conn
	select {
	case second = <-next:
		if second == nil {
			t.Fatal("capacity not released")
		}
		defer second.Close()
	case <-time.After(time.Second):
		t.Fatal("capacity not released")
	}
	go func() { n, _ := b.Accept(); next <- n }()
	b.Close()
	select {
	case n := <-next:
		if n != nil {
			n.Close()
			t.Fatal("accepted after close")
		}
	case <-time.After(time.Second):
		t.Fatal("close hung at capacity")
	}
}

func TestArchiveOmissionBeforePaginationAcrossMetadataAndProcessHistory(t *testing.T) {
	ids := []string{strings.Repeat("1", 32), strings.Repeat("2", 32), strings.Repeat("3", 32), strings.Repeat("4", 32)}
	var profiles []profiledb.Profile
	var observed []processes.Status
	for i, id := range ids {
		profiles = append(profiles, profiledb.Profile{ID: id, ProfileDraft: profiledb.ProfileDraft{Family: profiledb.Chromium, Version: "140.0.0.1"}, Revision: 2, Archived: i%2 == 0})
		observed = append(observed, processes.Status{ProfileID: id, State: processes.Exited})
	}
	s, e := FromStores(catalog{profiles: profiles}, func() []processes.Status { return observed })
	if e != nil {
		t.Fatal(e)
	}
	h := handler(s, time.Second)
	for _, route := range []string{"profiles", "processes"} {
		for i, want := range []string{ids[1], ids[3]} {
			w := invoke(h, request("GET", prefix+route+"?limit=1&offset="+string(rune('0'+i))))
			if w.Code != 200 || !strings.Contains(w.Body.String(), want) || strings.Contains(w.Body.String(), ids[0]) || strings.Contains(w.Body.String(), ids[2]) {
				t.Fatal(route, i, w.Code, w.Body.String())
			}
			if i == 0 && !strings.Contains(w.Body.String(), `"nextOffset":1`) || i == 1 && !strings.Contains(w.Body.String(), `"nextOffset":null`) {
				t.Fatal(route, i, w.Body.String())
			}
		}
		w := invoke(h, request("GET", prefix+route+"?offset=2"))
		if w.Code != 200 || w.Body.String() != `{"items":[],"nextOffset":null}` {
			t.Fatal(route, w.Code, w.Body.String())
		}
	}
	s, e = FromStores(catalog{err: errors.New("synthetic metadata failure")}, func() []processes.Status { return observed })
	if e != nil {
		t.Fatal(e)
	}
	w := invoke(handler(s, time.Second), request("GET", prefix+"processes"))
	if w.Code != 503 || w.Body.String() != `{"error":"metadata_unavailable"}` {
		t.Fatal(w.Code, w.Body.String())
	}
}
