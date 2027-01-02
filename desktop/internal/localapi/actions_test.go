package localapi

import (
	"context"
	"crypto/sha256"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
)

type fakeController struct {
	calls []string
	err   error
}

func (f *fakeController) record(name string, err error) error {
	f.calls = append(f.calls, name)
	if f.err != nil {
		return f.err
	}
	return err
}
func (f *fakeController) StartProfile(ctx context.Context, id string) error {
	return f.record("start "+id, nil)
}
func (f *fakeController) StopProfile(ctx context.Context, id string) error {
	return f.record("stop "+id, nil)
}
func (f *fakeController) ListTabs(ctx context.Context, id string) ([]processes.Tab, error) {
	return []processes.Tab{{ID: "t1", URL: "http://127.0.0.1/", Title: "loopback"}}, f.record("tabs "+id, nil)
}
func (f *fakeController) OpenTab(ctx context.Context, id, url string) (processes.Tab, error) {
	return processes.Tab{ID: "t2", URL: url}, f.record("open "+id+" "+url, nil)
}
func (f *fakeController) CloseTab(ctx context.Context, id, target string) error {
	return f.record("close "+id+" "+target, nil)
}
func (f *fakeController) ExportCookies(ctx context.Context, id string) ([]processes.Cookie, error) {
	return []processes.Cookie{{Name: "a", Value: "b", Domain: "127.0.0.1", Path: "/", Session: true}}, f.record("export "+id, nil)
}
func (f *fakeController) ImportCookies(ctx context.Context, id string, cookies []processes.Cookie) error {
	return f.record("import "+id, nil)
}

var id = strings.Repeat("a", 32)

func actionHandler(c Controller) http.Handler {
	h := &apiHandler{source: example(&testing.T{}), controller: c, authority: host, active: make(chan struct{}, 8)}
	h.setTokenDigest(sha256.Sum256([]byte(testToken)))
	return h.handler(time.Second)
}

// TestActionRoutes covers every operation, the read-only refusal without a
// controller, method rules, body limits and input validation.
func TestActionRoutes(t *testing.T) {
	f := &fakeController{}
	h := actionHandler(f)
	post := func(target, body string) *httptest.ResponseRecorder {
		r := request(http.MethodPost, target)
		if body != "" {
			r.Body = io.NopCloser(strings.NewReader(body))
			r.ContentLength = int64(len(body))
		}
		return invoke(h, r)
	}
	if w := post(prefix+"profiles/"+id+"/start", ""); w.Code != http.StatusNoContent {
		t.Fatalf("start: %d %s", w.Code, w.Body)
	}
	if w := post(prefix+"profiles/"+id+"/tabs", `{"url":"http://127.0.0.1/x"}`); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"t2"`) {
		t.Fatalf("open tab: %d %s", w.Code, w.Body)
	}
	if w := invoke(h, request(http.MethodGet, prefix+"profiles/"+id+"/tabs")); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "loopback") {
		t.Fatalf("list tabs: %d %s", w.Code, w.Body)
	}
	if w := post(prefix+"profiles/"+id+"/tabs/close", `{"target":"t2"}`); w.Code != http.StatusNoContent {
		t.Fatalf("close tab: %d %s", w.Code, w.Body)
	}
	if w := post(prefix+"profiles/"+id+"/tabs/close", `{"target":"../x"}`); w.Code != http.StatusBadRequest {
		t.Fatalf("invalid target accepted: %d", w.Code)
	}
	if w := invoke(h, request(http.MethodGet, prefix+"profiles/"+id+"/cookies")); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"a"`) {
		t.Fatalf("export cookies: %d %s", w.Code, w.Body)
	}
	put := request(http.MethodPut, prefix+"profiles/"+id+"/cookies")
	put.Body = io.NopCloser(strings.NewReader(`{"cookies":[{"name":"a","value":"b","domain":"127.0.0.1","path":"/"}]}`))
	put.ContentLength = 70
	if w := invoke(h, put); w.Code != http.StatusNoContent {
		t.Fatalf("import cookies: %d %s", w.Code, w.Body)
	}
	emptyPut := request(http.MethodPut, prefix+"profiles/"+id+"/cookies")
	emptyPut.ContentLength = 0
	if w := invoke(h, emptyPut); w.Code != http.StatusBadRequest {
		t.Fatalf("empty cookie body accepted: %d %s", w.Code, w.Body)
	}
	emptyArr := request(http.MethodPut, prefix+"profiles/"+id+"/cookies")
	emptyArr.Body = io.NopCloser(strings.NewReader(`{"cookies":[]}`))
	emptyArr.ContentLength = 14
	if w := invoke(h, emptyArr); w.Code != http.StatusBadRequest {
		t.Fatalf("empty cookies array accepted: %d %s", w.Code, w.Body)
	}
	if w := invoke(h, request(http.MethodDelete, prefix+"profiles/"+id+"/start")); w.Code != http.StatusMethodNotAllowed {
		t.Fatalf("method rule: %d", w.Code)
	}
	if w := invoke(h, request(http.MethodGet, prefix+"profiles/not-an-id/start")); w.Code != http.StatusNotFound {
		t.Fatalf("malformed id routed: %d", w.Code)
	}
	if w := invoke(h, request(http.MethodGet, prefix+"profiles/"+id+"/cookies/export")); w.Code != http.StatusNotFound {
		t.Fatalf("unknown action routed: %d", w.Code)
	}
	want := []string{"start " + id, "open " + id + " http://127.0.0.1/x", "tabs " + id, "close " + id + " t2", "export " + id, "import " + id}
	if strings.Join(f.calls, "|") != strings.Join(want, "|") {
		t.Fatalf("calls: %v", f.calls)
	}
	// Read-only: no controller means every operation is refused.
	ro := actionHandler(nil)
	if w := invoke(ro, request(http.MethodPost, prefix+"profiles/"+id+"/start")); w.Code != http.StatusForbidden {
		t.Fatalf("read-only start: %d", w.Code)
	}
	if w := invoke(ro, request(http.MethodGet, prefix+"status")); !strings.Contains(w.Body.String(), `"readOnly":true`) {
		t.Fatalf("status: %s", w.Body)
	}
	if w := invoke(h, request(http.MethodGet, prefix+"status")); !strings.Contains(w.Body.String(), `"readOnly":false`) {
		t.Fatalf("status with controller: %s", w.Body)
	}
	// Controller errors map to a refusal without details.
	busy := actionHandler(&fakeController{err: processes.ErrBusy})
	if w := invoke(busy, request(http.MethodPost, prefix+"profiles/"+id+"/stop")); w.Code != http.StatusTooManyRequests || strings.Contains(w.Body.String(), "profile") {
		t.Fatalf("busy mapping: %d %s", w.Code, w.Body)
	}
	lost := actionHandler(&fakeController{err: errors.Join(processes.ErrBiDiSessionLost, errors.New("detail"))})
	if w := invoke(lost, request(http.MethodGet, prefix+"profiles/"+id+"/tabs")); w.Code != http.StatusConflict || strings.Contains(w.Body.String(), "detail") {
		t.Fatalf("session lost mapping leaked: %d %s", w.Code, w.Body)
	}
}
