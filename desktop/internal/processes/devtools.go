package processes

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// DevToolsActivePortFile is written by Chromium inside the profile directory
// once the remote debugging endpoint is listening: first line is the port.
const DevToolsActivePortFile = "DevToolsActivePort"

// Tab is one page target observed through the kernel's DevTools endpoint.
type Tab struct {
	ID    string `json:"id"`
	URL   string `json:"url"`
	Title string `json:"title"`
}

var (
	ErrNoDevTools     = errors.New("profile has no automation endpoint")
	ErrDevToolsTarget = errors.New("invalid tab target")
)

// watchDebugPort polls the kernel-written DevToolsActivePort file for a
// bounded time, publishes the loopback port on the run status and then, for
// a profile with assigned extensions, reconciles them through the kernel's
// DevTools commands. It never opens the port itself and stops as soon as
// the run leaves Running.
func (s *Supervisor) watchDebugPort(r *run, extensionRoot string, extensions []string) {
	deadline := time.Now().Add(25 * time.Second)
	path := filepath.Join(r.dir, DevToolsActivePortFile)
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
		if port, ok := readDevToolsPort(path); ok && loopbackListening(port) {
			s.mu.Lock()
			if s.active[r.status.ProfileID] == r && r.status.State == Running {
				r.status.DebugPort = port
				st := r.status
				s.mu.Unlock()
				s.emit(st)
				if len(extensions) > 0 {
					s.reconcileExtensions(r, extensionRoot, extensions)
				}
				return
			}
			s.mu.Unlock()
			return
		}
		time.Sleep(250 * time.Millisecond)
	}
}

var osReadFile = os.ReadFile
var ioReadAll = io.ReadAll

func ioLimit(r io.Reader, n int64) io.Reader { return io.LimitReader(r, n) }

func readDevToolsPort(path string) (int, bool) {
	body, err := readFileWithin(path)
	if err != nil || len(body) > 512 {
		return 0, false
	}
	first, _, _ := strings.Cut(string(body), "\n")
	first = strings.TrimSpace(first)
	port, err := strconv.Atoi(first)
	if err != nil || port < 1 || port > 65535 {
		return 0, false
	}
	return port, true
}

// loopbackListening reports whether something accepts connections on the
// loopback port; a stale port file alone is not an endpoint.
func loopbackListening(port int) bool {
	c, err := net.DialTimeout("tcp", "127.0.0.1:"+strconv.Itoa(port), 500*time.Millisecond)
	if err != nil {
		return false
	}
	_ = c.Close()
	return true
}

// DevToolsClient queries the loopback DevTools HTTP endpoint of one run.
type DevToolsClient struct {
	port int
}

func (s *Supervisor) devToolsClient(profileID string) (DevToolsClient, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	r, ok := s.active[profileID]
	if !ok || r.status.State != Running || r.status.DebugPort == 0 {
		return DevToolsClient{}, ErrNoDevTools
	}
	return DevToolsClient{port: r.status.DebugPort}, nil
}

// isBiDi reports whether the running profile is a Firefox-family kernel,
// whose automation endpoint is WebDriver BiDi rather than DevTools.
func (s *Supervisor) isBiDi(profileID string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	r, ok := s.active[profileID]
	return ok && r.status.Family == Firefox
}

// Isolate the tiny file read for tests.
var readFileWithin = func(path string) ([]byte, error) { return osReadFile(path) }

func (c DevToolsClient) get(ctx context.Context, path string) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://127.0.0.1:"+strconv.Itoa(c.port)+path, nil)
	if err != nil {
		return nil, err
	}
	req.Host = "127.0.0.1:" + strconv.Itoa(c.port)
	res, err := devToolsHTTP.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("devtools endpoint status %d", res.StatusCode)
	}
	b, err := ioReadAll(ioLimit(res.Body, 1<<20))
	if err != nil {
		return nil, err
	}
	return b, nil
}

// devToolsHTTP never uses a proxy and only ever talks to 127.0.0.1.
var devToolsHTTP = &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{Proxy: nil}}

// ListTabs returns the page targets of a running profile through its kernel's
// local automation endpoint (Chromium DevTools or Firefox-family BiDi).
func (s *Supervisor) ListTabs(ctx context.Context, profileID string) ([]Tab, error) {
	if s.isBiDi(profileID) {
		var tabs []Tab
		err := s.withBiDi(ctx, profileID, func(ctx context.Context, c *biDiHandle) error {
			var e error
			tabs, e = biDiTabs(ctx, c)
			return e
		})
		return tabs, err
	}
	c, err := s.devToolsClient(profileID)
	if err != nil {
		return nil, err
	}
	body, err := c.get(ctx, "/json/list")
	if err != nil {
		return nil, err
	}
	var rows []struct {
		ID    string `json:"id"`
		Type  string `json:"type"`
		URL   string `json:"url"`
		Title string `json:"title"`
	}
	if err := json.Unmarshal(body, &rows); err != nil {
		return nil, err
	}
	tabs := []Tab{}
	for _, r := range rows {
		if r.Type == "page" {
			tabs = append(tabs, Tab{ID: r.ID, URL: r.URL, Title: r.Title})
		}
	}
	return tabs, nil
}

// OpenTab asks the kernel to open a URL in a new tab of a running profile.
func (s *Supervisor) OpenTab(ctx context.Context, profileID, rawURL string) (Tab, error) {
	if s.isBiDi(profileID) {
		var tab Tab
		err := s.withBiDi(ctx, profileID, func(ctx context.Context, c *biDiHandle) error {
			var e error
			tab, e = biDiOpen(ctx, c, rawURL)
			return e
		})
		return tab, err
	}
	u, err := url.Parse(rawURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return Tab{}, ErrDevToolsTarget
	}
	c, err := s.devToolsClient(profileID)
	if err != nil {
		return Tab{}, err
	}
	// Use CDP Target.createTarget instead of PUT /json/new?<url> so query
	// strings and #fragments arrive intact.
	var created struct {
		TargetID string `json:"targetId"`
	}
	if err := c.call(ctx, "Target.createTarget", map[string]any{"url": u.String()}, &created); err != nil {
		if ctx.Err() != nil {
			return Tab{}, ctx.Err()
		}
		// Fall back to /json/new only if the endpoint returned a non-WS reply.
		body, perr := c.put(ctx, "/json/new?"+u.String(), 1<<20)
		if perr != nil {
			return Tab{}, err
		}
		var t Tab
		if jerr := json.Unmarshal(body, &t); jerr != nil {
			return Tab{}, jerr
		}
		return t, nil
	}
	if created.TargetID == "" {
		return Tab{}, ErrDevToolsProtocol
	}
	return Tab{ID: created.TargetID, URL: u.String()}, nil
}

// CloseTab asks the kernel to close one tab target.
func (s *Supervisor) CloseTab(ctx context.Context, profileID, target string) error {
	if target == "" || len(target) > 128 || strings.ContainsAny(target, "/?#\r\n ") {
		return ErrDevToolsTarget
	}
	if s.isBiDi(profileID) {
		if !validBiDiContext(target) {
			return ErrDevToolsTarget
		}
		return s.withBiDi(ctx, profileID, func(ctx context.Context, c *biDiHandle) error {
			return c.call(ctx, "browsingContext.close", map[string]any{"context": target}, nil)
		})
	}
	c, err := s.devToolsClient(profileID)
	if err != nil {
		return err
	}
	_, err = c.get(ctx, "/json/close/"+target)
	return err
}

func (c DevToolsClient) put(ctx context.Context, path string, limit int64) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, "http://127.0.0.1:"+strconv.Itoa(c.port)+path, nil)
	if err != nil {
		return nil, err
	}
	req.Host = "127.0.0.1:" + strconv.Itoa(c.port)
	res, err := devToolsHTTP.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("devtools endpoint status %d", res.StatusCode)
	}
	return ioReadAll(ioLimit(res.Body, limit))
}
