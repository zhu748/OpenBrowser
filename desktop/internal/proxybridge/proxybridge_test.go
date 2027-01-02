package proxybridge

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/base64"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeUpstream is an HTTP proxy that demands Basic credentials and only
// tunnels; it records the credentials it saw.
type fakeUpstream struct {
	lis    net.Listener
	mu     sync.Mutex
	saw    string
	denied int
}

func startFakeUpstream(t *testing.T, user, pass string) *fakeUpstream {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	f := &fakeUpstream{lis: l}
	want := "Basic " + base64.StdEncoding.EncodeToString([]byte(user+":"+pass))
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				req, err := http.ReadRequest(bufio.NewReader(c))
				if err != nil || req.Method != http.MethodConnect {
					return
				}
				if req.Header.Get("Proxy-Authorization") != want {
					f.mu.Lock()
					f.denied++
					f.mu.Unlock()
					io.WriteString(c, "HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic\r\nContent-Length: 0\r\n\r\n")
					return
				}
				f.mu.Lock()
				f.saw = req.Header.Get("Proxy-Authorization")
				f.mu.Unlock()
				up, err := net.Dial("tcp", req.Host)
				if err != nil {
					io.WriteString(c, "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
					return
				}
				io.WriteString(c, "HTTP/1.1 200 Connection Established\r\n\r\n")
				go func() { io.Copy(up, c); up.Close() }()
				io.Copy(c, up)
			}(c)
		}
	}()
	t.Cleanup(func() { l.Close() })
	return f
}

func TestBridgeTunnelsConnectWithUpstreamCredentials(t *testing.T) {
	target := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "through-bridge")
	}))
	defer target.Close()
	up := startFakeUpstream(t, "alice", "s3cret")
	port := 0
	if _, p, err := net.SplitHostPort(up.lis.Addr().String()); err == nil {
		_, _ = fmtSscan(p, &port)
	}
	b, err := Start(Upstream{Scheme: "http", Host: "127.0.0.1", Port: port, Username: "alice", Password: "s3cret"})
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	client := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(parseURL("http://" + b.Addr())), TLSClientConfig: insecure()}, Timeout: 10 * time.Second}
	resp, err := client.Get(target.URL)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	up.mu.Lock()
	saw := up.saw
	up.mu.Unlock()
	if string(body) != "through-bridge" || saw == "" {
		t.Fatalf("body=%q saw=%q", body, saw)
	}
	// Wrong credentials are refused by the upstream, not silently passed.
	bad, _ := Start(Upstream{Scheme: "http", Host: "127.0.0.1", Port: port, Username: "alice", Password: "wrong"})
	defer bad.Close()
	if resp, err := client.Get("http://" + b.Addr()); err == nil {
		resp.Body.Close()
	}
	c, err := Tunnel(context.Background(), Upstream{Scheme: "http", Host: "127.0.0.1", Port: port, Username: "x", Password: "y"}, target.Listener.Addr().String())
	if err == nil {
		c.Close()
		t.Fatal("tunnel with wrong credentials succeeded")
	}
}

func TestBridgeRelaysPlainHTTPThroughSocks5WithAuth(t *testing.T) {
	// A SOCKS5 server that requires username/password.
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go socks5AuthServer(c)
		}
	}()
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "socks-ok:"+r.URL.Path)
	}))
	defer origin.Close()
	_, portS, _ := net.SplitHostPort(l.Addr().String())
	port := 0
	fmtSscan(portS, &port)
	b, err := Start(Upstream{Scheme: "socks5", Host: "127.0.0.1", Port: port, Username: "u", Password: "p"})
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	client := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(parseURL("http://" + b.Addr()))}, Timeout: 10 * time.Second}
	resp, err := client.Get(origin.URL + "/x")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if string(body) != "socks-ok:/x" {
		t.Fatalf("got %q", body)
	}
}

// socks5AuthServer implements the minimal RFC 1928/1929 flow.
func socks5AuthServer(c net.Conn) {
	defer c.Close()
	var h [2]byte
	if _, err := io.ReadFull(c, h[:]); err != nil || h[0] != 5 {
		return
	}
	n := int(h[1])
	methods := make([]byte, n)
	io.ReadFull(c, methods)
	c.Write([]byte{5, 2})
	var v [2]byte
	if _, err := io.ReadFull(c, v[:]); err != nil || v[0] != 1 {
		return
	}
	ul := make([]byte, int(v[1]))
	io.ReadFull(c, ul)
	var pl [1]byte
	io.ReadFull(c, pl[:])
	pw := make([]byte, int(pl[0]))
	io.ReadFull(c, pw)
	if string(ul) != "u" || string(pw) != "p" {
		c.Write([]byte{1, 1})
		return
	}
	c.Write([]byte{1, 0})
	var r [4]byte
	if _, err := io.ReadFull(c, r[:]); err != nil {
		return
	}
	var host []byte
	switch r[3] {
	case 1:
		host = make([]byte, 4)
		io.ReadFull(c, host)
		host = []byte(net.IP(host).String())
	case 4:
		host = make([]byte, 16)
		io.ReadFull(c, host)
		host = []byte(net.IP(host).String())
	case 3:
		var dl [1]byte
		io.ReadFull(c, dl[:])
		host = make([]byte, int(dl[0]))
		io.ReadFull(c, host)
	default:
		return
	}
	var pb [2]byte
	io.ReadFull(c, pb[:])
	up, err := net.Dial("tcp", net.JoinHostPort(string(host), fmtSprint(int(pb[0])<<8|int(pb[1]))))
	if err != nil {
		c.Write([]byte{5, 1, 0, 1, 0, 0, 0, 0, 0, 0})
		return
	}
	defer up.Close()
	c.Write([]byte{5, 0, 0, 1, 0, 0, 0, 0, 0, 0})
	go io.Copy(up, c)
	io.Copy(c, up)
}

func TestStartRejectsInvalidUpstream(t *testing.T) {
	for _, u := range []Upstream{{Scheme: "ftp", Host: "h", Port: 1}, {Scheme: "http", Host: "h", Port: 0}, {Scheme: "http", Host: "h", Port: 65536}, {Scheme: "http", Host: "bad host", Port: 1}, {Scheme: "http", Host: "not:ipv6", Port: 1}, {Scheme: "http", Host: "h", Port: 1, Username: "a\r\nb"}} {
		if b, err := Start(u); err == nil {
			b.Close()
			t.Fatal("accepted", u)
		}
	}
	if _, err := Tunnel(context.Background(), Upstream{Scheme: "http", Host: "bad host", Port: 80}, "127.0.0.1:80"); err != ErrInvalid {
		t.Fatalf("expected ErrInvalid from Tunnel, got %v", err)
	}
	b, err := Start(Upstream{Scheme: "http", Host: "[::1]", Port: 1080})
	if err != nil {
		t.Fatalf("IPv6 upstream rejected: %v", err)
	}
	b.Close()
}

func TestBridgeForwardsPlainPOSTBodyThroughSocks5(t *testing.T) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go socks5AuthServer(c)
		}
	}()
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		_, _ = io.WriteString(w, r.Method+":"+string(body))
	}))
	defer origin.Close()
	_, portS, _ := net.SplitHostPort(l.Addr().String())
	port := 0
	fmtSscan(portS, &port)
	b, err := Start(Upstream{Scheme: "socks5", Host: "127.0.0.1", Port: port, Username: "u", Password: "p"})
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	client := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(parseURL("http://" + b.Addr()))}, Timeout: 10 * time.Second}
	resp, err := client.Post(origin.URL+"/submit", "text/plain", strings.NewReader("hello-proxy"))
	if err != nil {
		t.Fatal(err)
	}
	got, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if string(got) != "POST:hello-proxy" {
		t.Fatalf("got %q", got)
	}
}

func fmtSscan(s string, p *int) (int, error) { n, err := fmt.Sscan(s, p); return n, err }
func fmtSprint(v int) string                 { return fmt.Sprint(v) }
func parseURL(s string) *url.URL             { u, _ := url.Parse(s); return u }
func insecure() *tls.Config                  { return &tls.Config{InsecureSkipVerify: true} } // test target uses a self-signed certificate

func TestBridgeCloseCancelsContext(t *testing.T) {
	b, err := Start(Upstream{Scheme: "http", Host: "127.0.0.1", Port: 1})
	if err != nil {
		t.Fatal(err)
	}
	if b.ctx.Err() != nil {
		t.Fatal("bridge context canceled before Close")
	}
	if err := b.Close(); err != nil {
		t.Fatal(err)
	}
	if b.ctx.Err() == nil {
		t.Fatal("bridge context not canceled after Close")
	}
}
