// Package kernelcfg is the single kernel-configuration layer of the desktop
// backend. It owns three distinct things that the rest of the application must
// never conflate:
//
//  1. What a kernel family natively supports (Capabilities).
//  2. The normalized, persisted per-profile configuration (Config). It is
//     generated only on explicit request (profile creation, an explicit
//     "randomize" action or an explicit edit) and never at launch.
//  3. The runtime plan (LaunchPlan) derived deterministically from a Config
//     for one specific kernel build. The plan is recomputed on every launch
//     from the stored Config, so a restart, an application upgrade or a kernel
//     upgrade can never silently regenerate or overwrite the stored identity.
//
// Chromium (Fingerprint Chromium) is configured exclusively through its
// documented command-line switches. Firefox (Camoucat) is configured through
// its documented CAMOU_CONFIG_<n> environment variables and Firefox prefs.
// No runtime script injection is performed by this package.
package kernelcfg

import (
	"errors"
	"fmt"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// Family names a browser engine family. The values mirror the store and the
// process supervisor so the frontend never sees a third spelling.
type Family string

const (
	Chromium Family = "chromium"
	Firefox  Family = "firefox"
)

// WebRTCMode selects how much of the host network a page may observe.
type WebRTCMode string

const (
	// WebRTCProxyOnly is the kernel-native default policy: non-proxied UDP is
	// disabled so WebRTC cannot disclose a non-proxied address.
	WebRTCProxyOnly WebRTCMode = "proxy_only"
	// WebRTCDefault leaves the browser's own default behaviour untouched.
	WebRTCDefault WebRTCMode = "default"
)

// Schema is the persisted configuration schema version. A future incompatible
// change must bump it and provide an explicit migration; readers refuse newer
// schemas instead of guessing.
const Schema = 1

// Screen is a logical screen identity in CSS pixels.
type Screen struct {
	Width            int     `json:"width"`
	Height           int     `json:"height"`
	AvailWidth       int     `json:"availWidth"`
	AvailHeight      int     `json:"availHeight"`
	DevicePixelRatio float64 `json:"devicePixelRatio"`
}

// Config is the normalized, kernel-independent identity of one browser
// environment. Family-specific fields are optional and validated against the
// capability matrix of the profile's kernel family.
//
// Seed is the only source of entropy for noise-based fingerprint domains in
// Fingerprint Chromium; Camoucat identities are derived deterministically from
// it as well. Persisting the structured fields is therefore sufficient to
// reproduce the exact same identity on every launch.
type Config struct {
	Schema int    `json:"schema"`
	Family Family `json:"family"`
	Seed   int32  `json:"seed"`
	// Platform is the operating system the identity claims. Fingerprint
	// Chromium accepts windows, macos and linux on every host. The standard
	// Camoucat build only renders its host operating system.
	Platform string `json:"platform"`
	// PlatformVersion is a Fingerprint Chromium only refinement such as
	// "15.2.0" for macOS; empty keeps the kernel default.
	PlatformVersion string `json:"platformVersion,omitempty"`
	// Brand and BrandVersion are Fingerprint Chromium only user-agent brands.
	Brand        string `json:"brand,omitempty"`
	BrandVersion string `json:"brandVersion,omitempty"`
	// UserAgent overrides the HTTP and navigator user agent for compatibility testing.
	// An empty value uses the UA derived from the remaining identity and kernel version.
	UserAgent string `json:"userAgent,omitempty"`
	// HardwareConcurrency is the claimed logical CPU count. Zero means
	// "derive from the seed" for Fingerprint Chromium and is invalid for
	// Camoucat, which needs an explicit value.
	HardwareConcurrency int `json:"hardwareConcurrency,omitempty"`
	// Language is the primary navigator language (BCP 47, e.g. de-DE).
	Language string `json:"language"`
	// Timezone is an IANA zone such as Europe/Berlin. Empty keeps the host
	// zone.
	Timezone string `json:"timezone,omitempty"`
	// WebRTC selects the kernel-native WebRTC IP handling policy.
	WebRTC WebRTCMode `json:"webrtc,omitempty"`
	// DisableSpoofing lists Fingerprint Chromium domains whose spoofing the
	// user explicitly disabled (font, audio, canvas, clientrects, gpu).
	DisableSpoofing []string `json:"disableSpoofing,omitempty"`
	// Screen is the claimed screen. Required for Camoucat (which needs
	// explicit values) and ignored by Fingerprint Chromium, whose screen
	// follows its seed and platform.
	Screen *Screen `json:"screen,omitempty"`
}

// Capabilities declares what one kernel family natively supports through its
// public configuration interface. Anything absent here is not implemented by
// a runtime patch; the frontend hides or disables it instead.
type Capabilities struct {
	Family Family `json:"family"`
	// Platforms lists selectable platform identities for the navigator and
	// HTTP identity.
	Platforms []string `json:"platforms"`
	// CrossOSRendering reports that the kernel also renders fonts, text
	// metrics and canvas like the claimed platform when it differs from the
	// host. The standard Camoucat build does not; its cross-OS identities are
	// consistent at the navigator/header level only.
	CrossOSRendering bool `json:"crossOSRendering"`
	// PlatformVersion, Brand and BrandVersion are Fingerprint Chromium only.
	PlatformVersion bool     `json:"platformVersion"`
	Brand           bool     `json:"brand"`
	Brands          []string `json:"brands"`
	BrandVersion    bool     `json:"brandVersion"`
	// SeedDriven reports that a seed drives noise-based fingerprint domains.
	SeedDriven bool `json:"seedDriven"`
	// HardwareConcurrency, Language, AcceptLanguage and Timezone are explicit
	// switches or config keys of the kernel.
	HardwareConcurrency bool `json:"hardwareConcurrency"`
	Language            bool `json:"language"`
	AcceptLanguage      bool `json:"acceptLanguage"`
	Timezone            bool `json:"timezone"`
	// WebRTCPolicy reports a native non-proxied-UDP restriction.
	WebRTCPolicy bool `json:"webrtcPolicy"`
	// DisableSpoofing lists the domains the kernel can selectively leave
	// unspoofed.
	DisableSpoofing []string `json:"disableSpoofing"`
	// Screen reports that the kernel accepts explicit screen dimensions.
	Screen bool `json:"screen"`
	// Proxy reports a native proxy configuration path without authentication.
	Proxy bool `json:"proxy"`
	// ProxyAuth reports that authenticated proxies can be used at launch.
	// Both families achieve it through the backend's loopback bridge, never
	// by handing credentials to the kernel.
	ProxyAuth bool `json:"proxyAuth"`
	// ArbitraryUserAgent covers the HTTP User-Agent header and navigator.userAgent.
	ArbitraryUserAgent bool `json:"arbitraryUserAgent"`
}

var (
	ErrInvalid         = errors.New("invalid fingerprint configuration")
	ErrUnsupported     = errors.New("configuration is not supported by this kernel")
	ErrUnknownFamily   = errors.New("unknown kernel family")
	ErrFutureSchema    = errors.New("fingerprint configuration schema is newer than this application")
	ErrMissingIdentity = errors.New("fingerprint configuration has no identity")
)

var (
	languageTagPattern = regexp.MustCompile(`^[A-Za-z]{2,3}(-[A-Za-z]{4})?(-([A-Za-z]{2}|[0-9]{3}))?$`)
	platformVersionPat = regexp.MustCompile(`^[0-9]+(\.[0-9]+){0,3}$`)
	brandPattern       = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9 ]{0,31}$`)
	brandVersionPat    = regexp.MustCompile(`^[0-9]+(\.[0-9]+){0,3}$`)
)

// chromiumPlatforms and firefoxHostPlatform are the selectable platform
// identities per family on this host.
func chromiumPlatforms() []string { return []string{"windows", "macos", "linux"} }

// HostPlatform returns the kernel platform name of this host.
func HostPlatform() string {
	switch runtime.GOOS {
	case "windows":
		return "windows"
	case "darwin":
		return "macos"
	default:
		return "linux"
	}
}

// CapabilitiesFor returns the native capability matrix of a kernel family.
// Version-specific differences (for example Fingerprint Chromium before 144)
// are reported by the same matrix; the adapter never guesses beyond it.
func CapabilitiesFor(family Family) (Capabilities, error) {
	switch family {
	case Chromium:
		return Capabilities{
			Family:              Chromium,
			Platforms:           chromiumPlatforms(),
			CrossOSRendering:    true,
			PlatformVersion:     true,
			Brand:               true,
			Brands:              []string{"Chrome", "Edge", "Opera", "Vivaldi", "Chromium"},
			BrandVersion:        true,
			SeedDriven:          true,
			HardwareConcurrency: true,
			Language:            true,
			AcceptLanguage:      true,
			Timezone:            true,
			WebRTCPolicy:        true,
			DisableSpoofing:     []string{"font", "audio", "canvas", "clientrects", "gpu"},
			Screen:              false,
			Proxy:               true,
			ProxyAuth:           true,
			ArbitraryUserAgent:  true,
		}, nil
	case Firefox:
		return Capabilities{
			Family:              Firefox,
			Platforms:           chromiumPlatforms(),
			CrossOSRendering:    false,
			PlatformVersion:     false,
			SeedDriven:          true,
			HardwareConcurrency: true,
			Language:            true,
			AcceptLanguage:      true,
			Timezone:            true,
			WebRTCPolicy:        false,
			DisableSpoofing:     nil,
			Screen:              true,
			Proxy:               true,
			ProxyAuth:           true,
			ArbitraryUserAgent:  true,
		}, nil
	}
	return Capabilities{}, fmt.Errorf("%w: %q", ErrUnknownFamily, string(family))
}

// Validate checks a normalized configuration against the capability matrix of
// its family. It returns a typed error wrapping ErrInvalid or ErrUnsupported
// with a machine-readable reason so the frontend can show exactly which field
// is affected.
type Reason string

const (
	ReasonSchema          Reason = "schema"
	ReasonFamily          Reason = "family"
	ReasonSeed            Reason = "seed"
	ReasonPlatform        Reason = "platform"
	ReasonPlatformVersion Reason = "platformVersion"
	ReasonBrand           Reason = "brand"
	ReasonBrandVersion    Reason = "brandVersion"
	ReasonUserAgent       Reason = "userAgent"
	ReasonCores           Reason = "hardwareConcurrency"
	ReasonLanguage        Reason = "language"
	ReasonTimezone        Reason = "timezone"
	ReasonWebRTC          Reason = "webrtc"
	ReasonDisableSpoofing Reason = "disableSpoofing"
	ReasonScreen          Reason = "screen"
)

// FieldError names the offending field and whether it is merely unsupported
// (hide or disable in the UI) or invalid (fix the value).
type FieldError struct {
	Reason      Reason
	Unsupported bool
	Detail      string
}

// Error carries a language-neutral, parseable token so the frontend can
// classify the field without matching localized text:
// "[fingerprint reason=<reason> unsupported]" or "[fingerprint reason=<reason> invalid]".
func (e *FieldError) Error() string {
	kind := "invalid"
	if e.Unsupported {
		kind = "unsupported"
	}
	return fmt.Sprintf("[fingerprint reason=%s %s] %s: %s", e.Reason, kind, e.Reason, e.Detail)
}

func (e *FieldError) Unwrap() error {
	if e.Unsupported {
		return ErrUnsupported
	}
	return ErrInvalid
}

func unsupported(reason Reason, detail string) error {
	return &FieldError{Reason: reason, Unsupported: true, Detail: detail}
}

func invalid(reason Reason, detail string) error {
	return &FieldError{Reason: reason, Detail: detail}
}

// Validate normalizes nothing; it only reports. Call Normalize first.
func Validate(cfg Config) error {
	if cfg.Schema != Schema {
		if cfg.Schema > Schema {
			return fmt.Errorf("%w: %d > %d", ErrFutureSchema, cfg.Schema, Schema)
		}
		return invalid(ReasonSchema, strconv.Itoa(cfg.Schema))
	}
	caps, err := CapabilitiesFor(cfg.Family)
	if err != nil {
		return invalid(ReasonFamily, string(cfg.Family))
	}
	if cfg.Seed < 0 {
		return invalid(ReasonSeed, "must be a non-negative 31-bit integer")
	}
	if !contains(caps.Platforms, cfg.Platform) {
		return unsupported(ReasonPlatform, cfg.Platform)
	}
	if cfg.PlatformVersion != "" {
		if !caps.PlatformVersion {
			return unsupported(ReasonPlatformVersion, string(cfg.Family))
		}
		if !platformVersionPat.MatchString(cfg.PlatformVersion) {
			return invalid(ReasonPlatformVersion, cfg.PlatformVersion)
		}
	}
	if cfg.Brand != "" {
		if !caps.Brand {
			return unsupported(ReasonBrand, string(cfg.Family))
		}
		if !brandPattern.MatchString(cfg.Brand) {
			return invalid(ReasonBrand, cfg.Brand)
		}
	}
	if cfg.BrandVersion != "" {
		if !caps.BrandVersion {
			return unsupported(ReasonBrandVersion, string(cfg.Family))
		}
		if !brandVersionPat.MatchString(cfg.BrandVersion) {
			return invalid(ReasonBrandVersion, cfg.BrandVersion)
		}
	}
	if cfg.UserAgent != "" {
		if !caps.ArbitraryUserAgent {
			return unsupported(ReasonUserAgent, string(cfg.Family))
		}
		if !validUserAgent(cfg.UserAgent) {
			return invalid(ReasonUserAgent, "use up to 512 printable ASCII characters without surrounding whitespace")
		}
	}
	if cfg.HardwareConcurrency != 0 {
		if !caps.HardwareConcurrency {
			return unsupported(ReasonCores, string(cfg.Family))
		}
		if cfg.HardwareConcurrency < 1 || cfg.HardwareConcurrency > 64 {
			return invalid(ReasonCores, strconv.Itoa(cfg.HardwareConcurrency))
		}
	} else if cfg.Family == Firefox {
		return invalid(ReasonCores, "required for "+string(Firefox))
	}
	if cfg.Language == "" || !languageTagPattern.MatchString(cfg.Language) {
		return invalid(ReasonLanguage, cfg.Language)
	}
	if cfg.Timezone != "" {
		if _, err := time.LoadLocation(cfg.Timezone); err != nil {
			return invalid(ReasonTimezone, cfg.Timezone)
		}
	}
	switch cfg.WebRTC {
	case "", WebRTCProxyOnly:
		if !caps.WebRTCPolicy {
			// The default is only meaningful when the kernel has the policy.
			if cfg.WebRTC == WebRTCProxyOnly {
				return unsupported(ReasonWebRTC, string(cfg.Family))
			}
		}
	case WebRTCDefault:
	default:
		return invalid(ReasonWebRTC, string(cfg.WebRTC))
	}
	for _, d := range cfg.DisableSpoofing {
		if !contains(caps.DisableSpoofing, d) {
			return unsupported(ReasonDisableSpoofing, d)
		}
	}
	if cfg.Screen != nil {
		if !caps.Screen {
			return unsupported(ReasonScreen, string(cfg.Family))
		}
		if err := validateScreen(*cfg.Screen); err != nil {
			return err
		}
	} else if cfg.Family == Firefox {
		return invalid(ReasonScreen, "required for "+string(Firefox))
	}
	return nil
}

func validUserAgent(value string) bool {
	return len(value) <= 512 && strings.TrimSpace(value) == value &&
		strings.IndexFunc(value, func(r rune) bool { return r < ' ' || r > '~' }) == -1
}

func validateScreen(s Screen) error {
	if s.Width < 640 || s.Width > 7680 || s.Height < 480 || s.Height > 4320 {
		return invalid(ReasonScreen, "dimensions out of range")
	}
	if s.AvailWidth <= 0 || s.AvailWidth > s.Width || s.AvailHeight <= 0 || s.AvailHeight > s.Height {
		return invalid(ReasonScreen, "available dimensions exceed the screen")
	}
	if s.DevicePixelRatio < 0.5 || s.DevicePixelRatio > 5 {
		return invalid(ReasonScreen, "device pixel ratio out of range")
	}
	return nil
}

// FieldReason extracts the machine-readable reason of a validation error so
// bindings can project it without parsing text.
func FieldReason(err error) (Reason, bool) {
	var fe *FieldError
	if errors.As(err, &fe) {
		return fe.Reason, fe.Unsupported
	}
	return "", false
}

// AcceptLanguages returns the Accept-Language value for a primary language,
// e.g. de-DE -> "de-DE,de".
func AcceptLanguages(language string) string {
	parts := strings.Split(language, "-")
	if len(parts) < 2 {
		return language
	}
	return language + "," + strings.ToLower(parts[0])
}

func contains(list []string, v string) bool {
	for _, s := range list {
		if s == v {
			return true
		}
	}
	return false
}
