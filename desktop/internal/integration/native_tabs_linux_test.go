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
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
)

//go:embed native_tabs_gui.py
var tabsGUI string

var errTabs = errors.New("native tabs proof unconfirmed")

func tabsFailureCode(e error) string {
	if e == nil {
		return ""
	}
	switch e.Error() {
	case "native_tabs_unconfirmed", "tabs_exact_window_unconfirmed", "tabs_focus_unconfirmed",
		"tabs_accessibility_app_count", "tabs_accessibility_frame_count", "tabs_accessibility_tree_bounds",
		"tabs_accessibility_tablist_count", "tabs_accessibility_sibling_count", "tabs_accessibility_sibling_role",
		"tabs_accessibility_sibling_not_showing", "tabs_accessibility_selected_count", "tabs_accessibility_names_or_order",
		"tabs_accessibility_query_unconfirmed", "tabs_native_key_unconfirmed", "tabs_local_receipt_unconfirmed":
		return e.Error()
	default:
		return "tabs_lifecycle_or_fixture_unconfirmed"
	}
}

var tabXID = regexp.MustCompile("^[1-9][0-9]{0,15}$")

type tabRound struct{ route, title, challenge string }
type tabsFixture struct {
	mu                  sync.Mutex
	host                string
	rounds              [3]tabRound
	active              int
	navigated, received bool
	receipt             chan struct{}
	server              *http.Server
}

func newTabsFixture(host string) (*tabsFixture, error) {
	s := &tabsFixture{host: host, active: -1}
	a, e := uaRandomToken()
	if e != nil {
		return nil, e
	}
	b, e := uaRandomToken()
	if e != nil || a == b {
		return nil, errTabs
	}
	for i := range s.rounds {
		challenge, e := uaRandomToken()
		if e != nil {
			return nil, e
		}
		for _, r := range s.rounds[:i] {
			if r.challenge == challenge {
				return nil, errTabs
			}
		}
		route, title := "/tabs/a/"+a, "OpenBrowser synthetic tab A"
		if i == 1 {
			route, title = "/tabs/b/"+b, "OpenBrowser synthetic tab B"
		}
		s.rounds[i] = tabRound{route, title, challenge}
	}
	return s, nil
}
func startTabsFixture() (*tabsFixture, error) {
	l, e := net.Listen("tcp4", "127.0.0.1:0")
	if e != nil {
		return nil, e
	}
	s, e := newTabsFixture(l.Addr().String())
	if e != nil {
		l.Close()
		return nil, e
	}
	s.server = &http.Server{Handler: s, ReadHeaderTimeout: 3 * time.Second, ReadTimeout: 5 * time.Second, WriteTimeout: 5 * time.Second, IdleTimeout: 5 * time.Second, MaxHeaderBytes: 8192}
	go s.server.Serve(l)
	return s, nil
}
func (s *tabsFixture) arm(i int) (string, <-chan struct{}, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if i < 0 || i >= len(s.rounds) || i != s.active+1 || (i > 0 && !s.received) {
		return "", nil, errTabs
	}
	s.active = i
	s.navigated = false
	s.received = false
	s.receipt = make(chan struct{}, 1)
	return "http://" + s.host + s.rounds[i].route, s.receipt, nil
}
func validTabsReceipt(r io.Reader, challenge string) bool {
	d := json.NewDecoder(r)
	tok, e := d.Token()
	if e != nil || tok != json.Delim('{') {
		return false
	}
	key, e := d.Token()
	if e != nil || key != "challenge" {
		return false
	}
	val, e := d.Token()
	if e != nil || val != challenge {
		return false
	}
	end, e := d.Token()
	if e != nil || end != json.Delim('}') {
		return false
	}
	_, e = d.Token()
	return errors.Is(e, io.EOF)
}
func (s *tabsFixture) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store, max-age=0")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
	host, _, e := net.SplitHostPort(r.RemoteAddr)
	origin := "http://" + s.host
	if e != nil || host != "127.0.0.1" || r.Host != s.host || r.URL.IsAbs() || r.URL.RawQuery != "" || r.URL.ForceQuery || r.URL.Fragment != "" || r.URL.RawPath != "" {
		http.Error(w, "invalid loopback request", 403)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.active < 0 {
		http.Error(w, "inactive", 409)
		return
	}
	round := s.rounds[s.active]
	if r.Method == http.MethodGet && r.URL.Path == round.route {
		origins := r.Header.Values("Origin")
		if len(origins) > 1 || len(origins) == 1 && origins[0] != origin || !uaAllowedFetch(r, "Sec-Fetch-Site", "none", "same-origin") || !uaAllowedFetch(r, "Sec-Fetch-Mode", "navigate") || !uaAllowedFetch(r, "Sec-Fetch-Dest", "document") {
			http.Error(w, "invalid navigation", 403)
			return
		}
		if s.navigated || s.received {
			http.Error(w, "inactive navigation", 409)
			return
		}
		s.navigated = true
		w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src 'nonce-"+round.challenge+"'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		fmt.Fprintf(w, "<!doctype html><meta charset=utf-8><title>%s</title><p>%s</p><script nonce=%q>fetch(%q,{method:'POST',mode:'same-origin',referrerPolicy:'strict-origin',redirect:'error',credentials:'omit',cache:'no-store',headers:{'Content-Type':'application/json'},body:JSON.stringify({challenge:%q})});</script>", round.title, round.title, round.challenge, round.route+"/receipt", round.challenge)
		return
	}
	if r.Method == http.MethodPost && r.URL.Path == round.route+"/receipt" {
		o, ok := uaSingleHeader(r, "Origin")
		ct, valid := uaSingleHeader(r, "Content-Type")
		if !ok || o != origin || !valid || ct != "application/json" || !uaAllowedFetch(r, "Sec-Fetch-Site", "same-origin") || !uaAllowedFetch(r, "Sec-Fetch-Mode", "same-origin", "cors") || !uaAllowedFetch(r, "Sec-Fetch-Dest", "empty") {
			http.Error(w, "invalid receipt", 403)
			return
		}
		if !s.navigated || s.received {
			http.Error(w, "inactive receipt", 409)
			return
		}
		body := http.MaxBytesReader(w, r.Body, 1024)
		defer body.Close()
		if !validTabsReceipt(body, round.challenge) {
			http.Error(w, "invalid receipt", 400)
			return
		}
		s.received = true
		s.receipt <- struct{}{}
		w.WriteHeader(204)
		return
	}
	http.NotFound(w, r)
}

func tabsAction(ctx context.Context, s *sharedNativeSession, p *abnormalProof, st processes.Status, xid *string, mode string, args ...string) error {
	if e := p.confirm(ctx, s, st); e != nil {
		return e
	}
	run, cancel := context.WithTimeout(ctx, 55*time.Second)
	defer cancel()
	// Extract existing audited X11 window/focus helpers, without executing their CLI.
	helpers, _, ok := strings.Cut(appearanceGUI, "if __name__ == '__main__':")
	if !ok {
		return errTabs
	}
	out, e := exec.CommandContext(run, "/usr/bin/python3", append([]string{"-c", helpers + "\n" + tabsGUI, strconv.Itoa(st.PID), *xid, mode}, args...)...).Output()
	got := strings.TrimSpace(string(out))
	if e != nil {
		return errors.New(tabsFailureCode(errors.New(got)))
	}
	if !tabXID.MatchString(got) || (*xid != "" && got != *xid) {
		return errors.New("tabs_exact_window_unconfirmed")
	}
	*xid = got
	if mode == "quit" {
		return nil
	}
	return p.confirm(ctx, s, st)
}
func tabsWait(ctx context.Context, c <-chan struct{}) error {
	deadline, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	select {
	case <-c:
		return nil
	case <-deadline.Done():
		return errors.New("tabs_local_receipt_unconfirmed")
	}
}

func TestLiveNativeTabs(t *testing.T) {
	if !sharedShortModeSelected("TestLiveNativeTabs") {
		t.Skip("explicit fixed native tabs opt-in")
	}
	if os.Getenv("OPENBROWSER_SHARED_GEN_RUNTIME") != "1" || os.Getenv("OPENBROWSER_SHARED_GEN_ALLOW_PINNED_BETA") != "1" || os.Getenv("OPENBROWSER_SHARED_GEN_PREPARE") != "" || kernels.HostPlatform() != sharedPlatform {
		t.Fatal("isolated prerequisites unconfirmed")
	}
	root, reportDir, e := sharedWorkspace()
	if e != nil {
		t.Fatal("workspace unconfirmed")
	}
	identity, e := sharedBinaryIdentity()
	if e != nil {
		t.Fatal("identity unconfirmed")
	}
	report := struct {
		Schema          string         `json:"schema"`
		Status          string         `json:"status"`
		Identity        sharedIdentity `json:"identity"`
		ProfilesMaximum int            `json:"profilesMaximum"`
		Phases          []sharedPhase  `json:"phases"`
		FailureCode     string         `json:"failureCode,omitempty"`
	}{"ob-native-tabs-v2", "incomplete", identity, 1, []sharedPhase{}, ""}
	const filename = "native-tabs.json"
	if e = writeSharedJSON(reportDir, filename, report, true); e != nil {
		t.Fatal("receipt create failed")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Minute)
	defer cancel()
	s := &sharedNativeSession{prepared: root, identity: identity}
	phase := func(name string, action func() error) bool {
		start := time.Now()
		e := action()
		report.Phases = append(report.Phases, sharedPhase{name, e == nil, time.Since(start).Milliseconds()})
		if e != nil && report.FailureCode == "" {
			report.FailureCode = tabsFailureCode(e)
		}
		if e := writeSharedJSON(reportDir, filename, report, false); e != nil {
			t.Error("receipt write failed")
			return false
		}
		if e != nil {
			t.Errorf("native tabs phase %s unconfirmed (%s)", name, tabsFailureCode(e))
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
		if e := writeSharedJSON(reportDir, filename, report, false); e != nil {
			t.Error("final receipt write failed")
		}
	}()
	if !phase("single_profile_artifact_isolation_verified", func() error { return s.prepareProfiles(ctx, 1) }) {
		return
	}
	var st processes.Status
	if !phase("start_single_profile", func() error { var e error; st, e = s.Start(ctx, sharedA); return e }) {
		return
	}
	var p *abnormalProof
	if !phase("owned_birth_and_lease_verified", func() error { var e error; p, e = captureAbnormalProof(ctx, s, st); return e }) {
		return
	}
	defer p.close()
	var fixture *tabsFixture
	if !phase("loopback_fixture_bound", func() error { var e error; fixture, e = startTabsFixture(); return e }) {
		return
	}
	defer fixture.server.Close()
	xid := ""
	observe := func(i int, mode string) error {
		url, receipt, e := fixture.arm(i)
		if e != nil {
			return e
		}
		var args []string
		if i < 2 {
			args = []string{url}
		}
		if e = tabsAction(ctx, s, p, st, &xid, mode, args...); e != nil {
			return e
		}
		if e = tabsWait(ctx, receipt); e != nil {
			return e
		}
		return p.confirm(ctx, s, st)
	}
	if !phase("a_first_local_receipt", func() error { return observe(0, "first") }) ||
		!phase("a_selected_single_sibling", func() error { return tabsAction(ctx, s, p, st, &xid, "prove_a") }) ||
		!phase("native_new_tab_key_dispatched", func() error { return tabsAction(ctx, s, p, st, &xid, "new") }) ||
		!phase("new_tab_selected_sibling", func() error { return tabsAction(ctx, s, p, st, &xid, "prove_new") }) ||
		!phase("b_local_receipt", func() error { return observe(1, "second") }) ||
		!phase("b_selected_two_siblings", func() error { return tabsAction(ctx, s, p, st, &xid, "prove_b") }) ||
		!phase("two_sibling_tabs_b_selected_then_b_closed_a_selected", func() error { return tabsAction(ctx, s, p, st, &xid, "close") }) ||
		!phase("a_selected_reload_fresh_receipt", func() error { return observe(2, "reload") }) ||
		!phase("normal_native_quit", func() error {
			if e := tabsAction(ctx, s, p, st, &xid, "quit"); e != nil {
				return e
			}
			wait, stop := context.WithTimeout(ctx, 20*time.Second)
			defer stop()
			tick := time.NewTicker(200 * time.Millisecond)
			defer tick.Stop()
			for {
				actual, ok := s.Status(sharedA)
				if ok && sharedExited(st, actual) && actual.ExitCode == 0 && abnormalFDState(p.browserFD, true) && abnormalFDState(p.watchdogFD, true) {
					return s.StoppedLease(sharedA)
				}
				select {
				case <-wait.Done():
					return errTabs
				case <-tick.C:
				}
			}
		}) || !phase("immutable_tree_and_single_profile_unchanged", func() error { return s.verifySingleFinal(ctx) }) {
		return
	}
}

func TestNativeTabsFixtureContract(t *testing.T) {
	if tabsFailureCode(errors.New("tabs_accessibility_tablist_count")) != "tabs_accessibility_tablist_count" ||
		tabsFailureCode(errors.New("raw private path")) != "tabs_lifecycle_or_fixture_unconfirmed" {
		t.Fatal("fixed diagnostic allowlist failed")
	}
	s, e := newTabsFixture("127.0.0.1:54321")
	if e != nil {
		t.Fatal(e)
	}
	if s.rounds[0].route != s.rounds[2].route || s.rounds[0].route == s.rounds[1].route || s.rounds[0].challenge == s.rounds[2].challenge {
		t.Fatal("bad route or challenge")
	}
	req := func(method, path, origin, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Host = s.host
		r.RemoteAddr = "127.0.0.1:54322"
		if origin != "" {
			r.Header.Set("Origin", origin)
		}
		if method == "POST" {
			r.Header.Set("Content-Type", "application/json")
		}
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		return w
	}
	if _, _, e = s.arm(1); e == nil {
		t.Fatal("out of sequence armed")
	}
	for i, round := range s.rounds {
		_, c, e := s.arm(i)
		if e != nil {
			t.Fatal(e)
		}
		body := fmt.Sprintf("{\"challenge\":%q}", round.challenge)
		origin := "http://" + s.host
		if req("POST", round.route+"/receipt", origin, body).Code != 409 {
			t.Fatal("receipt before GET accepted")
		}
		if req("GET", round.route+"?bad=1", "", "").Code != 403 {
			t.Fatal("query accepted")
		}
		if req("GET", round.route, "", "").Code != 200 {
			t.Fatal("GET failed")
		}
		if req("GET", round.route, "", "").Code != 409 {
			t.Fatal("duplicate GET accepted")
		}
		if req("POST", round.route+"/receipt", "https://example.invalid", body).Code != 403 {
			t.Fatal("foreign origin accepted")
		}
		for _, bad := range []string{`{"challenge":"wrong"}`, body + "{}", `{"challenge":null}`, fmt.Sprintf("{\"challenge\":%q,\"challenge\":%q}", round.challenge, round.challenge)} {
			if req("POST", round.route+"/receipt", origin, bad).Code != 400 {
				t.Fatal("bad receipt accepted")
			}
		}
		if i == 2 && req("POST", round.route+"/receipt", origin, fmt.Sprintf("{\"challenge\":%q}", s.rounds[0].challenge)).Code != 400 {
			t.Fatal("old reload receipt accepted")
		}
		if req("POST", round.route+"/receipt", origin, body).Code != 204 {
			t.Fatal("receipt failed")
		}
		select {
		case <-c:
		default:
			t.Fatal("receipt absent")
		}
		if req("POST", round.route+"/receipt", origin, body).Code != 409 {
			t.Fatal("replay accepted")
		}
	}
}
