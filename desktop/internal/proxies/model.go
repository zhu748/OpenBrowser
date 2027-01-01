// Package proxies owns a separate, local preview catalog of manually entered
// proxy metadata. No connection is made, no browser is configured, and no
// legacy file or credential source is discovered.
package proxies

import (
	"errors"
	"net/netip"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

type Protocol string

const (
	HTTP        Protocol = "http"
	HTTPS       Protocol = "https"
	SOCKS4      Protocol = "socks4"
	SOCKS5      Protocol = "socks5"
	maxRecords           = 1000
	maxRevision uint64   = 1<<53 - 1 // exact across the JS bridge
)

var (
	ErrInvalid     = errors.New("invalid preview proxy")
	ErrStale       = errors.New("stale preview proxy revision")
	ErrNotFound    = errors.New("preview proxy not found")
	ErrCapacity    = errors.New("preview proxy catalog capacity reached")
	ErrLocked      = errors.New("preview proxy catalog already open")
	ErrCorrupt     = errors.New("unrecognized or damaged preview proxy catalog")
	ErrKeyRequired = errors.New("trusted proxy credential key required")
	ErrAuthAction  = errors.New("endpoint changes require explicit credential replacement or removal")
	ErrIO          = errors.New("preview proxy catalog unavailable")
	ErrDurability  = errors.New("proxy update published; durability uncertain")
	ErrClosed      = errors.New("preview proxy catalog closed")
	idRE           = regexp.MustCompile(`^[a-f0-9]{32}$`)
	labelRE        = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`)
	numericHost    = regexp.MustCompile(`^[0-9.]+$`)
)

// Draft is all explicit metadata accepted by Create and Update. It has no
// URL, refresh, identity, probe, executable or browser configuration fields.
type Draft struct {
	Name     string   `json:"name"`
	Protocol Protocol `json:"protocol"`
	Host     string   `json:"host"`
	Port     int      `json:"port"`
	Remark   string   `json:"remark"`
}

// View is the only public record projection. Neither username nor password,
// raw proxy URL, encrypted payload, or key material may appear here.
type View struct {
	ID string `json:"id"`
	Draft
	Revision      uint64 `json:"revision"`
	Authenticated bool   `json:"authenticated"`
	CreatedAt     string `json:"createdAt"`
	UpdatedAt     string `json:"updatedAt"`
}

// AuthChange is opaque and cannot serialize credentials. Its zero value
// retains credentials on Update (on Create, there are none to retain).
type AuthChange struct {
	mode           authMode
	user, password string
}
type authMode uint8

const (
	retain authMode = iota
	remove
	replace
)

func RetainAuth() AuthChange { return AuthChange{} }
func ClearAuth() AuthChange  { return AuthChange{mode: remove} }

// SetAuth is for a trusted native caller, never a persisted or Wails DTO.
// Both credential fields are replaced together, even if one is empty.
func SetAuth(username, password string) AuthChange {
	return AuthChange{mode: replace, user: username, password: password}
}
func (AuthChange) String() string   { return "proxy authentication change (redacted)" }
func (AuthChange) GoString() string { return "proxy authentication change (redacted)" }

func normalize(d Draft) (Draft, error) {
	d.Name = strings.TrimSpace(d.Name)
	d.Remark = strings.TrimSpace(d.Remark)
	d.Protocol = Protocol(strings.ToLower(string(d.Protocol)))
	switch d.Protocol {
	case HTTP, HTTPS, SOCKS4, SOCKS5:
	default:
		return Draft{}, ErrInvalid
	}
	if d.Port < 1 || d.Port > 65535 {
		return Draft{}, ErrInvalid
	}
	host, ok := normalizeHost(d.Host)
	if !ok {
		return Draft{}, ErrInvalid
	}
	d.Host = host
	if !validText(d.Name, 120, false) || !validText(d.Remark, 500, true) {
		return Draft{}, ErrInvalid
	}
	return d, nil
}
func validText(s string, maxRunes int, allowEmpty bool) bool {
	// Metadata is deliberately public to the authorized renderer. Never put
	// credentials in a label. Refuse address-like URL strings as labels.
	return len(s) <= maxRunes*4 && utf8.ValidString(s) && (allowEmpty || s != "") && utf8.RuneCountInString(s) <= maxRunes &&
		strings.IndexFunc(s, unicode.IsControl) < 0 && !strings.Contains(s, "://")
}
func normalizeHost(s string) (string, bool) {
	// Reject raw URLs, combined host:port forms, spaces, scoped IPs, and
	// ambiguous non-canonical numeric addresses without resolving anything.
	if len(s) > 255 || strings.TrimSpace(s) != s || s == "" {
		return "", false
	}
	if strings.HasPrefix(s, "[") && strings.HasSuffix(s, "]") {
		v, err := netip.ParseAddr(s[1 : len(s)-1])
		if err != nil || !v.Is6() || v.Zone() != "" || v.Unmap().IsUnspecified() || v.Unmap().IsMulticast() {
			return "", false
		}
		return v.String(), true
	}
	if v, err := netip.ParseAddr(s); err == nil {
		if v.Zone() != "" || v.Unmap().IsUnspecified() || v.Unmap().IsMulticast() {
			return "", false
		}
		return v.String(), true
	}
	if strings.ContainsAny(s, "/\\:@%[]?#") || numericHost.MatchString(s) {
		return "", false
	}
	for i := 0; i < len(s); i++ {
		if s[i] > 127 {
			return "", false
		}
	}
	s = strings.ToLower(s)
	// Domain syntax accepts ASCII DNS labels (including explicit IDN A-labels).
	// A final root dot is preserved because it changes resolver semantics.
	domain := strings.TrimSuffix(s, ".")
	if len(domain) > 253 {
		return "", false
	}
	numeric := true
	for label := range strings.SplitSeq(domain, ".") {
		if !labelRE.MatchString(label) {
			return "", false
		}
		part := label
		base := "0123456789"
		if strings.HasPrefix(part, "0x") {
			part = strings.TrimPrefix(part, "0x")
			base = "0123456789abcdef"
		}
		if part == "" || strings.IndexFunc(part, func(r rune) bool { return !strings.ContainsRune(base, r) }) >= 0 {
			numeric = false
		}
	}
	if numeric {
		return "", false
	}
	return s, true
}
func credentialsValid(protocol Protocol, a AuthChange) bool {
	if a.mode != replace {
		return a.mode == retain || a.mode == remove
	}
	if protocol == SOCKS4 || a.user == "" && a.password == "" {
		return false
	}
	maxBytes := 4096
	if protocol == SOCKS5 {
		maxBytes = 255
	}
	for _, s := range []string{a.user, a.password} {
		if len(s) > maxBytes || !utf8.ValidString(s) || strings.IndexFunc(s, unicode.IsControl) >= 0 {
			return false
		}
	}
	return true
}
func sameEndpoint(a, b Draft) bool {
	return a.Protocol == b.Protocol && a.Host == b.Host && a.Port == b.Port
}
func validTime(s string) bool {
	t, e := time.Parse(time.RFC3339Nano, s)
	return e == nil && !t.IsZero() && t.UTC().Format(time.RFC3339Nano) == s
}
