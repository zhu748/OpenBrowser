package main

import (
	"context"
	"errors"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
)

// PreviewCookie is one exported cookie. Values are returned only because the
// user explicitly requested an export or supplied an import.
type PreviewCookie struct {
	Name     string  `json:"name"`
	Value    string  `json:"value"`
	Domain   string  `json:"domain"`
	Path     string  `json:"path"`
	Expires  float64 `json:"expires"`
	HTTPOnly bool    `json:"httpOnly"`
	Secure   bool    `json:"secure"`
	Session  bool    `json:"session"`
	SameSite string  `json:"sameSite,omitempty"`
}

var errCookiesUnavailable = errors.New("cookies are available for a running Chromium profile")

type cookieService interface {
	ExportCookies(context.Context, string) ([]processes.Cookie, error)
	ImportCookies(context.Context, string, []processes.Cookie) error
}

func (a *App) cookieService() (cookieService, error) {
	a.processes.mu.Lock()
	m := a.processes.manager
	a.processes.mu.Unlock()
	c, ok := m.(cookieService)
	if !ok || m == nil {
		return nil, errCookiesUnavailable
	}
	return c, nil
}

// ExportPreviewProfileCookies returns the cookies of a running Chromium
// profile's default context.
func (a *App) ExportPreviewProfileCookies(id string) ([]PreviewCookie, error) {
	c, err := a.cookieService()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(a.ctx, 30*time.Second)
	defer cancel()
	cookies, err := c.ExportCookies(ctx, id)
	if err != nil {
		return nil, publicPreviewProcessError(err, errPreviewLaunchUnavailable)
	}
	out := make([]PreviewCookie, 0, len(cookies))
	for _, k := range cookies {
		out = append(out, PreviewCookie{Name: k.Name, Value: k.Value, Domain: k.Domain, Path: k.Path, Expires: k.Expires, HTTPOnly: k.HTTPOnly, Secure: k.Secure, Session: k.Session, SameSite: k.SameSite})
	}
	return out, nil
}

// ImportPreviewProfileCookies writes cookies into a running Chromium profile.
// The whole set is validated before anything is applied.
func (a *App) ImportPreviewProfileCookies(id string, cookies []PreviewCookie) error {
	c, err := a.cookieService()
	if err != nil {
		return err
	}
	in := make([]processes.Cookie, 0, len(cookies))
	for _, k := range cookies {
		in = append(in, processes.Cookie{Name: k.Name, Value: k.Value, Domain: k.Domain, Path: k.Path, Expires: k.Expires, HTTPOnly: k.HTTPOnly, Secure: k.Secure, Session: k.Session, SameSite: k.SameSite})
	}
	ctx, cancel := context.WithTimeout(a.ctx, 30*time.Second)
	defer cancel()
	return publicPreviewProcessError(c.ImportCookies(ctx, id, in), errPreviewLaunchUnavailable)
}
