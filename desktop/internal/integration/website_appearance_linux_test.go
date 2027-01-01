//go:build linux && amd64

package integration_test

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
)

//go:embed website_appearance_gui.py
var appearanceGUI string

type appearanceValue struct {
	Dark  bool `json:"dark"`
	Light bool `json:"light"`
}
type appearanceServer struct {
	mu                    sync.Mutex
	host, page, challenge string
	navigated, done       bool
	result                chan appearanceValue
	server                *http.Server
}

func newAppearanceServer() (*appearanceServer, error) {
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	route, err := uaRandomToken()
	if err != nil {
		l.Close()
		return nil, err
	}
	challenge, err := uaRandomToken()
	if err != nil {
		l.Close()
		return nil, err
	}
	s := &appearanceServer{host: l.Addr().String(), page: "/appearance/" + route, challenge: challenge, result: make(chan appearanceValue, 1)}
	s.server = &http.Server{Handler: s, ReadHeaderTimeout: 3 * time.Second, ReadTimeout: 5 * time.Second, WriteTimeout: 5 * time.Second, IdleTimeout: 5 * time.Second, MaxHeaderBytes: 8192}
	go s.server.Serve(l)
	return s, nil
}

func decodeAppearance(r io.Reader, challenge string) (appearanceValue, error) {
	var value appearanceValue
	d := json.NewDecoder(r)
	tok, err := d.Token()
	invalid := errors.New("invalid appearance receipt")
	if err != nil || tok != json.Delim('{') {
		return value, invalid
	}
	seen := map[string]bool{}
	for d.More() {
		tok, err = d.Token()
		key, ok := tok.(string)
		if err != nil || !ok || seen[key] {
			return value, invalid
		}
		seen[key] = true
		switch key {
		case "challenge":
			var v string
			if d.Decode(&v) != nil || v != challenge {
				return value, invalid
			}
		case "dark":
			tok, err = d.Token()
			b, ok := tok.(bool)
			if err != nil || !ok {
				return value, invalid
			}
			value.Dark = b
		case "light":
			tok, err = d.Token()
			b, ok := tok.(bool)
			if err != nil || !ok {
				return value, invalid
			}
			value.Light = b
		default:
			return value, invalid
		}
	}
	tok, err = d.Token()
	if err != nil || tok != json.Delim('}') || len(seen) != 3 || value.Dark == value.Light {
		return value, invalid
	}
	if _, err = d.Token(); !errors.Is(err, io.EOF) {
		return value, invalid
	}
	return value, nil
}
func (s *appearanceServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store, max-age=0")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	origin := "http://" + s.host
	if err != nil || host != "127.0.0.1" || r.Host != s.host || r.URL.IsAbs() || r.URL.RawQuery != "" || r.URL.ForceQuery || r.URL.Fragment != "" || r.URL.RawPath != "" {
		http.Error(w, "invalid loopback request", 403)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if r.Method == http.MethodGet && r.URL.Path == s.page {
		origins := r.Header.Values("Origin")
		if len(origins) > 1 || len(origins) == 1 && origins[0] != origin || !uaAllowedFetch(r, "Sec-Fetch-Site", "none", "same-origin") || !uaAllowedFetch(r, "Sec-Fetch-Mode", "navigate") || !uaAllowedFetch(r, "Sec-Fetch-Dest", "document") {
			http.Error(w, "invalid navigation", 403)
			return
		}
		if s.navigated || s.done {
			http.Error(w, "inactive navigation", 409)
			return
		}
		s.navigated = true
		w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src 'nonce-"+s.challenge+"'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		// Only read the two ordinary CSS appearance media queries on our own local page.
		fmt.Fprintf(w, "<!doctype html><meta charset=utf-8><title>Local website appearance</title><script nonce=%q>fetch(%q,{method:'POST',mode:'same-origin',referrerPolicy:'strict-origin',redirect:'error',credentials:'omit',cache:'no-store',headers:{'Content-Type':'application/json'},body:JSON.stringify({challenge:%q,dark:matchMedia('(prefers-color-scheme: dark)').matches,light:matchMedia('(prefers-color-scheme: light)').matches})});</script>", s.challenge, s.page+"/receipt", s.challenge)
		return
	}
	if r.Method == http.MethodPost && r.URL.Path == s.page+"/receipt" {
		o, ok := uaSingleHeader(r, "Origin")
		content, ct := uaSingleHeader(r, "Content-Type")
		if !ok || o != origin || !ct || content != "application/json" || !uaAllowedFetch(r, "Sec-Fetch-Site", "same-origin") || !uaAllowedFetch(r, "Sec-Fetch-Mode", "same-origin", "cors") || !uaAllowedFetch(r, "Sec-Fetch-Dest", "empty") {
			http.Error(w, "invalid receipt", 403)
			return
		}
		if !s.navigated || s.done {
			http.Error(w, "inactive receipt", 409)
			return
		}
		body := http.MaxBytesReader(w, r.Body, 1024)
		defer body.Close()
		value, err := decodeAppearance(body, s.challenge)
		if err != nil {
			http.Error(w, "invalid receipt", 400)
			return
		}
		s.done = true
		s.result <- value
		w.WriteHeader(204)
		return
	}
	http.NotFound(w, r)
}

func appearanceAction(ctx context.Context, s *sharedNativeSession, label sharedLabel, expected processes.Status, mode string, args ...string) error {
	if err := s.Guard(ctx); err != nil {
		return err
	}
	actual, ok := s.Status(label)
	if !ok || !sharedRunning(actual) || !sharedSameInstance(expected, actual) {
		return errSharedLifecycle
	}
	if err := s.ActiveLease(label); err != nil {
		return err
	}
	deadline, cancel := context.WithTimeout(ctx, 50*time.Second)
	defer cancel()
	command := exec.CommandContext(deadline, "/usr/bin/python3", append([]string{"-c", appearanceGUI, strconv.Itoa(actual.PID), mode}, args...)...)
	// No raw GUI text, tree or paths emitted.
	if output, err := command.Output(); err != nil {
		code := strings.TrimSpace(string(output))
		switch code {
		case "exact_window_unavailable", "window_focus_unconfirmed", "website_appearance_disabled", "website_appearance_action_unconfirmed", "website_appearance_action_failed", "website_appearance_selection_unconfirmed", "website_appearance_ui_unconfirmed", "native_gui_unconfirmed":
			return errors.New(code)
		default:
			return errors.New("native_gui_unconfirmed")
		}
	}
	return nil
}
func appearanceObserve(ctx context.Context, s *sharedNativeSession, label sharedLabel, expected processes.Status) (appearanceValue, error) {
	page, err := newAppearanceServer()
	if err != nil {
		return appearanceValue{}, err
	}
	defer page.server.Close()
	if err = appearanceAction(ctx, s, label, expected, "page", "http://"+page.host+page.page); err != nil {
		return appearanceValue{}, err
	}
	wait, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	select {
	case value := <-page.result:
		return value, nil
	case <-wait.Done():
		return appearanceValue{}, errors.New("local website appearance receipt unconfirmed")
	}
}
func appearanceQuit(ctx context.Context, s *sharedNativeSession, label sharedLabel, expected processes.Status) error {
	if err := appearanceAction(ctx, s, label, expected, "quit"); err != nil {
		return err
	}
	wait, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	tick := time.NewTicker(200 * time.Millisecond)
	defer tick.Stop()
	for {
		actual, ok := s.Status(label)
		if ok && sharedExited(expected, actual) && actual.ExitCode == 0 {
			return s.StoppedLease(label)
		}
		select {
		case <-wait.Done():
			return errors.New("normal native quit unconfirmed")
		case <-tick.C:
		}
	}
}

func TestLiveWebsiteAppearance(t *testing.T) {
	if os.Getenv("OPENBROWSER_REAL_WEBSITE_APPEARANCE") != "1" {
		t.Skip("explicit ordinary website appearance opt-in")
	}
	if os.Getenv("OPENBROWSER_SHARED_GEN_RUNTIME") != "1" || os.Getenv("OPENBROWSER_SHARED_GEN_ALLOW_PINNED_BETA") != "1" || os.Getenv("OPENBROWSER_SHARED_GEN_PREPARE") != "" {
		t.Fatal("isolated runtime prerequisites unconfirmed")
	}
	root, reportDir, err := sharedWorkspace()
	if err != nil {
		t.Fatal(err)
	}
	identity, err := sharedBinaryIdentity()
	if err != nil {
		t.Fatal(err)
	}
	report := struct {
		Schema       string                     `json:"schema"`
		Status       string                     `json:"status"`
		Identity     sharedIdentity             `json:"identity"`
		Phases       []sharedPhase              `json:"phases"`
		Observations map[string]appearanceValue `json:"observations"`
		FailureCode  string                     `json:"failureCode,omitempty"`
	}{"ob-native-website-appearance-v1", "incomplete", identity, []sharedPhase{}, map[string]appearanceValue{}, ""}
	if err = writeSharedJSON(reportDir, "website-appearance.json", report, true); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	s := &sharedNativeSession{prepared: root, identity: identity}
	phase := func(name string, action func() error) bool {
		start := time.Now()
		e := action()
		report.Phases = append(report.Phases, sharedPhase{name, e == nil, time.Since(start).Milliseconds()})
		if e != nil && report.FailureCode == "" {
			switch e.Error() {
			case "exact_window_unavailable", "window_focus_unconfirmed", "website_appearance_disabled", "website_appearance_action_unconfirmed", "website_appearance_action_failed", "website_appearance_selection_unconfirmed", "website_appearance_ui_unconfirmed", "native_gui_unconfirmed", "local website appearance receipt unconfirmed", "requested website appearance not observed", "normal native quit unconfirmed":
				report.FailureCode = e.Error()
			default:
				report.FailureCode = "prerequisite_or_lifecycle_unconfirmed"
			}
		}
		if err := writeSharedJSON(reportDir, "website-appearance.json", report, false); err != nil {
			t.Error("write receipt failed")
			return false
		}
		if e != nil {
			t.Errorf("appearance phase %s unconfirmed", name)
			return false
		}
		return true
	}
	defer func() {
		cleanup, stop := context.WithTimeout(context.Background(), 25*time.Second)
		defer stop()
		phase("owned_shutdown", func() error { return s.Shutdown(cleanup) })
		phase("isolation_postflight", func() error { return s.Guard(cleanup) })
		phase("profile_store_closed", s.Close)
		if !t.Failed() {
			report.Status = "succeeded"
		}
		if err := writeSharedJSON(reportDir, "website-appearance.json", report, false); err != nil {
			t.Error("final receipt failed")
		}
	}()
	if !phase("artifact_isolation_and_profiles_verified", func() error { return s.Prepare(ctx) }) {
		return
	}
	var a, b processes.Status
	if !phase("start_a", func() error { var e error; a, e = s.Start(ctx, sharedA); return e }) || !phase("start_b", func() error { var e error; b, e = s.Start(ctx, sharedB); return errors.Join(e, sharedDistinct(a, b)) }) {
		return
	}
	observe := func(name string, label sharedLabel, st processes.Status, want *appearanceValue) bool {
		return phase(name, func() error {
			value, e := appearanceObserve(ctx, s, label, st)
			if e != nil {
				return e
			}
			report.Observations[name] = value
			if want != nil && value != *want {
				return errors.New("requested website appearance not observed")
			}
			return nil
		})
	}
	if !observe("peer_baseline", sharedB, b, nil) {
		return
	}
	peer := report.Observations["peer_baseline"]
	if !observe("a_baseline", sharedA, a, nil) {
		return
	}
	dark := appearanceValue{Dark: true}
	light := appearanceValue{Light: true}
	if !phase("a_native_dark_selection", func() error { return appearanceAction(ctx, s, sharedA, a, "dark") }) || !observe("a_dark", sharedA, a, &dark) || !observe("peer_after_dark", sharedB, b, &peer) {
		return
	}
	if !phase("a_native_quit_dark", func() error { return appearanceQuit(ctx, s, sharedA, a) }) || !phase("a_reopen_dark", func() error {
		old := a
		var e error
		a, e = s.Start(ctx, sharedA)
		if !a.StartedAt.After(old.StartedAt) {
			e = errors.Join(e, errSharedLifecycle)
		}
		return errors.Join(e, sharedDistinct(a, b))
	}) || !observe("a_dark_reopened", sharedA, a, &dark) {
		return
	}
	if !phase("a_native_light_selection", func() error { return appearanceAction(ctx, s, sharedA, a, "light") }) || !observe("a_light", sharedA, a, &light) || !observe("peer_after_light", sharedB, b, &peer) {
		return
	}
	if !phase("a_native_quit_light", func() error { return appearanceQuit(ctx, s, sharedA, a) }) || !phase("a_reopen_light", func() error {
		old := a
		var e error
		a, e = s.Start(ctx, sharedA)
		if !a.StartedAt.After(old.StartedAt) {
			e = errors.Join(e, errSharedLifecycle)
		}
		return errors.Join(e, sharedDistinct(a, b))
	}) || !observe("a_light_reopened", sharedA, a, &light) || !observe("peer_final", sharedB, b, &peer) {
		return
	}
	if !phase("a_native_quit_final", func() error { return appearanceQuit(ctx, s, sharedA, a) }) || !phase("b_native_quit_final", func() error { return appearanceQuit(ctx, s, sharedB, b) }) || !phase("kernel_tree_and_profile_pins_unchanged", func() error { return s.VerifyFinal(ctx) }) {
		return
	}
}

func TestWebsiteAppearanceReceiptContract(t *testing.T) {
	challenge := strings.Repeat("a", 48)
	for _, body := range []string{
		`{"challenge":"` + challenge + `","dark":true,"light":false}`,
		`{"challenge":"` + challenge + `","dark":false,"light":true}`,
	} {
		if _, err := decodeAppearance(strings.NewReader(body), challenge); err != nil {
			t.Fatalf("valid receipt rejected: %v", err)
		}
	}
	for _, body := range []string{
		`{"challenge":"wrong","dark":true,"light":false}`,
		`{"challenge":"` + challenge + `","dark":null,"light":true}`,
		`{"challenge":"` + challenge + `","dark":false,"light":false}`,
		`{"challenge":"` + challenge + `","dark":true,"dark":false,"light":true}`,
		`{"challenge":"` + challenge + `","dark":true,"light":false,"other":true}`,
		`{"challenge":"` + challenge + `","dark":true,"light":false}{}`,
	} {
		if _, err := decodeAppearance(strings.NewReader(body), challenge); err == nil {
			t.Fatal("invalid receipt accepted")
		}
	}
	s := &appearanceServer{host: "127.0.0.1:54321", page: "/appearance/" + strings.Repeat("b", 48), challenge: challenge, result: make(chan appearanceValue, 1)}
	request := func(method, path, origin, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Host = s.host
		r.RemoteAddr = "127.0.0.1:54322"
		if origin != "" {
			r.Header.Set("Origin", origin)
		}
		if method == http.MethodPost {
			r.Header.Set("Content-Type", "application/json")
		}
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		return w
	}
	body := `{"challenge":"` + challenge + `","dark":true,"light":false}`
	if w := request(http.MethodPost, s.page+"/receipt", "http://"+s.host, body); w.Code != 409 {
		t.Fatalf("receipt before navigation %d", w.Code)
	}
	if w := request(http.MethodGet, s.page, "", ""); w.Code != 200 || !strings.Contains(w.Header().Get("Content-Security-Policy"), "nonce-"+challenge) {
		t.Fatal("navigation/CSP not verified")
	}
	if w := request(http.MethodPost, s.page+"/receipt", "https://example.invalid", body); w.Code != 403 {
		t.Fatal("foreign origin accepted")
	}
	if w := request(http.MethodPost, s.page+"/receipt", "http://"+s.host, body); w.Code != 204 {
		t.Fatalf("valid receipt rejected %d", w.Code)
	}
	if value := <-s.result; value != (appearanceValue{Dark: true}) {
		t.Fatal("incorrect observation")
	}
	if w := request(http.MethodPost, s.page+"/receipt", "http://"+s.host, body); w.Code != 409 {
		t.Fatal("replay accepted")
	}
}
