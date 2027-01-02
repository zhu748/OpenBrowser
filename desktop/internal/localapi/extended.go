package localapi

import (
	"context"
	"net/http"
	"strings"
	"time"
)

func (a *apiHandler) serveExtended(w http.ResponseWriter, r *http.Request) bool {
	ext, hasExt := a.controller.(ExtendedController)
	path := r.URL.Path
	switch {
	case path == prefix+"automation/tasks":
		if !hasExt {
			rejectAction(w, http.StatusForbidden, "read_only")
			return true
		}
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", "GET")
			rejectAction(w, http.StatusMethodNotAllowed, "method_not_allowed")
			return true
		}
		ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
		defer cancel()
		tasks, err := ext.ListAutomationTasks(ctx)
		if err != nil {
			rejectAction(w, http.StatusInternalServerError, "operation_failed")
			return true
		}
		writeJSON(w, http.StatusOK, map[string]any{"items": tasks})
		return true
	case strings.HasPrefix(path, prefix+"automation/tasks/") && strings.HasSuffix(path, "/run"):
		if !hasExt {
			rejectAction(w, http.StatusForbidden, "read_only")
			return true
		}
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", "POST")
			rejectAction(w, http.StatusMethodNotAllowed, "method_not_allowed")
			return true
		}
		id := strings.TrimSuffix(strings.TrimPrefix(path, prefix+"automation/tasks/"), "/run")
		if id == "" || strings.Contains(id, "/") {
			rejectAction(w, http.StatusNotFound, "route_not_found")
			return true
		}
		ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
		defer cancel()
		runs, err := ext.RunAutomationTask(ctx, id)
		if err != nil {
			rejectAction(w, http.StatusBadRequest, "operation_failed")
			return true
		}
		writeJSON(w, http.StatusOK, map[string]any{"items": runs})
		return true
	case path == prefix+"sync/status":
		if !hasExt {
			rejectAction(w, http.StatusForbidden, "read_only")
			return true
		}
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", "GET")
			rejectAction(w, http.StatusMethodNotAllowed, "method_not_allowed")
			return true
		}
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()
		st, err := ext.WindowSyncStatus(ctx)
		if err != nil {
			rejectAction(w, http.StatusInternalServerError, "operation_failed")
			return true
		}
		writeJSON(w, http.StatusOK, st)
		return true
	}
	// Profile navigate / reload / eval routes
	rest, ok := strings.CutPrefix(path, prefix+"profiles/")
	if !ok {
		return false
	}
	id, kind, ok := strings.Cut(rest, "/")
	if !ok || !profileIDPattern.MatchString(id) {
		return false
	}
	if kind != "navigate" && kind != "reload" && kind != "eval" {
		return false
	}
	if !hasExt {
		rejectAction(w, http.StatusForbidden, "read_only")
		return true
	}
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", "POST")
		rejectAction(w, http.StatusMethodNotAllowed, "method_not_allowed")
		return true
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	switch kind {
	case "navigate":
		var body struct {
			Target string `json:"target"`
			URL    string `json:"url"`
		}
		if !readBody(r, &body) {
			rejectAction(w, http.StatusBadRequest, "invalid_body")
			return true
		}
		tab, err := ext.NavigateTab(ctx, id, body.Target, body.URL)
		if err != nil {
			rejectAction(w, http.StatusBadRequest, "operation_failed")
			return true
		}
		writeJSON(w, http.StatusOK, tab)
	case "reload":
		var body struct {
			Target string `json:"target"`
		}
		if !readBody(r, &body) {
			rejectAction(w, http.StatusBadRequest, "invalid_body")
			return true
		}
		if err := ext.ReloadTab(ctx, id, body.Target); err != nil {
			rejectAction(w, http.StatusBadRequest, "operation_failed")
			return true
		}
		w.WriteHeader(http.StatusNoContent)
	case "eval":
		var body struct {
			Target     string `json:"target"`
			Expression string `json:"expression"`
		}
		if !readBody(r, &body) || strings.TrimSpace(body.Expression) == "" {
			rejectAction(w, http.StatusBadRequest, "invalid_body")
			return true
		}
		val, err := ext.EvalRead(ctx, id, body.Target, body.Expression)
		if err != nil {
			rejectAction(w, http.StatusBadRequest, "operation_failed")
			return true
		}
		writeJSON(w, http.StatusOK, map[string]any{"value": val})
	}
	return true
}
