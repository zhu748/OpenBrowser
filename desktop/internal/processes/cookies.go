package processes

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/gorilla/websocket"
)

// Cookie is one browser cookie in the kernel-neutral representation shared
// by the DevTools and WebDriver BiDi import/export paths. The value is
// included because the user asked for an export; it is never logged.
type Cookie struct {
	Name     string  `json:"name"`
	Value    string  `json:"value"`
	Domain   string  `json:"domain"`
	Path     string  `json:"path"`
	Expires  float64 `json:"expires,omitempty"`
	Size     int     `json:"size,omitempty"`
	HTTPOnly bool    `json:"httpOnly"`
	Secure   bool    `json:"secure"`
	Session  bool    `json:"session"`
	SameSite string  `json:"sameSite,omitempty"`
}

var (
	ErrDevToolsProtocol = errors.New("kernel automation protocol error")
	maxCookieMessage    = int64(64) << 20
)

// call performs one browser-level DevTools command over the browser
// websocket. Only the loopback endpoint of this client is ever dialed.
func (c DevToolsClient) call(ctx context.Context, method string, params any, out any) error {
	version, err := c.get(ctx, "/json/version")
	if err != nil {
		return err
	}
	var v struct {
		WS string `json:"webSocketDebuggerUrl"`
	}
	if err := json.Unmarshal(version, &v); err != nil {
		return ErrDevToolsProtocol
	}
	u, err := url.Parse(v.WS)
	if err != nil || u.Scheme != "ws" || u.Host != "127.0.0.1:"+strconv.Itoa(c.port) {
		return ErrDevToolsProtocol
	}
	dialer := websocket.Dialer{Proxy: nil, HandshakeTimeout: 5 * time.Second}
	conn, _, err := dialer.DialContext(ctx, v.WS, nil)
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
			continue // events arrive before the reply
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

// ExportCookies returns every cookie of the running profile's default
// browser context through the kernel's local automation endpoint.
func (s *Supervisor) ExportCookies(ctx context.Context, profileID string) ([]Cookie, error) {
	if s.isBiDi(profileID) {
		var out []Cookie
		err := s.withBiDi(ctx, profileID, func(ctx context.Context, c *biDiHandle) error {
			var e error
			out, e = biDiExportCookies(ctx, c)
			return e
		})
		return out, err
	}
	c, err := s.devToolsClient(profileID)
	if err != nil {
		return nil, err
	}
	var res struct {
		Cookies []Cookie `json:"cookies"`
	}
	if err := c.call(ctx, "Storage.getCookies", map[string]any{}, &res); err != nil {
		return nil, err
	}
	return res.Cookies, nil
}

const maxImportCookies = 5000

func normalizeCookies(in []Cookie) ([]Cookie, error) {
	if len(in) == 0 || len(in) > maxImportCookies {
		return nil, ErrDevToolsTarget
	}
	out := make([]Cookie, len(in))
	for i, k := range in {
		if k.Name == "" || k.Domain == "" || strings.ContainsAny(k.Name+k.Domain+k.Path, "\r\n") || len(k.Value) > 1<<20 {
			return nil, ErrDevToolsTarget
		}
		if math.IsNaN(k.Expires) || math.IsInf(k.Expires, 0) || k.Expires < 0 {
			return nil, ErrDevToolsTarget
		}
		if k.Path == "" {
			k.Path = "/"
		}
		switch strings.ToLower(k.SameSite) {
		case "", "strict", "lax", "none", "no_restriction":
		default:
			return nil, ErrDevToolsTarget
		}
		out[i] = k
	}
	return out, nil
}

// ImportCookies writes cookies into the running profile's default context.
// Malformed entries are rejected as a whole; nothing is partially applied.
func (s *Supervisor) ImportCookies(ctx context.Context, profileID string, cookies []Cookie) error {
	normalized, err := normalizeCookies(cookies)
	if err != nil {
		return err
	}
	if s.isBiDi(profileID) {
		return s.withBiDi(ctx, profileID, func(ctx context.Context, c *biDiHandle) error {
			return biDiImportCookies(ctx, c, normalized)
		})
	}
	c, err := s.devToolsClient(profileID)
	if err != nil {
		return err
	}
	return c.call(ctx, "Storage.setCookies", map[string]any{"cookies": normalized}, nil)
}
