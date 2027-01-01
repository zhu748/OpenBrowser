package integration_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
)

func fixtureUARequest(s *loopbackUAServer, method, path, body string) *http.Request {
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	r.Host = s.host
	r.RemoteAddr = "127.0.0.1:53042"
	r.Header.Set("User-Agent", "LocalBrowser/1.0")
	if method == http.MethodPost {
		r.Header.Set("Origin", s.origin)
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Sec-Fetch-Site", "same-origin")
		r.Header.Set("Sec-Fetch-Mode", "same-origin")
		r.Header.Set("Sec-Fetch-Dest", "empty")
	}
	return r
}

func fixtureUAResponse(s *loopbackUAServer, r *http.Request) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	return w
}

func fixtureUAJSON(challenge, ua string) string {
	b, _ := json.Marshal(map[string]string{"challenge": challenge, "userAgent": ua})
	return string(b)
}

func TestLoopbackDefaultUAReceiptProtocol(t *testing.T) {
	s := &loopbackUAServer{host: "127.0.0.1:12345", origin: "http://127.0.0.1:12345", pagePath: "/owned", receiptPath: "/owned/receipt"}
	round1, err := s.arm()
	if err != nil {
		t.Fatal(err)
	}
	firstChallenge := s.round.challenge
	if len(firstChallenge) != 48 {
		t.Fatal("challenge missing")
	}
	if _, err = s.arm(); err == nil {
		t.Fatal("an incomplete receipt can be replaced")
	}
	body := fixtureUAJSON(firstChallenge, "Navigator/1.0")
	if got := fixtureUAResponse(s, fixtureUARequest(s, http.MethodPost, s.receiptPath, body)).Code; got != http.StatusConflict {
		t.Fatal("POST before navigation", got)
	}
	for _, tc := range []struct {
		name   string
		mutate func(*http.Request)
		want   int
	}{
		{"foreign host", func(r *http.Request) { r.Host = "localhost:12345" }, http.StatusForbidden},
		{"remote client", func(r *http.Request) { r.RemoteAddr = "192.0.2.10:8765" }, http.StatusForbidden},
		{"query", func(r *http.Request) { r.URL.RawQuery = "x=1" }, http.StatusForbidden},
		{"encoded path", func(r *http.Request) { r.URL.RawPath = "/%6fwned" }, http.StatusForbidden},
		{"cross origin", func(r *http.Request) { r.Header.Set("Origin", "http://wrong.invalid") }, http.StatusForbidden},
		{"cross site", func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "cross-site") }, http.StatusForbidden},
		{"subresource", func(r *http.Request) { r.Header.Set("Sec-Fetch-Dest", "script") }, http.StatusForbidden},
		{"duplicate UA", func(r *http.Request) { r.Header.Add("User-Agent", "duplicate") }, http.StatusBadRequest},
		{"missing UA", func(r *http.Request) { r.Header.Del("User-Agent") }, http.StatusBadRequest},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := fixtureUARequest(s, http.MethodGet, s.pagePath, "")
			tc.mutate(r)
			if got := fixtureUAResponse(s, r).Code; got != tc.want {
				t.Fatalf("got %d want %d", got, tc.want)
			}
		})
	}
	page := fixtureUAResponse(s, fixtureUARequest(s, http.MethodGet, s.pagePath, ""))
	if page.Code != http.StatusOK || !strings.Contains(page.Header().Get("Content-Security-Policy"), "script-src 'nonce-"+firstChallenge+"'") ||
		!strings.Contains(page.Header().Get("Content-Security-Policy"), "default-src 'none'") ||
		!strings.Contains(page.Header().Get("Content-Security-Policy"), "connect-src 'self'") ||
		!strings.Contains(page.Body.String(), "navigator.userAgent") || !strings.Contains(page.Body.String(), s.receiptPath) ||
		!strings.Contains(page.Body.String(), "mode:'same-origin',referrerPolicy:'strict-origin',redirect:'error',credentials:'omit'") ||
		page.Header().Get("Referrer-Policy") != "no-referrer" ||
		page.Header().Get("Cache-Control") != "no-store, max-age=0" {
		t.Fatal("test page did not publish only its nonced, no-store same-origin receipt script")
	}
	for _, tc := range []struct {
		name   string
		body   string
		mutate func(*http.Request)
		want   int
	}{
		{"missing Origin", body, func(r *http.Request) { r.Header.Del("Origin") }, http.StatusForbidden},
		{"duplicate Origin", body, func(r *http.Request) { r.Header.Add("Origin", s.origin) }, http.StatusForbidden},
		{"foreign Origin", body, func(r *http.Request) { r.Header.Set("Origin", "http://wrong.invalid") }, http.StatusForbidden},
		{"null Origin", body, func(r *http.Request) { r.Header.Set("Origin", "null") }, http.StatusForbidden},
		{"unexpected fetch site", body, func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "cross-site") }, http.StatusForbidden},
		{"unexpected fetch mode", body, func(r *http.Request) { r.Header.Set("Sec-Fetch-Mode", "no-cors") }, http.StatusForbidden},
		{"unexpected fetch destination", body, func(r *http.Request) { r.Header.Set("Sec-Fetch-Dest", "image") }, http.StatusForbidden},
		{"non-JSON", body, func(r *http.Request) { r.Header.Set("Content-Type", "text/plain") }, http.StatusForbidden},
		{"duplicate JSON type", body, func(r *http.Request) { r.Header.Add("Content-Type", "application/json") }, http.StatusForbidden},
		{"different UA header", body, func(r *http.Request) { r.Header.Set("User-Agent", "Different/1.0") }, http.StatusConflict},
		{"wrong challenge", fixtureUAJSON(strings.Repeat("9", 48), "Navigator/1.0"), nil, http.StatusConflict},
		{"empty navigator", fixtureUAJSON(firstChallenge, " "), nil, http.StatusBadRequest},
		{"malformed JSON", "{", nil, http.StatusBadRequest},
		{"duplicate challenge", `{"challenge":"1","challenge":"2","userAgent":"a"}`, nil, http.StatusBadRequest},
		{"oversized valid prefix", body + strings.Repeat(" ", 5000), nil, http.StatusBadRequest},
		{"unexpected field", strings.TrimSuffix(body, "}") + ",\"extra\":1}", nil, http.StatusBadRequest},
		{"trailing object", body + " {}", nil, http.StatusBadRequest},
		{"nonprintable navigator", fixtureUAJSON(firstChallenge, "evil\nheader"), nil, http.StatusBadRequest},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := fixtureUARequest(s, http.MethodPost, s.receiptPath, tc.body)
			if tc.mutate != nil {
				tc.mutate(r)
			}
			if got := fixtureUAResponse(s, r).Code; got != tc.want {
				t.Fatalf("got %d want %d", got, tc.want)
			}
			select {
			case <-round1:
				t.Fatal("invalid request produced successful receipt")
			default:
			}
		})
	}
	if got := fixtureUAResponse(s, fixtureUARequest(s, http.MethodPost, s.receiptPath, body)).Code; got != http.StatusNoContent {
		t.Fatal("valid receipt rejected", got)
	}
	select {
	case got := <-round1:
		want := uaObservation("LocalBrowser/1.0", "Navigator/1.0")
		if got != want || got.HTTPMatchesNavigator {
			t.Fatal("actual readback receipt fields lost")
		}
	default:
		t.Fatal("no receipt produced")
	}
	if got := fixtureUAResponse(s, fixtureUARequest(s, http.MethodPost, s.receiptPath, body)).Code; got != http.StatusConflict {
		t.Fatal("duplicate receipt accepted", got)
	}
	wantFirst := loopbackUAPhaseCounts{GetSeen: 10, PostSeen: 21, NavigationAccepted: 1, ReceiptAccepted: 1, RejectedRequestShape: 4, RejectedUAHeader: 2, RejectedNavigationMeta: 3, RejectedReceiptMeta: 9, RejectedReceiptOriginCount: 2, RejectedReceiptOriginMismatch: 2, RejectedReceiptContentType: 2, RejectedReceiptFetchMeta: 3, RejectedReceiptBody: 7, RejectedReceiptState: 2, RejectedReceiptUAHeaderMismatch: 1, RejectedReceiptChallengeMismatch: 1}
	if got := s.diagnosticSnapshot(); got != wantFirst {
		t.Fatal("unexpected first-round phase counts", got)
	}
	round2, err := s.arm()
	if err != nil {
		t.Fatal(err)
	}
	if got := s.diagnosticSnapshot(); got != (loopbackUAPhaseCounts{}) {
		t.Fatal("diagnostics persisted into next round", got)
	}
	if s.round.challenge == firstChallenge {
		t.Fatal("restart challenge reused")
	}
	if got := fixtureUAResponse(s, fixtureUARequest(s, http.MethodGet, s.pagePath, "")).Code; got != http.StatusOK {
		t.Fatal("restart navigation", got)
	}
	if got := fixtureUAResponse(s, fixtureUARequest(s, http.MethodPost, s.receiptPath, body)).Code; got != http.StatusConflict {
		t.Fatal("stale first-round receipt accepted", got)
	}
	if got := fixtureUAResponse(s, fixtureUARequest(s, http.MethodPost, s.receiptPath, fixtureUAJSON(s.round.challenge, "Navigator/1.0"))).Code; got != http.StatusNoContent {
		t.Fatal("restart receipt rejected", got)
	}
	select {
	case got := <-round2:
		if got != uaObservation("LocalBrowser/1.0", "Navigator/1.0") {
			t.Fatal("restart receipt fields wrong")
		}
	default:
		t.Fatal("restart receipt missing")
	}
	if got := s.diagnosticSnapshot(); got != (loopbackUAPhaseCounts{GetSeen: 1, PostSeen: 2, NavigationAccepted: 1, ReceiptAccepted: 1, RejectedReceiptChallengeMismatch: 1}) {
		t.Fatal("unexpected second-round phase counts", got)
	}
}

func TestLoopbackDefaultUADiagnosticsBoundedAndNoRequestData(t *testing.T) {
	s := &loopbackUAServer{host: "127.0.0.1:12345", origin: "http://127.0.0.1:12345", pagePath: "/fixture", receiptPath: "/fixture/receipt"}
	if _, err := s.arm(); err != nil {
		t.Fatal(err)
	}
	secret := "PRIVATE_SYNTHETIC_REQUEST_SENTINEL"
	// Unknown method, route and UA contents must never enter the fixed
	// counters even when numerous concurrent requests hit the fixture.
	var group sync.WaitGroup
	for range 10 {
		group.Add(1)
		go func() {
			defer group.Done()
			for range 120 {
				r := fixtureUARequest(s, secret, "/"+secret, "")
				r.Header.Set("User-Agent", secret)
				if got := fixtureUAResponse(s, r).Code; got != http.StatusNotFound {
					t.Error("unexpected route response", got)
				}
				_ = s.diagnosticSnapshot()
			}
		}()
	}
	group.Wait()
	got := s.diagnosticSnapshot()
	if got != (loopbackUAPhaseCounts{OtherMethodSeen: loopbackDiagnosticLimit, RejectedOtherRoute: loopbackDiagnosticLimit}) {
		t.Fatal("diagnostic count failed saturation", got)
	}
	b, err := json.Marshal(got)
	if err != nil || len(b) > 1024 || strings.Contains(string(b), secret) || strings.Contains(string(b), s.host) || strings.Contains(string(b), s.pagePath) {
		t.Fatal("diagnostic serialization was not bounded and sanitized", err)
	}
}

func TestLoopbackDefaultUASeedProfile(t *testing.T) {
	s := &loopbackUAServer{host: "127.0.0.1:12345", origin: "http://127.0.0.1:12345", pagePath: "/ua/" + strings.Repeat("a", 48)}
	s.receiptPath = s.pagePath + "/receipt"
	wrong := &loopbackUAServer{host: s.host, origin: "https://example.invalid", pagePath: s.pagePath, receiptPath: s.receiptPath}
	empty := t.TempDir()
	if err := seedLoopbackUAProfile(processes.Chromium, empty, wrong); err == nil {
		t.Fatal("non-loopback fixture was accepted")
	}
	if files, err := os.ReadDir(empty); err != nil || len(files) != 0 {
		t.Fatal("rejected fixture modified profile")
	}
	chrome := t.TempDir()
	if err := seedLoopbackUAProfile(processes.Chromium, chrome, s); err != nil {
		t.Fatal(err)
	}
	content, err := os.ReadFile(filepath.Join(chrome, "Default", "Preferences"))
	if err != nil {
		t.Fatal(err)
	}
	var prefs map[string]map[string]any
	if err = json.Unmarshal(content, &prefs); err != nil {
		t.Fatal(err)
	}
	session := prefs["session"]
	urls, ok := session["startup_urls"].([]any)
	if len(prefs) != 1 || len(session) != 2 || session["restore_on_startup"] != float64(4) || !ok || len(urls) != 1 || urls[0] != s.origin+s.pagePath {
		t.Fatal("Chromium fixture changed more than the loopback startup page")
	}
	if err = seedLoopbackUAProfile(processes.Chromium, chrome, s); err == nil {
		t.Fatal("existing profile reseeded")
	}
	firefox := t.TempDir()
	if err = seedLoopbackUAProfile(processes.Firefox, firefox, s); err != nil {
		t.Fatal(err)
	}
	content, err = os.ReadFile(filepath.Join(firefox, "user.js"))
	if err != nil {
		t.Fatal(err)
	}
	expected := "user_pref(\"browser.startup.homepage\", \"" + s.origin + s.pagePath + "\");\nuser_pref(\"browser.startup.page\", 1);\n"
	if string(content) != expected {
		t.Fatal("Firefox fixture wrote non-startup settings")
	}
	if err = seedLoopbackUAProfile(processes.Firefox, firefox, s); err == nil {
		t.Fatal("existing profile reseeded")
	}
}
