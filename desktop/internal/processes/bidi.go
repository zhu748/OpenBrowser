package processes

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

// Firefox-family kernels expose WebDriver BiDi on the loopback port given
// with --remote-debugging-port. Unlike Chromium there is no port file: the
// supervisor reserves a free loopback port before the launch, passes it to
// the kernel and publishes it only after the endpoint answered a session.status
// probe. Nothing but loopback is ever dialed and no proxy is ever used.

var ErrBiDiProtocol = errors.New("kernel automation protocol error")

const biDiMaxMessage = int64(64) << 20

// reserveLoopbackPort returns a port that was free a moment ago. The kernel
// binds it moments later; a collision is detected by the handshake because a
// foreign listener does not answer the WebDriver BiDi probe.
func reserveLoopbackPort() (int, error) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	port := l.Addr().(*net.TCPAddr).Port
	return port, l.Close()
}

// biDiURL is the only endpoint ever dialed: loopback, fixed path.
func biDiURL(port int) string { return "ws://127.0.0.1:" + strconv.Itoa(port) + "/session" }

// biDiProbe reports whether a WebDriver BiDi endpoint answers on the port.
// It sends only session.status and never creates a session.
func biDiProbe(ctx context.Context, port int) error {
	d := websocket.Dialer{Proxy: nil, HandshakeTimeout: 5 * time.Second}
	ws, _, err := d.DialContext(ctx, biDiURL(port), nil)
	if err != nil {
		return err
	}
	defer ws.Close()
	ws.SetReadLimit(biDiMaxMessage)
	_ = ws.SetWriteDeadline(time.Now().Add(5 * time.Second))
	if err := ws.WriteMessage(websocket.TextMessage, []byte(`{"id":1,"method":"session.status","params":{}}`)); err != nil {
		return err
	}
	_ = ws.SetReadDeadline(time.Now().Add(5 * time.Second))
	for {
		var reply biDiReply
		if err := ws.ReadJSON(&reply); err != nil {
			return err
		}
		if reply.ID != 1 {
			continue
		}
		if reply.Type == "error" || reply.Error != "" {
			return fmt.Errorf("%w: session.status: %s", ErrBiDiProtocol, reply.Message)
		}
		var st struct {
			Ready bool `json:"ready"`
		}
		if err := json.Unmarshal(reply.Result, &st); err != nil || !st.Ready {
			return ErrNoDevTools
		}
		return nil
	}
}

// ErrBiDiSessionLost reports a Firefox-family kernel whose automation
// session cannot be re-established; the profile has to be restarted.
var ErrBiDiSessionLost = errors.New("kernel automation session lost; restart the profile")

// biDiReply is one response frame.
type biDiReply struct {
	ID      int             `json:"id"`
	Type    string          `json:"type"`
	Error   string          `json:"error"`
	Message string          `json:"message"`
	Result  json.RawMessage `json:"result"`
}

// biDiSession identifies the kernel that answered session.new.
type biDiSession struct {
	ID             string `json:"sessionId"`
	BrowserName    string `json:"browserName"`
	BrowserVersion string `json:"browserVersion"`
}

// biDiHandle owns the single WebDriver session of a running Firefox-family
// profile. Camoucat keeps a session alive after the socket that opened it is
// gone, refuses a second one until the browser restarts, and assigns new
// browsing-context ids at every session end. So the connection and the
// session live as long as the run: a cancelled operation never closes the
// socket, and tab ids stay valid across operations.
type biDiHandle struct {
	port    int
	op      chan struct{} // held for the duration of one operation
	mu      sync.Mutex    // guards the fields below
	ws      *websocket.Conn
	next    int
	pending map[int]chan biDiReply
	session biDiSession
	dead    chan struct{}
	err     error
	lost    error // set when the kernel refuses a new session
}

func newBiDiHandle(port int) *biDiHandle {
	return &biDiHandle{port: port, op: make(chan struct{}, 1)}
}

// acquire serializes operations; waiting gives up with the context.
func (h *biDiHandle) acquire(ctx context.Context) error {
	select {
	case h.op <- struct{}{}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (h *biDiHandle) release() { <-h.op }

// connect dials the endpoint and creates the session when the handle has no
// live connection. After a broken connection one new session is attempted;
// a kernel that still holds the old one ("Maximum number of active
// sessions") marks the handle lost until the profile restarts. Other
// failures stay retryable.
func (h *biDiHandle) connect(ctx context.Context) error {
	h.mu.Lock()
	if h.lost != nil {
		lost := h.lost
		h.mu.Unlock()
		return lost
	}
	if h.ws != nil && h.err == nil {
		h.mu.Unlock()
		return nil
	}
	if h.ws != nil {
		_ = h.ws.Close()
		h.ws = nil
	}
	h.mu.Unlock()
	d := websocket.Dialer{Proxy: nil, HandshakeTimeout: 5 * time.Second}
	ws, _, err := d.DialContext(ctx, biDiURL(h.port), nil)
	if err != nil {
		return err
	}
	ws.SetReadLimit(biDiMaxMessage)
	h.mu.Lock()
	h.ws, h.next, h.pending, h.err = ws, 0, map[int]chan biDiReply{}, nil
	dead := make(chan struct{})
	h.dead = dead
	h.mu.Unlock()
	go h.readLoop(ws, dead)
	var session biDiSession
	if err := h.call(ctx, "session.new", map[string]any{"capabilities": map[string]any{}}, &session); err != nil {
		h.mu.Lock()
		h.fail(err)
		if strings.Contains(err.Error(), "Maximum number of active sessions") {
			h.lost = errors.Join(ErrBiDiSessionLost, err)
		}
		h.mu.Unlock()
		return err
	}
	h.mu.Lock()
	h.session = session
	h.mu.Unlock()
	return nil
}

// readLoop dispatches replies to the waiting caller. Events and replies to
// operations that already gave up are dropped.
func (h *biDiHandle) readLoop(ws *websocket.Conn, dead chan struct{}) {
	for {
		var reply biDiReply
		if err := ws.ReadJSON(&reply); err != nil {
			h.mu.Lock()
			h.fail(err)
			h.mu.Unlock()
			close(dead)
			return
		}
		h.mu.Lock()
		if ch, ok := h.pending[reply.ID]; ok {
			delete(h.pending, reply.ID)
			select {
			case ch <- reply:
			default:
			}
		}
		h.mu.Unlock()
	}
}

// fail records a broken connection; the reader must be the only closer.
func (h *biDiHandle) fail(err error) {
	if h.err == nil {
		h.err = err
		_ = h.ws.Close()
	}
}

// call sends one command and waits for its reply, the connection's death or
// the context. It never closes the socket.
func (h *biDiHandle) call(ctx context.Context, method string, params any, out any) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	rawParams, err := json.Marshal(params)
	if err != nil {
		return err
	}
	h.mu.Lock()
	if h.ws == nil || h.err != nil {
		err := h.err
		h.mu.Unlock()
		if err == nil {
			return ErrBiDiProtocol
		}
		return errors.Join(ErrBiDiProtocol, err)
	}
	ws, dead := h.ws, h.dead
	h.next++
	id := h.next
	ch := make(chan biDiReply, 1)
	h.pending[id] = ch
	h.mu.Unlock()
	defer func() {
		h.mu.Lock()
		delete(h.pending, id)
		h.mu.Unlock()
	}()
	payload, err := json.Marshal(struct {
		ID     int             `json:"id"`
		Method string          `json:"method"`
		Params json.RawMessage `json:"params"`
	}{ID: id, Method: method, Params: rawParams})
	if err != nil {
		return err
	}
	_ = ws.SetWriteDeadline(time.Now().Add(10 * time.Second))
	if err := ws.WriteMessage(websocket.TextMessage, payload); err != nil {
		h.mu.Lock()
		h.fail(err)
		h.mu.Unlock()
		return err
	}
	select {
	case reply := <-ch:
		if reply.Type == "error" || reply.Error != "" {
			return fmt.Errorf("%w: %s: %s: %s", ErrBiDiProtocol, method, reply.Error, reply.Message)
		}
		if out == nil {
			return nil
		}
		return json.Unmarshal(reply.Result, out)
	case <-dead:
		h.mu.Lock()
		err := h.err
		h.mu.Unlock()
		return errors.Join(ErrBiDiProtocol, err)
	case <-ctx.Done():
		return ctx.Err()
	}
}

// close releases the session with the run. The browser is already going
// away; only the socket is closed.
func (h *biDiHandle) close() {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.ws != nil {
		if h.err == nil {
			h.err = ErrBiDiSessionLost
		}
		_ = h.ws.Close()
	}
}

// biDiHandleFor returns the handle of a running Firefox-family profile whose
// endpoint was observed, creating it on first use.
func (s *Supervisor) biDiHandleFor(profileID string) (*biDiHandle, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	r, ok := s.active[profileID]
	if !ok || r.status.State != Running || r.status.Family != Firefox || r.status.DebugPort == 0 {
		return nil, ErrNoDevTools
	}
	if r.bidi == nil {
		r.bidi = newBiDiHandle(r.status.DebugPort)
	}
	return r.bidi, nil
}

// watchBiDiPort polls the reserved port until the kernel's BiDi endpoint
// answers, then publishes it on the run status. It stops as soon as the run
// leaves Running. The probe sends session.status only; it never opens a
// session.
func (s *Supervisor) watchBiDiPort(r *run, port int) {
	deadline := time.Now().Add(25 * time.Second)
	for time.Now().Before(deadline) {
		if s.admission.Err() != nil {
			return
		}
		s.mu.Lock()
		running := s.active[r.status.ProfileID] == r && r.status.State == Running
		s.mu.Unlock()
		if !running {
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		err := biDiProbe(ctx, port)
		cancel()
		if err == nil {
			s.mu.Lock()
			if s.active[r.status.ProfileID] == r && r.status.State == Running {
				r.status.DebugPort = port
				st := r.status
				s.mu.Unlock()
				s.emit(st)
				return
			}
			s.mu.Unlock()
			return
		}
		time.Sleep(250 * time.Millisecond)
	}
}

// withBiDi runs op inside the profile's WebDriver session.
func (s *Supervisor) withBiDi(ctx context.Context, profileID string, op func(ctx context.Context, h *biDiHandle) error) error {
	h, err := s.biDiHandleFor(profileID)
	if err != nil {
		return err
	}
	if err := h.acquire(ctx); err != nil {
		return err
	}
	defer h.release()
	if err := h.connect(ctx); err != nil {
		return err
	}
	return op(ctx, h)
}

type biDiContext struct {
	Context  string        `json:"context"`
	URL      string        `json:"url"`
	Children []biDiContext `json:"children"`
}

// biDiTabs lists the top-level browsing contexts. Titles are read from the
// page of each http(s) context; the kernel does not report them itself.
func biDiTabs(ctx context.Context, c *biDiHandle) ([]Tab, error) {
	var res struct {
		Contexts []biDiContext `json:"contexts"`
	}
	if err := c.call(ctx, "browsingContext.getTree", map[string]any{}, &res); err != nil {
		return nil, err
	}
	tabs := make([]Tab, 0, len(res.Contexts))
	for _, bc := range res.Contexts {
		t := Tab{ID: bc.Context, URL: bc.URL}
		u, err := url.Parse(bc.URL)
		if err == nil && (u.Scheme == "http" || u.Scheme == "https") {
			var ev struct {
				Result struct {
					Type  string `json:"type"`
					Value string `json:"value"`
				} `json:"result"`
			}
			if err := c.call(ctx, "script.evaluate", map[string]any{"expression": "document.title", "target": map[string]any{"context": bc.Context}, "awaitPromise": true}, &ev); err == nil && ev.Result.Type == "string" {
				t.Title = ev.Result.Value
			}
		}
		tabs = append(tabs, t)
	}
	return tabs, nil
}

func validBiDiContext(id string) bool {
	return id != "" && len(id) <= 64 && !strings.ContainsAny(id, "/?#\r\n ")
}

func biDiOpen(ctx context.Context, c *biDiHandle, rawURL string) (Tab, error) {
	u, err := url.Parse(rawURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return Tab{}, ErrDevToolsTarget
	}
	var created struct {
		Context string `json:"context"`
	}
	if err := c.call(ctx, "browsingContext.create", map[string]any{"type": "tab"}, &created); err != nil {
		return Tab{}, err
	}
	var nav struct {
		URL string `json:"url"`
	}
	if err := c.call(ctx, "browsingContext.navigate", map[string]any{"context": created.Context, "url": u.String(), "wait": "interactive"}, &nav); err != nil {
		// The tab exists; do not leak it when the navigation failed.
		_ = c.call(ctx, "browsingContext.close", map[string]any{"context": created.Context}, nil)
		return Tab{}, err
	}
	tab := Tab{ID: created.Context, URL: nav.URL}
	var ev struct {
		Result struct {
			Type  string `json:"type"`
			Value string `json:"value"`
		} `json:"result"`
	}
	if err := c.call(ctx, "script.evaluate", map[string]any{"expression": "document.title", "target": map[string]any{"context": created.Context}, "awaitPromise": true}, &ev); err == nil && ev.Result.Type == "string" {
		tab.Title = ev.Result.Value
	}
	return tab, nil
}

// biDiBytesValue is the WebDriver BiDi bytes value of a cookie.
type biDiBytesValue struct {
	Type  string `json:"type"`
	Value string `json:"value"`
}

type biDiCookie struct {
	Name     string         `json:"name"`
	Value    biDiBytesValue `json:"value"`
	Domain   string         `json:"domain"`
	Path     string         `json:"path"`
	Expiry   int64          `json:"expiry,omitempty"`
	Size     int            `json:"size"`
	HTTPOnly bool           `json:"httpOnly"`
	Secure   bool           `json:"secure"`
	SameSite string         `json:"sameSite"`
}

func fromBiDiCookie(k biDiCookie) Cookie {
	c := Cookie{Name: k.Name, Value: k.Value.Value, Domain: k.Domain, Path: k.Path, Expires: float64(k.Expiry), Size: k.Size, HTTPOnly: k.HTTPOnly, Secure: k.Secure, Session: k.Expiry == 0}
	// The kernel-neutral export uses the DevTools spelling (Strict/Lax/None)
	// whichever kernel produced the cookie.
	switch strings.ToLower(k.SameSite) {
	case "strict":
		c.SameSite = "Strict"
	case "lax":
		c.SameSite = "Lax"
	case "none":
		c.SameSite = "None"
	}
	return c
}

// toBiDiCookie projects the kernel-neutral cookie onto the BiDi shape. A
// leading dot (Chromium's domain-cookie marker) is removed: BiDi rejects it
// and records the cookie for the domain as a whole.
func toBiDiCookie(k Cookie) map[string]any {
	domain := strings.TrimPrefix(k.Domain, ".")
	path := k.Path
	if path == "" {
		path = "/"
	}
	out := map[string]any{"name": k.Name, "value": biDiBytesValue{Type: "string", Value: k.Value}, "domain": domain, "path": path}
	if k.Expires > 0 {
		out["expiry"] = int64(k.Expires)
	}
	if k.Secure {
		out["secure"] = true
	}
	if k.HTTPOnly {
		out["httpOnly"] = true
	}
	switch strings.ToLower(k.SameSite) {
	case "strict":
		out["sameSite"] = "strict"
	case "lax":
		out["sameSite"] = "lax"
	case "none", "no_restriction":
		out["sameSite"] = "none"
	}
	return out
}

func biDiExportCookies(ctx context.Context, c *biDiHandle) ([]Cookie, error) {
	var res struct {
		Cookies []biDiCookie `json:"cookies"`
	}
	if err := c.call(ctx, "storage.getCookies", map[string]any{}, &res); err != nil {
		return nil, err
	}
	out := make([]Cookie, 0, len(res.Cookies))
	for _, k := range res.Cookies {
		out = append(out, fromBiDiCookie(k))
	}
	return out, nil
}

func biDiImportCookies(ctx context.Context, c *biDiHandle, cookies []Cookie) error {
	for _, k := range cookies {
		if err := c.call(ctx, "storage.setCookie", map[string]any{"cookie": toBiDiCookie(k)}, nil); err != nil {
			return err
		}
	}
	return nil
}

// httpURL reports whether raw is an absolute http(s) URL.
func httpURL(raw string) bool {
	u, err := url.Parse(raw)
	return err == nil && (u.Scheme == "http" || u.Scheme == "https") && u.Host != ""
}
