// Package proxybridge runs a loopback-only HTTP proxy that forwards to an
// upstream HTTP or SOCKS5 proxy with credentials. Kernels are pointed at the
// bridge, so credentials never reach a browser process, a command line or a
// preference file.
package proxybridge

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Upstream is the proxy the bridge forwards to.
type Upstream struct {
	Scheme   string // http, https or socks5
	Host     string
	Port     int
	Username string
	Password string
}

var (
	ErrInvalid      = errors.New("invalid upstream proxy")
	ErrClosed       = errors.New("proxy bridge closed")
	ErrUpstream     = errors.New("upstream proxy refused the connection")
	ErrUpstreamAuth = errors.New("upstream proxy authentication failed")
)

const (
	dialTimeout   = 20 * time.Second
	handshakeWait = 30 * time.Second
	maxHeaderLine = 16 * 1024
	maxConns      = 256
)

func validateUpstream(up Upstream) (Upstream, error) {
	if (up.Scheme != "http" && up.Scheme != "https" && up.Scheme != "socks5") || up.Port < 1 || up.Port > 65535 {
		return Upstream{}, ErrInvalid
	}
	host := strings.TrimSpace(up.Host)
	if host == "" || strings.ContainsAny(host, "/\r\n @") || strings.ContainsAny(up.Username+up.Password, "\r\n") {
		return Upstream{}, ErrInvalid
	}
	if strings.HasPrefix(host, "[") && strings.HasSuffix(host, "]") {
		host = host[1 : len(host)-1]
	}
	if strings.Contains(host, ":") && net.ParseIP(host) == nil {
		return Upstream{}, ErrInvalid
	}
	up.Host = host
	return up, nil
}

func targetWithDefaultPort(hostPort, scheme string) string {
	if _, _, err := net.SplitHostPort(hostPort); err == nil {
		return hostPort
	}
	port := "80"
	if scheme == "https" {
		port = "443"
	}
	host := hostPort
	if strings.HasPrefix(host, "[") && strings.HasSuffix(host, "]") {
		host = host[1 : len(host)-1]
	}
	return net.JoinHostPort(host, port)
}

// Bridge is a running loopback proxy. It is safe for concurrent use.
type Bridge struct {
	listener net.Listener
	upstream Upstream
	logf     func(string, ...any)
	ctx      context.Context
	cancel   context.CancelFunc

	mu     sync.Mutex
	closed bool
	conns  map[net.Conn]struct{}
	wg     sync.WaitGroup
}

// Start binds 127.0.0.1:0 and begins serving. Call Close when the browser
// process it serves has exited.
func Start(up Upstream) (*Bridge, error) {
	up, err := validateUpstream(up)
	if err != nil {
		return nil, err
	}
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	b := &Bridge{listener: l, upstream: up, ctx: ctx, cancel: cancel, conns: map[net.Conn]struct{}{}, logf: func(string, ...any) {}}
	b.wg.Add(1)
	go b.serve()
	return b, nil
}

// SetLogger installs a diagnostic sink; diagnostics never contain credentials.
func (b *Bridge) SetLogger(f func(string, ...any)) {
	if f != nil {
		b.logf = f
	}
}

// Addr is the "127.0.0.1:port" the browser should use.
func (b *Bridge) Addr() string { return b.listener.Addr().String() }

// Close stops accepting and tears down every relay.
func (b *Bridge) Close() error {
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return nil
	}
	b.closed = true
	b.mu.Unlock()
	if b.cancel != nil {
		b.cancel()
	}
	err := b.listener.Close()
	b.mu.Lock()
	for c := range b.conns {
		_ = c.Close()
	}
	b.mu.Unlock()
	b.wg.Wait()
	return err
}

func (b *Bridge) serve() {
	defer b.wg.Done()
	for {
		c, err := b.listener.Accept()
		if err != nil {
			if ne, ok := err.(net.Error); !ok || !ne.Timeout() {
				return
			}
			continue
		}
		b.mu.Lock()
		if b.closed || len(b.conns) >= maxConns {
			b.mu.Unlock()
			_ = c.Close()
			continue
		}
		b.conns[c] = struct{}{}
		b.wg.Add(1)
		b.mu.Unlock()
		go func() {
			defer b.wg.Done()
			defer func() {
				b.mu.Lock()
				delete(b.conns, c)
				b.mu.Unlock()
			}()
			b.handle(c)
		}()
	}
}

func (b *Bridge) handle(c net.Conn) {
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(handshakeWait))
	br := bufio.NewReaderSize(c, 8*1024)
	req, err := http.ReadRequest(br)
	if err != nil {
		return
	}
	_ = c.SetDeadline(time.Time{})
	if req.Method == http.MethodConnect {
		b.relay(c, req)
		return
	}
	b.plain(c, req)
}

// relay tunnels a CONNECT request through the upstream.
func (b *Bridge) relay(c net.Conn, req *http.Request) {
	up, err := b.dial(b.ctx)
	if err != nil {
		b.fail(c, http.StatusBadGateway)
		return
	}
	defer up.Close()
	_ = up.SetDeadline(time.Now().Add(handshakeWait))
	if !b.connect(up, targetWithDefaultPort(req.Host, "https")) {
		b.fail(c, http.StatusBadGateway)
		return
	}
	_ = up.SetDeadline(time.Time{})
	if _, err := io.WriteString(c, "HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil {
		return
	}
	b.pipe(c, up)
}

// plain forwards an ordinary proxied HTTP request (absolute-form target).
func (b *Bridge) plain(c net.Conn, req *http.Request) {
	if req.URL.Host == "" {
		b.fail(c, http.StatusBadRequest)
		return
	}
	up, err := b.dial(b.ctx)
	if err != nil {
		b.fail(c, http.StatusBadGateway)
		return
	}
	defer up.Close()
	_ = up.SetDeadline(time.Now().Add(handshakeWait))
	if !b.connect(up, targetWithDefaultPort(req.URL.Host, req.URL.Scheme)) {
		b.fail(c, http.StatusBadGateway)
		return
	}
	// Strip hop-by-hop and client proxy headers; the bridge authenticates.
	out := req.Clone(b.ctx)
	out.RequestURI = ""
	for _, h := range []string{"Proxy-Authorization", "Proxy-Connection", "Connection", "Keep-Alive"} {
		out.Header.Del(h)
	}
	_ = up.SetDeadline(time.Now().Add(dialTimeout))
	if err := out.Write(up); err != nil {
		b.fail(c, http.StatusBadGateway)
		return
	}
	_ = req.Body.Close()
	_ = up.SetDeadline(time.Time{})
	b.pipe(c, up)
}

// pipe relays both directions until either side finishes; keep-alive
// upstreams never close on their own, so the first finished direction ends
// the relay and unblocks the other one.
func (b *Bridge) pipe(a, d net.Conn) {
	done := make(chan struct{}, 2)
	cp := func(dst, src net.Conn) {
		_, _ = io.Copy(dst, src)
		done <- struct{}{}
	}
	go cp(a, d)
	go cp(d, a)
	<-done
	_ = a.Close()
	_ = d.Close()
	<-done
}

func (b *Bridge) fail(c net.Conn, code int) {
	_ = c.SetDeadline(time.Now().Add(2 * time.Second))
	_, _ = io.WriteString(c, fmt.Sprintf("HTTP/1.1 %d %s\r\nConnection: close\r\nContent-Length: 0\r\n\r\n", code, http.StatusText(code)))
}

// connect asks the upstream to reach host:port and reports success.
func (b *Bridge) connect(up net.Conn, hostPort string) bool {
	switch b.upstream.Scheme {
	case "http", "https":
		var auth string
		if b.upstream.Username != "" || b.upstream.Password != "" {
			auth = "Proxy-Authorization: Basic " + basicAuth(b.upstream.Username, b.upstream.Password) + "\r\n"
		}
		_, err := fmt.Fprintf(up, "CONNECT %s HTTP/1.1\r\nHost: %s\r\n%s\r\n", hostPort, hostPort, auth)
		if err != nil {
			return false
		}
		br := bufio.NewReader(up)
		resp, err := http.ReadResponse(br, &http.Request{Method: http.MethodConnect})
		if err != nil {
			return false
		}
		// 2xx: tunnel open. The reader holds no tunnel bytes for CONNECT.
		return resp.StatusCode >= 200 && resp.StatusCode < 300
	case "socks5":
		return socks5(up, b.upstream, hostPort)
	}
	return false
}

// dial opens a connection to the upstream proxy itself.
func (b *Bridge) dial(ctx context.Context) (net.Conn, error) {
	addr := net.JoinHostPort(b.upstream.Host, strconv.Itoa(b.upstream.Port))
	d := net.Dialer{Timeout: dialTimeout}
	conn, err := d.DialContext(ctx, "tcp", addr)
	if err != nil {
		return nil, err
	}
	if b.upstream.Scheme == "https" {
		tc := tls.Client(conn, &tls.Config{ServerName: b.upstream.Host, MinVersion: tls.VersionTLS12})
		if err := tc.HandshakeContext(ctx); err != nil {
			_ = conn.Close()
			return nil, err
		}
		return tc, nil
	}
	return conn, nil
}

func socks5(c net.Conn, up Upstream, hostPort string) bool {
	host, portS, err := net.SplitHostPort(hostPort)
	if err != nil {
		return false
	}
	port, err := strconv.Atoi(portS)
	if err != nil || port < 1 || port > 65535 {
		return false
	}
	methods := []byte{0x00}
	if up.Username != "" || up.Password != "" {
		methods = []byte{0x00, 0x02}
	}
	if _, err := c.Write(append([]byte{0x05, byte(len(methods))}, methods...)); err != nil {
		return false
	}
	var reply [2]byte
	if _, err := io.ReadFull(c, reply[:]); err != nil || reply[0] != 0x05 {
		return false
	}
	if reply[1] == 0x02 {
		u, p := []byte(up.Username), []byte(up.Password)
		if len(u) > 255 || len(p) > 255 {
			return false
		}
		msg := append([]byte{0x01, byte(len(u))}, u...)
		msg = append(msg, byte(len(p)))
		msg = append(msg, p...)
		if _, err := c.Write(msg); err != nil {
			return false
		}
		var st [2]byte
		if _, err := io.ReadFull(c, st[:]); err != nil || st[1] != 0x00 {
			return false
		}
	} else if reply[1] != 0x00 {
		return false
	}
	req := []byte{0x05, 0x01, 0x00}
	if ip := net.ParseIP(host); ip != nil {
		if v4 := ip.To4(); v4 != nil {
			req = append(req, 0x01)
			req = append(req, v4...)
		} else {
			req = append(req, 0x04)
			req = append(req, ip.To16()...)
		}
	} else {
		if len(host) > 255 {
			return false
		}
		req = append(req, 0x03, byte(len(host)))
		req = append(req, host...)
	}
	req = append(req, byte(port>>8), byte(port))
	if _, err := c.Write(req); err != nil {
		return false
	}
	var head [4]byte
	if _, err := io.ReadFull(c, head[:]); err != nil || head[1] != 0x00 {
		return false
	}
	var skip int
	switch head[3] {
	case 0x01:
		skip = 4
	case 0x04:
		skip = 16
	case 0x03:
		var n [1]byte
		if _, err := io.ReadFull(c, n[:]); err != nil {
			return false
		}
		skip = int(n[0]) + 2
	default:
		return false
	}
	if head[3] != 0x03 {
		skip += 2
	}
	_, err = io.CopyN(io.Discard, c, int64(skip))
	return err == nil
}

// Tunnel dials target through the upstream and returns the connected stream.
// It is the connectivity primitive used by the proxy check.
func Tunnel(ctx context.Context, up Upstream, target string) (net.Conn, error) {
	up, err := validateUpstream(up)
	if err != nil {
		return nil, err
	}
	b := &Bridge{upstream: up}
	c, err := b.dial(ctx)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrUpstream, err)
	}
	stop := context.AfterFunc(ctx, func() { _ = c.Close() })
	defer stop()
	if dl, ok := ctx.Deadline(); ok {
		_ = c.SetDeadline(dl)
	} else {
		_ = c.SetDeadline(time.Now().Add(handshakeWait))
	}
	if !b.connect(c, targetWithDefaultPort(target, "https")) {
		_ = c.Close()
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, ErrUpstream
	}
	_ = c.SetDeadline(time.Time{})
	return c, nil
}

func basicAuth(u, p string) string {
	return base64.StdEncoding.EncodeToString([]byte(u + ":" + p))
}
