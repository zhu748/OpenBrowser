package processes

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/gorilla/websocket"
)

const (
	maxEvalExpressionBytes = 8 * 1024
	maxEvalResultBytes     = 64 * 1024
	maxSelectorBytes       = 1024
	maxTypeTextBytes       = 16 * 1024
)

var (
	ErrElementNotFound = errors.New("element not found")
	ErrInvalidInput    = errors.New("invalid automation input")
)

// callTarget performs one page-level DevTools command over the target's
// loopback WebSocket endpoint. Only 127.0.0.1 endpoints matching this client's
// port are ever dialed.
func (c DevToolsClient) callTarget(ctx context.Context, targetID, method string, params any, out any) error {
	if targetID == "" || len(targetID) > 128 || strings.ContainsAny(targetID, "/?#\r\n ") {
		return ErrDevToolsTarget
	}
	body, err := c.get(ctx, "/json/list")
	if err != nil {
		return err
	}
	var rows []struct {
		ID   string `json:"id"`
		Type string `json:"type"`
		WS   string `json:"webSocketDebuggerUrl"`
	}
	if err := json.Unmarshal(body, &rows); err != nil {
		return ErrDevToolsProtocol
	}
	var wsURL string
	for _, r := range rows {
		if r.ID == targetID && r.Type == "page" {
			wsURL = r.WS
			break
		}
	}
	if wsURL == "" {
		return ErrDevToolsTarget
	}
	u, err := url.Parse(wsURL)
	if err != nil || u.Scheme != "ws" || u.Host != "127.0.0.1:"+strconv.Itoa(c.port) {
		return ErrDevToolsProtocol
	}
	dialer := websocket.Dialer{Proxy: nil, HandshakeTimeout: 5 * time.Second}
	conn, _, err := dialer.DialContext(ctx, wsURL, nil)
	if err != nil {
		return err
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	if dl, ok := ctx.Deadline(); ok {
		_ = conn.SetWriteDeadline(dl)
		_ = conn.SetReadDeadline(dl)
	}
	payload, err := json.Marshal(map[string]any{"id": 1, "method": method, "params": params})
	if err != nil {
		return err
	}
	if err := conn.WriteMessage(websocket.TextMessage, payload); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return err
	}
	conn.SetReadLimit(maxCookieMessage)
	for {
		var reply struct {
			ID    int `json:"id"`
			Error *struct {
				Message string `json:"message"`
			} `json:"error"`
			Result json.RawMessage `json:"result"`
		}
		if err := conn.ReadJSON(&reply); err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return err
		}
		if reply.ID != 1 {
			continue
		}
		if reply.Error != nil {
			return fmt.Errorf("%w: %s: %s", ErrDevToolsProtocol, method, reply.Error.Message)
		}
		if out == nil {
			return nil
		}
		return json.Unmarshal(reply.Result, out)
	}
}

func (s *Supervisor) resolveTargetID(ctx context.Context, profileID, targetID string) (string, error) {
	if targetID != "" {
		if len(targetID) > 128 || strings.ContainsAny(targetID, "/?#\r\n ") {
			return "", ErrDevToolsTarget
		}
		return targetID, nil
	}
	tabs, err := s.ListTabs(ctx, profileID)
	if err != nil {
		return "", err
	}
	if len(tabs) == 0 {
		return "", ErrDevToolsTarget
	}
	// Prefer the first http(s) page target if present.
	for _, t := range tabs {
		if httpURL(t.URL) {
			return t.ID, nil
		}
	}
	return tabs[0].ID, nil
}

// NavigateTab navigates a tab (or the primary tab when targetID is empty) to
// an absolute http(s) URL on either Chromium CDP or Firefox-family BiDi.
func (s *Supervisor) NavigateTab(ctx context.Context, profileID, targetID, rawURL string) (Tab, error) {
	u, err := url.Parse(rawURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return Tab{}, ErrDevToolsTarget
	}
	tid, err := s.resolveTargetID(ctx, profileID, targetID)
	if err != nil {
		return Tab{}, err
	}
	if s.isBiDi(profileID) {
		if !validBiDiContext(tid) {
			return Tab{}, ErrDevToolsTarget
		}
		var tab Tab
		err := s.withBiDi(ctx, profileID, func(ctx context.Context, c *biDiHandle) error {
			var nav struct {
				URL string `json:"url"`
			}
			if e := c.call(ctx, "browsingContext.navigate", map[string]any{"context": tid, "url": u.String(), "wait": "interactive"}, &nav); e != nil {
				return e
			}
			tab = Tab{ID: tid, URL: nav.URL}
			if tab.URL == "" {
				tab.URL = u.String()
			}
			if title, e := biDiEvalString(ctx, c, tid, "document.title"); e == nil {
				tab.Title = title
			}
			return nil
		})
		return tab, err
	}
	c, err := s.devToolsClient(profileID)
	if err != nil {
		return Tab{}, err
	}
	var nav struct {
		ErrorText string `json:"errorText"`
	}
	if err := c.callTarget(ctx, tid, "Page.navigate", map[string]any{"url": u.String()}, &nav); err != nil {
		return Tab{}, err
	}
	if nav.ErrorText != "" {
		return Tab{}, fmt.Errorf("%w: navigate: %s", ErrDevToolsProtocol, nav.ErrorText)
	}
	tab := Tab{ID: tid, URL: u.String()}
	if title, err := c.evalString(ctx, tid, "document.title"); err == nil {
		tab.Title = title
	}
	return tab, nil
}

// ReloadTab reloads a tab (or primary tab when targetID is empty).
func (s *Supervisor) ReloadTab(ctx context.Context, profileID, targetID string) error {
	tid, err := s.resolveTargetID(ctx, profileID, targetID)
	if err != nil {
		return err
	}
	if s.isBiDi(profileID) {
		if !validBiDiContext(tid) {
			return ErrDevToolsTarget
		}
		return s.withBiDi(ctx, profileID, func(ctx context.Context, c *biDiHandle) error {
			return c.call(ctx, "browsingContext.reload", map[string]any{"context": tid, "wait": "interactive"}, nil)
		})
	}
	c, err := s.devToolsClient(profileID)
	if err != nil {
		return err
	}
	return c.callTarget(ctx, tid, "Page.reload", map[string]any{}, nil)
}

func truncateUTF8(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	return s[:maxBytes]
}

func (c DevToolsClient) evalJSON(ctx context.Context, targetID, expr string) (json.RawMessage, error) {
	var res struct {
		ExceptionDetails *struct {
			Text string `json:"text"`
		} `json:"exceptionDetails"`
		Result struct {
			Type  string          `json:"type"`
			Value json.RawMessage `json:"value"`
		} `json:"result"`
	}
	if err := c.callTarget(ctx, targetID, "Runtime.evaluate", map[string]any{
		"expression":    expr,
		"returnByValue": true,
		"awaitPromise":  true,
	}, &res); err != nil {
		return nil, err
	}
	if res.ExceptionDetails != nil {
		return nil, fmt.Errorf("%w: script exception: %s", ErrDevToolsProtocol, res.ExceptionDetails.Text)
	}
	if res.Result.Type == "undefined" || len(res.Result.Value) == 0 {
		return json.RawMessage("null"), nil
	}
	return res.Result.Value, nil
}

func (c DevToolsClient) evalString(ctx context.Context, targetID, expr string) (string, error) {
	raw, err := c.evalJSON(ctx, targetID, expr)
	if err != nil {
		return "", err
	}
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		return truncateUTF8(s, maxEvalResultBytes), nil
	}
	return truncateUTF8(string(raw), maxEvalResultBytes), nil
}

func biDiEvalJSON(ctx context.Context, c *biDiHandle, contextID, expr string) (json.RawMessage, error) {
	var res struct {
		Type             string `json:"type"`
		ExceptionDetails *struct {
			Text string `json:"text"`
		} `json:"exceptionDetails"`
		Result struct {
			Type  string          `json:"type"`
			Value json.RawMessage `json:"value"`
		} `json:"result"`
	}
	if err := c.call(ctx, "script.evaluate", map[string]any{
		"expression":   expr,
		"target":       map[string]any{"context": contextID},
		"awaitPromise": true,
	}, &res); err != nil {
		return nil, err
	}
	if res.Type == "exception" || res.ExceptionDetails != nil {
		msg := "script exception"
		if res.ExceptionDetails != nil && res.ExceptionDetails.Text != "" {
			msg = res.ExceptionDetails.Text
		}
		return nil, fmt.Errorf("%w: %s", ErrBiDiProtocol, msg)
	}
	if res.Result.Type == "undefined" || len(res.Result.Value) == 0 {
		return json.RawMessage("null"), nil
	}
	return res.Result.Value, nil
}

func biDiEvalString(ctx context.Context, c *biDiHandle, contextID, expr string) (string, error) {
	raw, err := biDiEvalJSON(ctx, c, contextID, expr)
	if err != nil {
		return "", err
	}
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		return truncateUTF8(s, maxEvalResultBytes), nil
	}
	return truncateUTF8(string(raw), maxEvalResultBytes), nil
}

// EvalRead evaluates a bounded read expression in a tab and returns its result
// formatted as a UTF-8 string (capped at 64 KiB).
func (s *Supervisor) EvalRead(ctx context.Context, profileID, targetID, expr string) (string, error) {
	expr = strings.TrimSpace(expr)
	if expr == "" || len(expr) > maxEvalExpressionBytes {
		return "", ErrInvalidInput
	}
	tid, err := s.resolveTargetID(ctx, profileID, targetID)
	if err != nil {
		return "", err
	}
	if s.isBiDi(profileID) {
		if !validBiDiContext(tid) {
			return "", ErrDevToolsTarget
		}
		var out string
		err := s.withBiDi(ctx, profileID, func(ctx context.Context, c *biDiHandle) error {
			var e error
			out, e = biDiEvalString(ctx, c, tid, expr)
			return e
		})
		return out, err
	}
	c, err := s.devToolsClient(profileID)
	if err != nil {
		return "", err
	}
	return c.evalString(ctx, tid, expr)
}

func clickScript(selector string) (string, error) {
	b, err := json.Marshal(selector)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf(`(()=>{const el=document.querySelector(%s);if(!el)return false;el.scrollIntoView({block:'center',inline:'nearest'});el.click();return true;})()`, string(b)), nil
}

// ClickSelector clicks the first DOM element matching selector inside the tab.
func (s *Supervisor) ClickSelector(ctx context.Context, profileID, targetID, selector string) error {
	selector = strings.TrimSpace(selector)
	if selector == "" || len(selector) > maxSelectorBytes {
		return ErrInvalidInput
	}
	expr, err := clickScript(selector)
	if err != nil {
		return err
	}
	raw, err := s.evalRaw(ctx, profileID, targetID, expr)
	if err != nil {
		return err
	}
	var ok bool
	if err := json.Unmarshal(raw, &ok); err != nil || !ok {
		return ErrElementNotFound
	}
	return nil
}

func typeScript(selector, text string) (string, error) {
	selB, err := json.Marshal(selector)
	if err != nil {
		return "", err
	}
	txtB, err := json.Marshal(text)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf(`(()=>{const sel=%s;const val=%s;const el=sel?document.querySelector(sel):document.activeElement;if(!el)return false;if(typeof el.focus==='function')el.focus();if('value' in el && (el.tagName==='INPUT'||el.tagName==='TEXTAREA'||el.tagName==='SELECT')){const proto=el.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:el.tagName==='SELECT'?HTMLSelectElement.prototype:HTMLInputElement.prototype;const desc=Object.getOwnPropertyDescriptor(proto,'value');if(desc&&desc.set){desc.set.call(el,val);}else{el.value=val;}el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));return true;}if(el.isContentEditable){el.textContent=val;el.dispatchEvent(new Event('input',{bubbles:true}));return true;}return false;})()`, string(selB), string(txtB)), nil
}

// TypeText sets text on the matched input/textarea/contentEditable (or the
// currently focused element when selector is empty) and dispatches input/change.
func (s *Supervisor) TypeText(ctx context.Context, profileID, targetID, selector, text string) error {
	selector = strings.TrimSpace(selector)
	if len(selector) > maxSelectorBytes || len(text) > maxTypeTextBytes {
		return ErrInvalidInput
	}
	expr, err := typeScript(selector, text)
	if err != nil {
		return err
	}
	raw, err := s.evalRaw(ctx, profileID, targetID, expr)
	if err != nil {
		return err
	}
	var ok bool
	if err := json.Unmarshal(raw, &ok); err != nil || !ok {
		return ErrElementNotFound
	}
	return nil
}

// ScrollTo scrolls a tab window to (x, y).
func (s *Supervisor) ScrollTo(ctx context.Context, profileID, targetID string, x, y int) error {
	if x < 0 {
		x = 0
	}
	if y < 0 {
		y = 0
	}
	expr := fmt.Sprintf(`window.scrollTo(%d,%d)`, x, y)
	_, err := s.evalRaw(ctx, profileID, targetID, expr)
	return err
}

// GetScrollPosition returns the current scrollX/scrollY of a tab.
func (s *Supervisor) GetScrollPosition(ctx context.Context, profileID, targetID string) (int, int, error) {
	raw, err := s.evalRaw(ctx, profileID, targetID, `({x:Math.round(window.scrollX||0),y:Math.round(window.scrollY||0)})`)
	if err != nil {
		return 0, 0, err
	}
	var pos struct {
		X int `json:"x"`
		Y int `json:"y"`
	}
	if err := json.Unmarshal(raw, &pos); err != nil {
		return 0, 0, err
	}
	return pos.X, pos.Y, nil
}

func (s *Supervisor) evalRaw(ctx context.Context, profileID, targetID, expr string) (json.RawMessage, error) {
	tid, err := s.resolveTargetID(ctx, profileID, targetID)
	if err != nil {
		return nil, err
	}
	if s.isBiDi(profileID) {
		if !validBiDiContext(tid) {
			return nil, ErrDevToolsTarget
		}
		var out json.RawMessage
		err := s.withBiDi(ctx, profileID, func(ctx context.Context, c *biDiHandle) error {
			var e error
			out, e = biDiEvalJSON(ctx, c, tid, expr)
			return e
		})
		return out, err
	}
	c, err := s.devToolsClient(profileID)
	if err != nil {
		return nil, err
	}
	return c.evalJSON(ctx, tid, expr)
}

// ErrWindowBoundsUnsupported marks browser families without a public window-bounds API.
var ErrWindowBoundsUnsupported = errors.New("window bounds control is only supported on Chromium CDP")

// SetWindowBounds repositions and resizes the browser window owning a profile's primary tab.
func (s *Supervisor) SetWindowBounds(ctx context.Context, profileID string, x, y, width, height int) error {
	if width < 200 || height < 150 || width > 7680 || height > 4320 {
		return ErrInvalidInput
	}
	if s.isBiDi(profileID) {
		return ErrWindowBoundsUnsupported
	}
	tid, err := s.resolveTargetID(ctx, profileID, "")
	if err != nil {
		return err
	}
	c, err := s.devToolsClient(profileID)
	if err != nil {
		return err
	}
	var win struct {
		WindowID int `json:"windowId"`
	}
	if err := c.callTarget(ctx, tid, "Browser.getWindowForTarget", map[string]any{"targetId": tid}, &win); err != nil {
		return err
	}
	return c.callTarget(ctx, tid, "Browser.setWindowBounds", map[string]any{
		"windowId": win.WindowID,
		"bounds": map[string]any{
			"left":        x,
			"top":         y,
			"width":       width,
			"height":      height,
			"windowState": "normal",
		},
	}, nil)
}
