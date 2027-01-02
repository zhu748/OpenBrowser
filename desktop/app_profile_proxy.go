package main

import (
	"bufio"
	"context"
	"crypto/tls"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernelcfg"
	"github.com/zhu748/OpenBrowser/desktop/internal/proxybridge"

	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
	"github.com/zhu748/OpenBrowser/desktop/internal/proxies"
	"time"
)

// ProxyBindingMutation reports a profile↔proxy binding change.
type ProxyBindingMutation struct {
	Profile             ProfileView `json:"profile"`
	DurabilityUncertain bool        `json:"durabilityUncertain"`
}

// errUnsupportedProxyScheme marks a proxy protocol neither kernel routes.
var errUnsupportedProxyScheme = errors.New("proxy protocol is not supported at launch")

// ErrProxyNotFound marks a reference to a proxy record that no longer exists.
var ErrProxyNotFound = errors.New("proxy record not found")

// SetPreviewProfileProxy binds a profile to an existing proxy record, or
// unbinds it with an empty proxyID. The record must exist in the local proxy
// store at the time of binding; the store only keeps the identifier.
func (a *App) SetPreviewProfileProxy(id string, expected uint64, proxyID string) (ProxyBindingMutation, error) {
	s, err := a.profileStore()
	if err != nil {
		return ProxyBindingMutation{}, previewBoundaryError(err, errPreviewProfileMetadataUnavailable)
	}
	a.profiles.operations.Lock()
	defer a.profiles.operations.Unlock()
	if err = a.ctx.Err(); err != nil {
		return ProxyBindingMutation{}, previewBoundaryError(err, errPreviewProfileMetadataUnavailable)
	}
	if proxyID != "" {
		ps, err := a.proxyStore()
		if err != nil {
			return ProxyBindingMutation{}, previewBoundaryError(err, errPreviewProfileMetadataUnavailable)
		}
		if _, err := ps.Get(proxyID); err != nil {
			if errors.Is(err, proxies.ErrNotFound) {
				return ProxyBindingMutation{}, ErrProxyNotFound
			}
			return ProxyBindingMutation{}, previewBoundaryError(err, errPreviewProfileMetadataUnavailable)
		}
	}
	p, err := s.SetProfileProxy(id, expected, proxyID)
	if err != nil && !errors.Is(err, profiledb.ErrDurabilityUncertain) {
		return ProxyBindingMutation{}, previewBoundaryError(err, errPreviewProfileMetadataUnavailable,
			profiledb.ErrStale, profiledb.ErrNotFound, profiledb.ErrInvalid, profiledb.ErrBusy, profiledb.ErrCorrupt)
	}
	return ProxyBindingMutation{Profile: profileView(p), DurabilityUncertain: err != nil}, nil
}

// launchProxy resolves the bound proxy into the endpoint the kernel should
// use. Unauthenticated proxies are handed to the kernel natively. An
// authenticated proxy is fronted by an in-process loopback bridge so the
// credentials never reach the browser; the returned closer must run when the
// browser process has exited.
func (a *App) launchProxy(profileID, proxyID string) (*kernelcfg.Proxy, func(), error) {
	if proxyID == "" {
		return nil, nil, nil
	}
	ps, err := a.proxyStore()
	if err != nil {
		return nil, nil, err
	}
	ep, err := ps.LaunchEndpoint(proxyID)
	if err != nil {
		return nil, nil, ErrProxyNotFound
	}
	scheme := string(ep.Protocol)
	if scheme != "http" && scheme != "https" && scheme != "socks5" {
		return nil, nil, errUnsupportedProxyScheme
	}
	if ep.Username == "" && ep.Password == "" && scheme != "https" {
		return &kernelcfg.Proxy{Scheme: scheme, Host: ep.Host, Port: ep.Port}, nil, nil
	}
	bridge, err := proxybridge.Start(proxybridge.Upstream{Scheme: scheme, Host: ep.Host, Port: ep.Port, Username: ep.Username, Password: ep.Password})
	if err != nil {
		return nil, nil, err
	}
	entry := &bridgeEntry{close: func() { _ = bridge.Close() }}
	a.processes.mu.Lock()
	if err := a.ctx.Err(); err != nil {
		a.processes.mu.Unlock()
		entry.close()
		return nil, nil, err
	}
	if a.processes.bridges == nil {
		a.processes.bridges = map[string]*bridgeEntry{}
	}
	a.processes.bridges[profileID] = entry
	a.processes.mu.Unlock()
	return &kernelcfg.Proxy{Scheme: "http", Host: "127.0.0.1", Port: portOf(bridge.Addr())}, func() {
		a.releaseBridgeEntry(profileID, entry)
	}, nil
}

// releaseBridge removes the bridge entry only if it still belongs to this run
// and closes it.
func (a *App) releaseBridge(profileID string, closer func()) {
	if closer != nil {
		closer()
	}
}

func (a *App) releaseBridgeEntry(profileID string, entry *bridgeEntry) {
	if entry == nil {
		return
	}
	a.processes.mu.Lock()
	if a.processes.bridges[profileID] == entry {
		delete(a.processes.bridges, profileID)
	}
	a.processes.mu.Unlock()
	entry.close()
}

func portOf(addr string) int {
	_, portS, err := net.SplitHostPort(addr)
	if err != nil {
		return 0
	}
	n, _ := strconv.Atoi(portS)
	return n
}

// eventSource is implemented by the real supervisor; synthetic test
// managers without it fall back to polling.
type eventSource interface {
	Subscribe(buffer int) (<-chan processes.Event, func())
}

// closeBridgeOnExit closes the bridge serving a profile once its browser
// process has left the running state, or when the application shuts down.
func (a *App) closeBridgeOnExit(m processService, profileID string, closer func()) {
	done := a.ctx.Done()
	if src, ok := m.(eventSource); ok {
		events, cancel := src.Subscribe(64)
		if !running(m, profileID) {
			cancel()
			a.releaseBridge(profileID, closer)
			return
		}
		go func() {
			defer cancel()
			for {
				select {
				case <-done:
					a.releaseBridge(profileID, closer)
					return
				case ev, ok := <-events:
					if !ok {
						a.releaseBridge(profileID, closer)
						return
					}
					if ev.Status.ProfileID == profileID && ev.Status.State != processes.Running {
						a.releaseBridge(profileID, closer)
						return
					}
				}
			}
		}()
		return
	}
	go func() {
		ticker := time.NewTicker(500 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-done:
				a.releaseBridge(profileID, closer)
				return
			case <-ticker.C:
				if !running(m, profileID) {
					a.releaseBridge(profileID, closer)
					return
				}
			}
		}
	}()
}

func running(m processService, profileID string) bool {
	for _, st := range m.List() {
		if st.ProfileID == profileID && st.State == processes.Running {
			return true
		}
	}
	return false
}

// ProxyCheckResult reports one connectivity check through a stored proxy.
type ProxyCheckResult struct {
	OK         bool   `json:"ok"`
	StatusCode int    `json:"statusCode,omitempty"`
	LatencyMS  int64  `json:"latencyMs"`
	Error      string `json:"error,omitempty"`
}

// ErrProxyCheckTarget marks a check target that is not an absolute http(s) URL.
var ErrProxyCheckTarget = errors.New("proxy check target must be an absolute http(s) URL")

// CheckPreviewProxy opens a connection through the stored proxy and performs
// one GET request to the given absolute http(s) URL. The target is supplied
// by the user; nothing is contacted unless they ask for a check. Credentials
// stay inside the backend.
func (a *App) CheckPreviewProxy(id, target string) (ProxyCheckResult, error) {
	u, err := url.Parse(target)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return ProxyCheckResult{}, ErrProxyCheckTarget
	}
	ps, err := a.proxyStore()
	if err != nil {
		return ProxyCheckResult{}, previewBoundaryError(err, errPreviewProfileMetadataUnavailable)
	}
	ep, err := ps.LaunchEndpoint(id)
	if err != nil {
		if errors.Is(err, proxies.ErrNotFound) {
			return ProxyCheckResult{}, ErrProxyNotFound
		}
		return ProxyCheckResult{}, previewBoundaryError(err, errPreviewProfileMetadataUnavailable)
	}
	if ep.Protocol != proxies.HTTP && ep.Protocol != proxies.HTTPS && ep.Protocol != proxies.SOCKS5 {
		return ProxyCheckResult{}, errUnsupportedProxyScheme
	}
	scheme := string(ep.Protocol)
	targetPort := u.Port()
	if targetPort == "" {
		if u.Scheme == "https" {
			targetPort = "443"
		} else {
			targetPort = "80"
		}
	}
	targetHostPort := net.JoinHostPort(u.Hostname(), targetPort)
	ctx, cancel := context.WithTimeout(a.ctx, 25*time.Second)
	defer cancel()
	start := time.Now()
	conn, err := proxybridge.Tunnel(ctx, proxybridge.Upstream{Scheme: scheme, Host: ep.Host, Port: ep.Port, Username: ep.Username, Password: ep.Password}, targetHostPort)
	if err != nil {
		return ProxyCheckResult{Error: "upstream unreachable"}, nil
	}
	defer conn.Close()
	if u.Scheme == "https" {
		tc := tls.Client(conn, &tls.Config{ServerName: u.Hostname(), MinVersion: tls.VersionTLS12})
		if err := tc.HandshakeContext(ctx); err != nil {
			return ProxyCheckResult{Error: "tls handshake failed"}, nil
		}
		conn = tc
	}
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	req.Header.Set("User-Agent", "OpenBrowser-ProxyCheck")
	if err := req.Write(conn); err != nil {
		return ProxyCheckResult{Error: "request failed"}, nil
	}
	resp, err := http.ReadResponse(bufio.NewReader(conn), req)
	if err != nil {
		return ProxyCheckResult{Error: "no response"}, nil
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
	return ProxyCheckResult{OK: resp.StatusCode < 500, StatusCode: resp.StatusCode, LatencyMS: time.Since(start).Milliseconds()}, nil
}
