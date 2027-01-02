package localapi

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
)

// Controller performs the operations the local API exposes for one running
// profile. Only the trusted app adapter implements it against the same
// supervisor the renderer uses; a nil controller keeps the API read-only.
// Nothing here accepts an executable path, a kernel flag or a page script.
type Controller interface {
	StartProfile(ctx context.Context, id string) error
	StopProfile(ctx context.Context, id string) error
	ListTabs(ctx context.Context, id string) ([]processes.Tab, error)
	OpenTab(ctx context.Context, id string, url string) (processes.Tab, error)
	CloseTab(ctx context.Context, id, target string) error
	ExportCookies(ctx context.Context, id string) ([]processes.Cookie, error)
	ImportCookies(ctx context.Context, id string, cookies []processes.Cookie) error
}

const (
	maxActionBody = 1 << 20
)

var (
	profileIDPattern = regexp.MustCompile(`^[0-9a-f]{32}$`)
	targetPattern    = regexp.MustCompile(`^[0-9A-Za-z-]{1,64}$`)
	ErrReadOnly      = errors.New("local API has no controller")
)

type action struct {
	id   string
	kind string
}

// matchAction parses /preview/v1/profiles/<id>/<kind>.
func matchAction(path string) (action, bool) {
	rest, ok := strings.CutPrefix(path, prefix+"profiles/")
	if !ok {
		return action{}, false
	}
	id, kind, ok := strings.Cut(rest, "/")
	if !ok || !profileIDPattern.MatchString(id) || kind == "" || strings.Count(kind, "/") > 1 {
		return action{}, false
	}
	switch kind {
	case "start", "stop", "tabs", "tabs/close", "cookies":
		return action{id: id, kind: kind}, true
	}
	return action{}, false
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func rejectAction(w http.ResponseWriter, status int, code string) {
	w.WriteHeader(status)
	_, _ = w.Write([]byte(`{"error":"` + code + `"}`))
}

// readBody decodes a small JSON object; a body is never stored or logged.
func readBody(r *http.Request, into any) bool {
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxActionBody+1))
	if err != nil || len(raw) > maxActionBody {
		return false
	}
	if len(raw) == 0 {
		return true
	}
	return json.Unmarshal(raw, into) == nil
}

// serveAction runs one operation on the controller.
func (a *apiHandler) serveAction(w http.ResponseWriter, r *http.Request, act action) {
	if a.controller == nil {
		rejectAction(w, http.StatusForbidden, "read_only")
		return
	}
	var (
		result any
		err    error
	)
	timeout := 30 * time.Second
	if act.kind == "start" || act.kind == "stop" {
		timeout = 60 * time.Second
	}
	ctx, cancel := context.WithTimeout(r.Context(), timeout)
	defer cancel()
	switch act.kind {
	case "start":
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", "POST")
			rejectAction(w, http.StatusMethodNotAllowed, "method_not_allowed")
			return
		}
		err = a.controller.StartProfile(ctx, act.id)
	case "stop":
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", "POST")
			rejectAction(w, http.StatusMethodNotAllowed, "method_not_allowed")
			return
		}
		err = a.controller.StopProfile(ctx, act.id)
	case "tabs":
		switch r.Method {
		case http.MethodGet:
			var tabs []processes.Tab
			tabs, err = a.controller.ListTabs(ctx, act.id)
			if err == nil {
				result = map[string]any{"items": tabs}
			}
		case http.MethodPost:
			var body struct {
				URL string `json:"url"`
			}
			if !readBody(r, &body) {
				rejectAction(w, http.StatusBadRequest, "invalid_body")
				return
			}
			var tab processes.Tab
			tab, err = a.controller.OpenTab(ctx, act.id, body.URL)
			if err == nil {
				result = tab
			}
		default:
			w.Header().Set("Allow", "GET, POST")
			rejectAction(w, http.StatusMethodNotAllowed, "method_not_allowed")
			return
		}
	case "tabs/close":
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", "POST")
			rejectAction(w, http.StatusMethodNotAllowed, "method_not_allowed")
			return
		}
		var body struct {
			Target string `json:"target"`
		}
		if !readBody(r, &body) || !targetPattern.MatchString(body.Target) {
			rejectAction(w, http.StatusBadRequest, "invalid_body")
			return
		}
		err = a.controller.CloseTab(ctx, act.id, body.Target)
	case "cookies":
		switch r.Method {
		case http.MethodGet:
			var cookies []processes.Cookie
			cookies, err = a.controller.ExportCookies(ctx, act.id)
			if err == nil {
				result = map[string]any{"items": cookies}
			}
		case http.MethodPut:
			var body struct {
				Cookies []processes.Cookie `json:"cookies"`
			}
			if r.ContentLength == 0 || !readBody(r, &body) || len(body.Cookies) == 0 {
				rejectAction(w, http.StatusBadRequest, "invalid_body")
				return
			}
			err = a.controller.ImportCookies(ctx, act.id, body.Cookies)
		default:
			w.Header().Set("Allow", "GET, PUT")
			rejectAction(w, http.StatusMethodNotAllowed, "method_not_allowed")
			return
		}
	}
	if err != nil {
		status := http.StatusBadRequest
		switch {
		case errors.Is(err, processes.ErrNoDevTools), errors.Is(err, processes.ErrBiDiSessionLost):
			status = http.StatusConflict
		case errors.Is(err, processes.ErrDevToolsTarget), errors.Is(err, processes.ErrInvalidLaunch):
			status = http.StatusBadRequest
		case errors.Is(err, processes.ErrBusy), errors.Is(err, processes.ErrHostResources):
			status = http.StatusTooManyRequests
		}
		rejectAction(w, status, "operation_failed")
		return
	}
	if result == nil {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	writeJSON(w, http.StatusOK, result)
}
