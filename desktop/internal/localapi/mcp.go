package localapi

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/automation"
	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
	"github.com/zhu748/OpenBrowser/desktop/internal/windowsync"
)

// ExtendedController is optionally implemented alongside Controller to expose
// dual-kernel navigation/eval, RPA tasks, and window sync status over both
// HTTP routes and the built-in loopback MCP JSON-RPC endpoint.
type ExtendedController interface {
	NavigateTab(ctx context.Context, id, target, url string) (processes.Tab, error)
	ReloadTab(ctx context.Context, id, target string) error
	EvalRead(ctx context.Context, id, target, expression string) (string, error)
	ListAutomationTasks(ctx context.Context) ([]automation.Task, error)
	RunAutomationTask(ctx context.Context, taskID string) ([]automation.Run, error)
	WindowSyncStatus(ctx context.Context) (windowsync.Status, error)
}

type mcpRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type mcpTool struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	InputSchema map[string]any `json:"inputSchema"`
}

func mcpToolsList(hasExtended bool) []mcpTool {
	tools := []mcpTool{
		{Name: "list_profiles", Description: "List local browser profiles (metadata only)", InputSchema: map[string]any{"type": "object", "properties": map[string]any{"offset": map[string]any{"type": "integer"}, "limit": map[string]any{"type": "integer"}}}},
		{Name: "list_groups", Description: "List local profile groups", InputSchema: map[string]any{"type": "object", "properties": map[string]any{"offset": map[string]any{"type": "integer"}, "limit": map[string]any{"type": "integer"}}}},
		{Name: "list_processes", Description: "List running and recent browser processes", InputSchema: map[string]any{"type": "object", "properties": map[string]any{}}},
		{Name: "start_profile", Description: "Start a browser profile by 32-hex ID", InputSchema: map[string]any{"type": "object", "required": []string{"id"}, "properties": map[string]any{"id": map[string]any{"type": "string"}}}},
		{Name: "stop_profile", Description: "Stop a running browser profile by ID", InputSchema: map[string]any{"type": "object", "required": []string{"id"}, "properties": map[string]any{"id": map[string]any{"type": "string"}}}},
		{Name: "list_tabs", Description: "List open tabs of a running profile", InputSchema: map[string]any{"type": "object", "required": []string{"id"}, "properties": map[string]any{"id": map[string]any{"type": "string"}}}},
		{Name: "open_tab", Description: "Open an http(s) URL in a new tab", InputSchema: map[string]any{"type": "object", "required": []string{"id", "url"}, "properties": map[string]any{"id": map[string]any{"type": "string"}, "url": map[string]any{"type": "string"}}}},
		{Name: "close_tab", Description: "Close a tab target of a running profile", InputSchema: map[string]any{"type": "object", "required": []string{"id", "target"}, "properties": map[string]any{"id": map[string]any{"type": "string"}, "target": map[string]any{"type": "string"}}}},
	}
	if hasExtended {
		tools = append(tools,
			mcpTool{Name: "navigate_tab", Description: "Navigate a tab (or primary tab) to an http(s) URL", InputSchema: map[string]any{"type": "object", "required": []string{"id", "url"}, "properties": map[string]any{"id": map[string]any{"type": "string"}, "target": map[string]any{"type": "string"}, "url": map[string]any{"type": "string"}}}},
			mcpTool{Name: "reload_tab", Description: "Reload a tab of a running profile", InputSchema: map[string]any{"type": "object", "required": []string{"id"}, "properties": map[string]any{"id": map[string]any{"type": "string"}, "target": map[string]any{"type": "string"}}}},
			mcpTool{Name: "eval_read", Description: "Evaluate a bounded read expression on a tab", InputSchema: map[string]any{"type": "object", "required": []string{"id", "expression"}, "properties": map[string]any{"id": map[string]any{"type": "string"}, "target": map[string]any{"type": "string"}, "expression": map[string]any{"type": "string"}}}},
			mcpTool{Name: "list_automation_tasks", Description: "List local RPA automation tasks", InputSchema: map[string]any{"type": "object", "properties": map[string]any{}}},
			mcpTool{Name: "run_automation_task", Description: "Start a local RPA automation task by ID", InputSchema: map[string]any{"type": "object", "required": []string{"taskId"}, "properties": map[string]any{"taskId": map[string]any{"type": "string"}}}},
			mcpTool{Name: "get_sync_status", Description: "Read current Window Synchronizer status", InputSchema: map[string]any{"type": "object", "properties": map[string]any{}}},
		)
	}
	return tools
}

func mcpReply(w http.ResponseWriter, id json.RawMessage, result any) {
	if len(id) == 0 {
		id = json.RawMessage("null")
	}
	writeJSON(w, http.StatusOK, map[string]any{"jsonrpc": "2.0", "id": id, "result": result})
}

func mcpError(w http.ResponseWriter, id json.RawMessage, code int, msg string) {
	if len(id) == 0 {
		id = json.RawMessage("null")
	}
	writeJSON(w, http.StatusOK, map[string]any{"jsonrpc": "2.0", "id": id, "error": map[string]any{"code": code, "message": msg}})
}

func (a *apiHandler) serveMCP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", "POST")
		rejectAction(w, http.StatusMethodNotAllowed, "method_not_allowed")
		return
	}
	if r.ContentLength > maxActionBody {
		w.Header().Set("Connection", "close")
		rejectAction(w, http.StatusRequestEntityTooLarge, "body_too_large")
		return
	}
	var req mcpRequest
	if !readBody(r, &req) || req.Method == "" {
		mcpError(w, nil, -32700, "invalid JSON-RPC request")
		return
	}
	ext, hasExt := a.controller.(ExtendedController)
	switch req.Method {
	case "initialize":
		mcpReply(w, req.ID, map[string]any{
			"protocolVersion": "2025-03-26",
			"capabilities":    map[string]any{"tools": map[string]any{}},
			"serverInfo":      map[string]any{"name": "openbrowser", "version": "1.0.0"},
		})
	case "notifications/initialized":
		w.WriteHeader(http.StatusAccepted)
	case "ping":
		mcpReply(w, req.ID, map[string]any{})
	case "tools/list":
		mcpReply(w, req.ID, map[string]any{"tools": mcpToolsList(hasExt)})
	case "tools/call":
		var params struct {
			Name      string         `json:"name"`
			Arguments map[string]any `json:"arguments"`
		}
		if err := json.Unmarshal(req.Params, &params); err != nil || params.Name == "" {
			mcpError(w, req.ID, -32602, "invalid tool call params")
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
		defer cancel()
		out, err := a.callMCPTool(ctx, params.Name, params.Arguments, ext, hasExt)
		if err != nil {
			mcpReply(w, req.ID, map[string]any{
				"isError": true,
				"content": []map[string]any{{"type": "text", "text": err.Error()}},
			})
			return
		}
		raw, _ := json.Marshal(out)
		mcpReply(w, req.ID, map[string]any{
			"content": []map[string]any{{"type": "text", "text": string(raw)}},
		})
	default:
		mcpError(w, req.ID, -32601, "method not found")
	}
}

func argString(m map[string]any, key string) string {
	if m == nil {
		return ""
	}
	s, _ := m[key].(string)
	return s
}

func argInt(m map[string]any, key string, fallback int) int {
	if m == nil {
		return fallback
	}
	v, ok := m[key].(float64)
	if !ok {
		return fallback
	}
	return int(v)
}

func (a *apiHandler) callMCPTool(ctx context.Context, name string, args map[string]any, ext ExtendedController, hasExt bool) (any, error) {
	switch name {
	case "list_profiles":
		return a.source.Profiles(ctx, max(0, argInt(args, "offset", 0)), min(maxLimit, max(1, argInt(args, "limit", 50))))
	case "list_groups":
		return a.source.Groups(ctx, max(0, argInt(args, "offset", 0)), min(maxLimit, max(1, argInt(args, "limit", 50))))
	case "list_processes":
		return a.source.Processes(ctx, 0, maxLimit)
	}
	if a.controller == nil {
		return nil, ErrReadOnly
	}
	switch name {
	case "start_profile":
		id := argString(args, "id")
		if !profileIDPattern.MatchString(id) {
			return nil, processes.ErrDevToolsTarget
		}
		return map[string]any{"ok": true}, a.controller.StartProfile(ctx, id)
	case "stop_profile":
		id := argString(args, "id")
		if !profileIDPattern.MatchString(id) {
			return nil, processes.ErrDevToolsTarget
		}
		return map[string]any{"ok": true}, a.controller.StopProfile(ctx, id)
	case "list_tabs":
		id := argString(args, "id")
		if !profileIDPattern.MatchString(id) {
			return nil, processes.ErrDevToolsTarget
		}
		return a.controller.ListTabs(ctx, id)
	case "open_tab":
		id := argString(args, "id")
		if !profileIDPattern.MatchString(id) {
			return nil, processes.ErrDevToolsTarget
		}
		return a.controller.OpenTab(ctx, id, argString(args, "url"))
	case "close_tab":
		id, tgt := argString(args, "id"), argString(args, "target")
		if !profileIDPattern.MatchString(id) || !targetPattern.MatchString(tgt) {
			return nil, processes.ErrDevToolsTarget
		}
		return map[string]any{"ok": true}, a.controller.CloseTab(ctx, id, tgt)
	}
	if !hasExt {
		return nil, ErrReadOnly
	}
	switch name {
	case "navigate_tab":
		id := argString(args, "id")
		if !profileIDPattern.MatchString(id) {
			return nil, processes.ErrDevToolsTarget
		}
		return ext.NavigateTab(ctx, id, argString(args, "target"), argString(args, "url"))
	case "reload_tab":
		id := argString(args, "id")
		if !profileIDPattern.MatchString(id) {
			return nil, processes.ErrDevToolsTarget
		}
		return map[string]any{"ok": true}, ext.ReloadTab(ctx, id, argString(args, "target"))
	case "eval_read":
		id := argString(args, "id")
		if !profileIDPattern.MatchString(id) {
			return nil, processes.ErrDevToolsTarget
		}
		val, err := ext.EvalRead(ctx, id, argString(args, "target"), argString(args, "expression"))
		return map[string]any{"value": val}, err
	case "list_automation_tasks":
		return ext.ListAutomationTasks(ctx)
	case "run_automation_task":
		return ext.RunAutomationTask(ctx, argString(args, "taskId"))
	case "get_sync_status":
		return ext.WindowSyncStatus(ctx)
	default:
		return nil, ErrReadOnly
	}
}
