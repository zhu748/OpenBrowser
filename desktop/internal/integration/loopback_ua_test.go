package integration_test

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
)

// This test fixture never accepts a user-supplied URL, browser identity, or
// profile. It observes only the kernel's default UA on our owned loopback page.
type loopbackUAObservation struct {
	HTTPHash             string `json:"httpSha256"`
	HTTPBytes            int    `json:"httpBytes"`
	NavigatorHash        string `json:"navigatorSha256"`
	NavigatorBytes       int    `json:"navigatorBytes"`
	HTTPMatchesNavigator bool   `json:"httpMatchesNavigator"`
}

type loopbackUARound struct {
	challenge string
	httpUA    string
	result    chan loopbackUAObservation
	complete  bool
}

type loopbackUAServer struct {
	host, origin, pagePath, receiptPath string
	http                                *http.Server
	mu                                  sync.Mutex
	round                               *loopbackUARound
}

func uaRandomToken() (string, error) {
	var token [24]byte
	if _, err := rand.Read(token[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(token[:]), nil
}

func newLoopbackUAServer() (*loopbackUAServer, error) {
	token, err := uaRandomToken()
	if err != nil {
		return nil, err
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	host := listener.Addr().String()
	s := &loopbackUAServer{host: host, origin: "http://" + host, pagePath: "/ua/" + token, receiptPath: "/ua/" + token + "/receipt"}
	s.http = &http.Server{Handler: s, ReadHeaderTimeout: 3 * time.Second, ReadTimeout: 5 * time.Second, WriteTimeout: 5 * time.Second, IdleTimeout: 5 * time.Second, MaxHeaderBytes: 8192}
	go func() { _ = s.http.Serve(listener) }()
	return s, nil
}

func (s *loopbackUAServer) arm() (<-chan loopbackUAObservation, error) {
	challenge, err := uaRandomToken()
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.round != nil && !s.round.complete {
		return nil, errors.New("previous loopback UA receipt is incomplete")
	}
	s.round = &loopbackUARound{challenge: challenge, result: make(chan loopbackUAObservation, 1)}
	return s.round.result, nil
}

func uaPrintable(value string) bool {
	if len(value) < 1 || len(value) > 1024 {
		return false
	}
	for _, c := range []byte(value) {
		if c < 32 || c > 126 {
			return false
		}
	}
	return strings.TrimSpace(value) != ""
}

func uaSingleHeader(r *http.Request, key string) (string, bool) {
	values := r.Header.Values(key)
	if len(values) != 1 {
		return "", false
	}
	return values[0], true
}

func uaAllowedFetch(r *http.Request, key string, expected ...string) bool {
	values := r.Header.Values(key)
	if len(values) == 0 {
		return true
	} // optional native-browser metadata
	if len(values) != 1 {
		return false
	}
	for _, want := range expected {
		if values[0] == want {
			return true
		}
	}
	return false
}

func uaReceiptBody(r io.Reader) (challenge, ua string, err error) {
	// Strict object of exactly two string fields, no duplicate keys or
	// trailing data; json.Unmarshal into a struct alone accepts duplicates.
	d := json.NewDecoder(r)
	tok, err := d.Token()
	if err != nil || tok != json.Delim('{') {
		return "", "", errors.New("malformed UA receipt")
	}
	seen := map[string]bool{}
	for d.More() {
		key, e := d.Token()
		name, ok := key.(string)
		if e != nil || !ok || seen[name] || (name != "challenge" && name != "userAgent") {
			return "", "", errors.New("unexpected UA receipt field")
		}
		seen[name] = true
		var value string
		if e = d.Decode(&value); e != nil {
			return "", "", errors.New("malformed UA receipt value")
		}
		if name == "challenge" {
			challenge = value
		} else {
			ua = value
		}
	}
	end, e := d.Token()
	if e != nil || end != json.Delim('}') || len(seen) != 2 {
		return "", "", errors.New("incomplete UA receipt")
	}
	if _, e = d.Token(); !errors.Is(e, io.EOF) {
		return "", "", errors.New("trailing UA receipt data")
	}
	if len(challenge) != 48 || !uaPrintable(ua) {
		return "", "", errors.New("invalid UA receipt")
	}
	return challenge, ua, nil
}

func uaObservation(httpUA, navigatorUA string) loopbackUAObservation {
	h1, h2 := sha256.Sum256([]byte(httpUA)), sha256.Sum256([]byte(navigatorUA))
	return loopbackUAObservation{HTTPHash: hex.EncodeToString(h1[:]), HTTPBytes: len(httpUA), NavigatorHash: hex.EncodeToString(h2[:]), NavigatorBytes: len(navigatorUA), HTTPMatchesNavigator: httpUA == navigatorUA}
}

func (s *loopbackUAServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store, max-age=0")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil || host != "127.0.0.1" || r.Host != s.host || r.URL.IsAbs() || r.URL.RawQuery != "" || r.URL.ForceQuery || r.URL.Fragment != "" || r.URL.RawPath != "" {
		http.Error(w, "invalid loopback request", http.StatusForbidden)
		return
	}
	httpUA, ok := uaSingleHeader(r, "User-Agent")
	if !ok || !uaPrintable(httpUA) {
		http.Error(w, "invalid request receipt", http.StatusBadRequest)
		return
	}
	switch {
	case r.Method == http.MethodGet && r.URL.Path == s.pagePath:
		origins := r.Header.Values("Origin")
		if len(origins) > 1 || len(origins) == 1 && origins[0] != s.origin ||
			!uaAllowedFetch(r, "Sec-Fetch-Site", "none", "same-origin") ||
			!uaAllowedFetch(r, "Sec-Fetch-Mode", "navigate") ||
			!uaAllowedFetch(r, "Sec-Fetch-Dest", "document") {
			http.Error(w, "invalid navigation", http.StatusForbidden)
			return
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		round := s.round
		if round == nil || round.complete || round.httpUA != "" {
			http.Error(w, "inactive navigation", http.StatusConflict)
			return
		}
		round.httpUA = httpUA
		// All interpolated strings are locally generated hex/path literals;
		// the nonce also binds the only permitted inline script.
		w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src 'nonce-"+round.challenge+"'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = fmt.Fprintf(w, "<!doctype html><meta charset=utf-8><title>Local UA receipt</title><script nonce=%q>fetch(%q,{method:'POST',mode:'same-origin',credentials:'omit',cache:'no-store',headers:{'Content-Type':'application/json'},body:JSON.stringify({challenge:%q,userAgent:navigator.userAgent})});</script>", round.challenge, s.receiptPath, round.challenge)
	case r.Method == http.MethodPost && r.URL.Path == s.receiptPath:
		origin, hasOrigin := uaSingleHeader(r, "Origin")
		content, hasContent := uaSingleHeader(r, "Content-Type")
		if !hasOrigin || origin != s.origin || !hasContent || content != "application/json" ||
			!uaAllowedFetch(r, "Sec-Fetch-Site", "same-origin") ||
			!uaAllowedFetch(r, "Sec-Fetch-Mode", "same-origin", "cors") ||
			!uaAllowedFetch(r, "Sec-Fetch-Dest", "empty") {
			http.Error(w, "invalid receipt origin", http.StatusForbidden)
			return
		}
		body := http.MaxBytesReader(w, r.Body, 4096)
		defer body.Close()
		challenge, navigatorUA, err := uaReceiptBody(body)
		if err != nil {
			http.Error(w, "invalid receipt", http.StatusBadRequest)
			return
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		round := s.round
		if round == nil || round.complete || round.httpUA == "" || round.httpUA != httpUA || round.challenge != challenge {
			http.Error(w, "inactive or mismatched receipt", http.StatusConflict)
			return
		}
		round.complete = true
		round.result <- uaObservation(httpUA, navigatorUA)
		w.WriteHeader(http.StatusNoContent)
	default:
		http.NotFound(w, r)
	}
}

func seedLoopbackUAProfile(family processes.Family, dir string, s *loopbackUAServer) error {
	// Guard the fixture boundary as well as the HTTP handler: even an
	// incorrectly constructed test server cannot seed a non-local URL.
	if s == nil {
		return errors.New("missing UA loopback fixture")
	}
	host, port, err := net.SplitHostPort(s.host)
	n, portErr := strconv.Atoi(port)
	token := strings.TrimPrefix(s.pagePath, "/ua/")
	decoded, tokenErr := hex.DecodeString(token)
	if err != nil || host != "127.0.0.1" || portErr != nil || n < 1 || n > 65535 ||
		port != strconv.Itoa(n) || s.origin != "http://"+s.host || s.pagePath != "/ua/"+token ||
		len(decoded) != 24 || tokenErr != nil || token != strings.ToLower(token) ||
		s.receiptPath != s.pagePath+"/receipt" {
		return errors.New("UA startup fixture must be the generated loopback route")
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 0 {
		return errors.New("UA test requires a fresh empty profile")
	}
	url := s.origin + s.pagePath
	// Exactly the browser-native startup page is configured, not an
	// identity override, runtime injection, debug port or sandbox setting.
	switch family {
	case processes.Chromium:
		prefs := map[string]any{"session": map[string]any{"restore_on_startup": 4, "startup_urls": []string{url}}}
		data, err := json.Marshal(prefs)
		if err != nil {
			return err
		}
		sub := filepath.Join(dir, "Default")
		if err = os.Mkdir(sub, 0700); err != nil {
			return err
		}
		return os.WriteFile(filepath.Join(sub, "Preferences"), data, 0600)
	case processes.Firefox:
		return os.WriteFile(filepath.Join(dir, "user.js"), []byte(fmt.Sprintf("user_pref(\"browser.startup.homepage\", %q);\nuser_pref(\"browser.startup.page\", 1);\n", url)), 0600)
	default:
		return errors.New("unsupported UA test family")
	}
}

func runLoopbackDefaultUA(t *testing.T, ctx context.Context, manager *processes.Supervisor, family processes.Family, exe string, profilesRoot string) {
	t.Helper()
	if os.Getenv("OPENBROWSER_REAL_DEFAULT_UA") != "1" {
		t.Skip("opt-in real default UA observation")
	}
	s, err := newLoopbackUAServer()
	if err != nil {
		t.Fatal("could not bind private loopback UA server")
	}
	defer s.http.Close()
	dir, err := os.MkdirTemp(profilesRoot, "u-")
	if err != nil {
		t.Fatal("could not create isolated UA test profile")
	}
	original, err := os.Lstat(dir)
	if err != nil || !original.IsDir() {
		t.Fatal("UA profile directory unavailable")
	}
	if err = seedLoopbackUAProfile(family, dir, s); err != nil {
		t.Fatal("could not seed the isolated local startup page", err)
	}
	profileID := "loopback-default-ua-" + string(family)
	defer func() {
		if stato, known := manager.Status(profileID); known && (stato.State == processes.Running || stato.State == processes.Stopping || stato.CleanupUnconfirmed) {
			c, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			if e := manager.Stop(c, profileID); e != nil {
				t.Errorf("UA probe cleanup unconfirmed: %v", e)
			}
		}
	}()
	observations := make([]loopbackUAObservation, 0, 2)
	var previous time.Time
	for cycle := 0; cycle < 2; cycle++ {
		visible, e := os.Lstat(dir)
		if e != nil || !os.SameFile(original, visible) || !visible.IsDir() {
			t.Fatal("UA profile identity changed before launch")
		}
		receipt, e := s.arm()
		if e != nil {
			t.Fatal(e)
		}
		startCtx, startCancel := context.WithTimeout(ctx, 30*time.Second)
		state, e := manager.Start(startCtx, processes.LaunchSpec{ProfileID: profileID, Family: family, Executable: exe, DataDir: dir})
		startCancel()
		if e != nil {
			t.Fatalf("UA native launch %d failed: %v", cycle+1, e)
		}
		if state.State != processes.Running || !state.StartedAt.After(previous) {
			t.Fatal("UA probe start receipt was not a new owned process")
		}
		previous = state.StartedAt
		waitCtx, waitCancel := context.WithTimeout(ctx, 60*time.Second)
		var got loopbackUAObservation
		gotReceipt := false
		ticker := time.NewTicker(250 * time.Millisecond)
		for !gotReceipt {
			select {
			case got = <-receipt:
				gotReceipt = true
			case <-waitCtx.Done():
				ticker.Stop()
				waitCancel()
				t.Fatalf("UA browser %d did not produce both local HTTP and JavaScript receipts", cycle+1)
			case <-ticker.C:
				status, ok := manager.Status(profileID)
				if !ok || status.State != processes.Running || status.PID != state.PID || !status.StartedAt.Equal(state.StartedAt) {
					ticker.Stop()
					waitCancel()
					t.Fatal("UA probe owned browser exited before its receipt")
				}
			}
		}
		ticker.Stop()
		waitCancel()
		status, ok := manager.Status(profileID)
		if !ok || status.State != processes.Running || status.PID != state.PID || !status.StartedAt.Equal(state.StartedAt) {
			t.Fatal("UA receipt lacked a live owned browser")
		}
		stopCtx, stopCancel := context.WithTimeout(ctx, 20*time.Second)
		e = manager.Stop(stopCtx, profileID)
		stopCancel()
		if e != nil {
			t.Fatal("UA probe stop failed", e)
		}
		final, ok := manager.Status(profileID)
		if !ok || final.State != processes.Exited || final.CleanupUnconfirmed || !final.StartedAt.Equal(state.StartedAt) {
			t.Fatal("UA browser cleanup was not confirmed")
		}
		lease, e := processes.AcquireStoppedDataLease(profilesRoot, dir)
		if e != nil {
			t.Fatal("UA stopped-data lease unavailable")
		}
		if e = errors.Join(lease.Validate(), lease.Close()); e != nil {
			t.Fatal("UA stopped-data lease verification failed")
		}
		visible, e = os.Lstat(dir)
		if e != nil || !os.SameFile(original, visible) || !visible.IsDir() {
			t.Fatal("UA profile identity changed after cleanup")
		}
		observations = append(observations, got)
	}
	if observations[0] != observations[1] {
		t.Fatal("observed default HTTP or navigator UA changed after same-profile restart")
	}
	report := struct {
		Schema           string                  `json:"schema"`
		Family           processes.Family        `json:"family"`
		Mode             string                  `json:"mode"`
		Observations     []loopbackUAObservation `json:"observations"`
		CleanupConfirmed bool                    `json:"cleanupConfirmed"`
	}{"ob-loopback-default-ua-v1", family, "native-default-only", observations, true}
	raw, e := json.Marshal(report)
	if e != nil {
		t.Fatal(e)
	}
	t.Logf("loopback-default-ua-report %s", raw)
}
