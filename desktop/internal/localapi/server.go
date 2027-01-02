// Package localapi serves an opt-in, read-only metadata API for the Go preview.
// Importing the package has no network, store, process, or background effects.
package localapi

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"time"
)

// Server owns one ephemeral IPv4 loopback listener. The bearer token is
// returned separately so ordinary server diagnostics cannot print it.
type Server struct {
	address string
	api     *apiHandler
	cancel  context.CancelFunc
	done    chan struct{}
}

// Start is the only operation that opens a socket. Its caller must obtain
// explicit opt-in, deliver the token privately and never log it. Nothing is
// persisted. To revoke all clients and rotate the token, call RotateToken or Close.
// Start serves the read-only metadata API.
func Start(parent context.Context, source Source) (*Server, string, error) {
	return StartWithController(parent, source, nil)
}

// StartWithController additionally exposes per-profile operations through
// the controller; the same loopback, token and request rules apply.
func StartWithController(parent context.Context, source Source, controller Controller) (*Server, string, error) {
	if parent == nil || source == nil {
		return nil, "", errors.New("missing local API context or source")
	}
	if err := parent.Err(); err != nil {
		return nil, "", err
	}
	var secret [32]byte
	if _, err := rand.Read(secret[:]); err != nil {
		return nil, "", errors.New("local API token unavailable")
	}
	token := base64.RawURLEncoding.EncodeToString(secret[:])
	var lc net.ListenConfig
	listener, err := lc.Listen(parent, "tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, "", err
	}
	if err := parent.Err(); err != nil {
		_ = listener.Close()
		return nil, "", err
	}
	ctx, cancel := context.WithCancel(parent)
	api := &apiHandler{source: source, controller: controller, authority: listener.Addr().String(), active: make(chan struct{}, 8)}
	api.setTokenDigest(sha256.Sum256([]byte(token)))
	s := &Server{address: listener.Addr().String(), api: api, cancel: cancel, done: make(chan struct{})}
	h := &http.Server{
		Handler: api.handler(3 * time.Second), BaseContext: func(net.Listener) context.Context { return ctx },
		ReadHeaderTimeout: 2 * time.Second, ReadTimeout: 4 * time.Second,
		WriteTimeout: 65 * time.Second, IdleTimeout: 10 * time.Second, MaxHeaderBytes: 8 << 10,
		DisableGeneralOptionsHandler: true, ErrorLog: log.New(io.Discard, "", 0),
	}
	served := make(chan struct{})
	go func() {
		defer close(served)
		_ = h.Serve(withCapacity(listener, 32))
		cancel()
	}()
	go func() {
		<-ctx.Done()
		deadline, stop := context.WithTimeout(context.Background(), 2*time.Second)
		defer stop()
		if err := h.Shutdown(deadline); err != nil {
			_ = h.Close()
		}
		<-served
		close(s.done)
	}()
	return s, token, nil
}

// RotateToken immediately revokes the prior bearer token and returns a new one
// without restarting the loopback listener.
func (s *Server) RotateToken() (string, error) {
	var secret [32]byte
	if _, err := rand.Read(secret[:]); err != nil {
		return "", errors.New("local API token unavailable")
	}
	token := base64.RawURLEncoding.EncodeToString(secret[:])
	s.api.setTokenDigest(sha256.Sum256([]byte(token)))
	return token, nil
}

// Address returns host:port, without a token or URL.
func (s *Server) Address() string { return s.address }

// Done closes when the listener stops and its HTTP connections are drained or closed.
func (s *Server) Done() <-chan struct{} { return s.done }

// Close revokes access. It is safe to call repeatedly or concurrently.
func (s *Server) Close() { s.cancel(); <-s.done }
