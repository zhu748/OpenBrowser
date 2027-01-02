package kernelcfg

import (
	"fmt"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
)

// Proxy is a normalized proxy endpoint. Authentication is only honoured by
// kernels whose capabilities advertise ProxyAuth; the plan otherwise fails
// explicitly instead of silently dropping the credentials.
type Proxy struct {
	Scheme   string `json:"scheme"` // http, https, socks5
	Host     string `json:"host"`
	Port     int    `json:"port"`
	Username string `json:"username,omitempty"`
	Password string `json:"password,omitempty"`
}

// LaunchPlan is the kernel-public runtime configuration derived from one
// Config for one installed kernel build. It contains only switches, environment
// variables and preference files that the kernel documents. The process
// supervisor consumes it; the frontend never sees or supplies it.
type LaunchPlan struct {
	// Args are appended after the supervisor's own user-data-dir arguments.
	Args []string
	// Env holds "NAME=value" entries set on the browser process.
	Env []string
	// Prefs are Firefox preferences written to user.js inside the profile
	// data directory before launch. Order is deterministic.
	Prefs []Pref
}

// Pref is one Firefox preference. Value is the literal written to user.js:
// a quoted string, an integer, or true/false. Firefox silently ignores a
// preference whose value has the wrong type, so callers must use StrPref,
// IntPref or BoolPref instead of formatting values by hand.
type Pref struct {
	Name  string
	Value string
}

func StrPref(name, value string) Pref { return Pref{Name: name, Value: strconv.Quote(value)} }
func IntPref(name string, value int) Pref {
	return Pref{Name: name, Value: strconv.Itoa(value)}
}
func BoolPref(name string, value bool) Pref {
	if value {
		return Pref{Name: name, Value: "true"}
	}
	return Pref{Name: name, Value: "false"}
}

// Plan derives the runtime plan for a validated configuration. kernelVersion is
// the installed release tag and kernelDir the verified install directory of
// that generation (used for bundled per-platform resources). A nil cfg yields
// the kernel's own default behaviour with no identity switches at all.
func Plan(cfg *Config, kernelVersion, kernelDir string, proxy *Proxy) (LaunchPlan, error) {
	if cfg == nil {
		if proxy != nil {
			return LaunchPlan{}, fmt.Errorf("%w: a proxy requires a fingerprint configuration", ErrInvalid)
		}
		return LaunchPlan{}, nil
	}
	return PlanForFamily(cfg.Family, cfg, kernelVersion, kernelDir, proxy)
}

// PlanForFamily derives the runtime plan for family even when cfg is nil,
// allowing proxy-only launches when a profile uses kernel defaults.
func PlanForFamily(family Family, cfg *Config, kernelVersion, kernelDir string, proxy *Proxy) (LaunchPlan, error) {
	if cfg == nil {
		if proxy == nil {
			return LaunchPlan{}, nil
		}
		switch family {
		case Chromium:
			if proxy.Username != "" || proxy.Password != "" {
				return LaunchPlan{}, fmt.Errorf("%w: Fingerprint Chromium proxies do not authenticate", ErrUnsupported)
			}
			return LaunchPlan{Args: []string{"--proxy-server=" + proxy.URL(), "--proxy-bypass-list=<-loopback>"}}, nil
		case Firefox:
			prefs, err := firefoxProxyPrefs(proxy)
			if err != nil {
				return LaunchPlan{}, err
			}
			return LaunchPlan{Prefs: prefs}, nil
		}
		return LaunchPlan{}, fmt.Errorf("%w: %q", ErrUnknownFamily, string(family))
	}
	if cfg.Family != family {
		return LaunchPlan{}, invalid(ReasonFamily, "does not match profile family")
	}
	if err := Validate(*cfg); err != nil {
		return LaunchPlan{}, err
	}
	switch cfg.Family {
	case Chromium:
		return planChromium(*cfg, proxy)
	case Firefox:
		return planFirefox(*cfg, kernelVersion, kernelDir, proxy)
	}
	return LaunchPlan{}, fmt.Errorf("%w: %q", ErrUnknownFamily, string(cfg.Family))
}

func firefoxProxyPrefs(proxy *Proxy) ([]Pref, error) {
	if proxy == nil {
		return nil, nil
	}
	if proxy.Scheme != "http" && proxy.Scheme != "https" && proxy.Scheme != "socks5" {
		return nil, fmt.Errorf("%w: proxy scheme %q", ErrUnsupported, proxy.Scheme)
	}
	if proxy.Username != "" || proxy.Password != "" {
		return nil, fmt.Errorf("%w: Camoucat proxy authentication is not wired through prefs", ErrUnsupported)
	}
	// Loopback is proxied too, matching Fingerprint Chromium's <-loopback>
	// bypass list and the legacy application.
	prefs := []Pref{IntPref("network.proxy.type", 1), BoolPref("network.proxy.allow_hijacking_localhost", true)}
	if proxy.Scheme == "socks5" {
		prefs = append(prefs, StrPref("network.proxy.socks", proxy.Host), IntPref("network.proxy.socks_port", proxy.Port),
			IntPref("network.proxy.socks_version", 5), BoolPref("network.proxy.socks_remote_dns", true))
	} else {
		prefs = append(prefs, StrPref("network.proxy.http", proxy.Host), IntPref("network.proxy.http_port", proxy.Port),
			StrPref("network.proxy.ssl", proxy.Host), IntPref("network.proxy.ssl_port", proxy.Port))
	}
	return prefs, nil
}

func planChromium(cfg Config, proxy *Proxy) (LaunchPlan, error) {
	if proxy != nil && (proxy.Username != "" || proxy.Password != "") {
		return LaunchPlan{}, fmt.Errorf("%w: Fingerprint Chromium proxies do not authenticate", ErrUnsupported)
	}
	var args []string
	args = append(args, "--fingerprint="+strconv.FormatInt(int64(cfg.Seed), 10))
	args = append(args, "--fingerprint-platform="+cfg.Platform)
	if cfg.PlatformVersion != "" {
		args = append(args, "--fingerprint-platform-version="+cfg.PlatformVersion)
	}
	if cfg.Brand != "" {
		args = append(args, "--fingerprint-brand="+cfg.Brand)
	}
	if cfg.BrandVersion != "" {
		args = append(args, "--fingerprint-brand-version="+cfg.BrandVersion)
	}
	if cfg.UserAgent != "" {
		args = append(args, "--user-agent="+cfg.UserAgent)
	}
	if cfg.HardwareConcurrency != 0 {
		args = append(args, "--fingerprint-hardware-concurrency="+strconv.Itoa(cfg.HardwareConcurrency))
	}
	args = append(args, "--lang="+cfg.Language)
	args = append(args, "--accept-lang="+AcceptLanguages(cfg.Language))
	if cfg.Timezone != "" {
		args = append(args, "--timezone="+cfg.Timezone)
	}
	if cfg.WebRTC == WebRTCProxyOnly {
		args = append(args, "--disable-non-proxied-udp")
	}
	if len(cfg.DisableSpoofing) > 0 {
		args = append(args, "--disable-spoofing="+strings.Join(cfg.DisableSpoofing, ","))
	}
	if proxy != nil {
		args = append(args, "--proxy-server="+proxy.URL(), "--proxy-bypass-list=<-loopback>")
	}
	return LaunchPlan{Args: args}, nil
}

// URL renders the proxy in Chromium's --proxy-server syntax.
func (p Proxy) URL() string {
	host := strings.TrimPrefix(strings.TrimSuffix(p.Host, "]"), "[")
	return p.Scheme + "://" + net.JoinHostPort(host, strconv.Itoa(p.Port))
}

// camouChunkSize mirrors the launcher: Windows reads the environment through
// the ANSI code page, so chunks stay small there.
const camouChunkSize = 32767

const camouChunkSizeWindows = 2047

// planFirefox builds the CAMOU_CONFIG environment and Firefox preferences.
func planFirefox(cfg Config, kernelVersion, kernelDir string, proxy *Proxy) (LaunchPlan, error) {
	if cfg.Screen == nil {
		return LaunchPlan{}, invalid(ReasonScreen, "required for "+string(Firefox))
	}
	version, err := KernelMajorVersion(kernelVersion)
	if err != nil {
		return LaunchPlan{}, fmt.Errorf("kernel version: %w", err)
	}
	identity := FirefoxIdentity(cfg, version)
	keys := make([]string, 0, len(identity))
	for k := range identity {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var b strings.Builder
	b.WriteByte('{')
	for i, k := range keys {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteByte('"')
		b.WriteString(k)
		b.WriteString(`":`)
		b.WriteString(identity[k])
	}
	b.WriteByte('}')
	chunk := camouChunkSize
	if runtime.GOOS == "windows" {
		chunk = camouChunkSizeWindows
	}
	var env []string
	data := b.String()
	for n, i := 1, 0; i < len(data); n++ {
		end := i + chunk
		if end > len(data) {
			end = len(data)
		}
		env = append(env, "CAMOU_CONFIG_"+strconv.Itoa(n)+"="+data[i:end])
		i = end
	}
	if runtime.GOOS == "linux" && kernelDir != "" {
		// The bundled fontconfig of the claimed platform, as the launcher does.
		fcDir := filepath.Join(kernelDir, "fontconfig", cfg.Platform)
		if info, err := os.Stat(fcDir); err == nil && info.IsDir() {
			env = append(env, "FONTCONFIG_PATH="+fcDir)
		}
	}
	prefs := []Pref{
		StrPref("intl.accept_languages", AcceptLanguages(cfg.Language)),
	}
	if proxy != nil {
		proxyPrefs, err := firefoxProxyPrefs(proxy)
		if err != nil {
			return LaunchPlan{}, err
		}
		prefs = append(prefs, proxyPrefs...)
	}
	return LaunchPlan{Env: env, Prefs: prefs}, nil
}

// FirefoxIdentity returns the CAMOU_CONFIG entries (JSON-encoded values) for a
// configuration and a Firefox user-agent version such as "159.0". Every value
// is derived from the stored configuration, so the same configuration always
// produces the same identity.
func FirefoxIdentity(cfg Config, version string) map[string]string {
	p := cfg.Platform
	var ua, oscpu, platform, appVersion string
	switch p {
	case "windows":
		ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:" + version + ") Gecko/20100101 Firefox/" + version
		oscpu = "Windows NT 10.0; Win64; x64"
		platform = "Win32"
		appVersion = "5.0 (Windows)"
	case "macos":
		ua = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:" + version + ") Gecko/20100101 Firefox/" + version
		oscpu = "Intel Mac OS X 10.15"
		platform = "MacIntel"
		appVersion = "5.0 (Macintosh)"
	default:
		ua = "Mozilla/5.0 (X11; Linux x86_64; rv:" + version + ") Gecko/20100101 Firefox/" + version
		oscpu = "Linux x86_64"
		platform = "Linux x86_64"
		appVersion = "5.0 (X11)"
	}
	if cfg.UserAgent != "" {
		ua = cfg.UserAgent
	}
	s := cfg.Screen
	// A maximized window occupies the available screen; the chrome height is
	// the platform's toolbar/title area.
	chrome := 88
	if p == "macos" {
		chrome = 80
	} else if p == "linux" {
		chrome = 75
	}
	innerHeight := s.AvailHeight - chrome
	if innerHeight < 480 {
		innerHeight = 480
	}
	accept := AcceptLanguages(cfg.Language)
	region := ""
	if i := strings.LastIndex(cfg.Language, "-"); i >= 0 {
		region = strings.ToUpper(cfg.Language[i+1:])
	}
	m := map[string]string{
		"navigator.userAgent":           quote(ua),
		"headers.User-Agent":            quote(ua),
		"navigator.platform":            quote(platform),
		"navigator.oscpu":               quote(oscpu),
		"navigator.appVersion":          quote(appVersion),
		"navigator.language":            quote(cfg.Language),
		"headers.Accept-Language":       quote(accept + ";q=0.9"),
		"navigator.hardwareConcurrency": strconv.Itoa(cfg.HardwareConcurrency),
		"navigator.maxTouchPoints":      "0",
		"screen.width":                  strconv.Itoa(s.Width),
		"screen.height":                 strconv.Itoa(s.Height),
		"screen.availWidth":             strconv.Itoa(s.AvailWidth),
		"screen.availHeight":            strconv.Itoa(s.AvailHeight),
		"screen.colorDepth":             "24",
		"screen.pixelDepth":             "24",
		"window.outerWidth":             strconv.Itoa(s.AvailWidth),
		"window.outerHeight":            strconv.Itoa(s.AvailHeight),
		"window.innerWidth":             strconv.Itoa(s.AvailWidth),
		"window.innerHeight":            strconv.Itoa(innerHeight),
		"window.screenX":                "0",
		"window.screenY":                "0",
		"window.devicePixelRatio":       strconv.FormatFloat(s.DevicePixelRatio, 'f', -1, 64),
	}
	if cfg.Timezone != "" {
		m["timezone"] = quote(cfg.Timezone)
	}
	if region != "" {
		primary, _, _ := strings.Cut(cfg.Language, "-")
		m["locale:language"] = quote(strings.ToLower(primary))
		m["locale:region"] = quote(region)
	}
	return m
}

func quote(s string) string {
	return strconv.Quote(s)
}

// MergeArgs appends plan arguments to the supervisor's base arguments while
// refusing any attempt to override a supervisor-owned switch. It is defence in
// depth: the plan is produced by this package, never by the renderer.
func MergeArgs(base, plan []string) ([]string, error) {
	reserved := map[string]bool{"--user-data-dir": true, "--profile": true, "--no-remote": true, "-no-remote": true, "-profile": true, "--remote-debugging-port": true, "--no-sandbox": true}
	for _, a := range plan {
		name := a
		if i := strings.Index(a, "="); i >= 0 {
			name = a[:i]
		}
		if reserved[name] {
			return nil, fmt.Errorf("%w: kernel plan may not set %s", ErrInvalid, name)
		}
	}
	out := make([]string, 0, len(base)+len(plan))
	out = append(out, base...)
	out = append(out, plan...)
	return out, nil
}

// AllowedEnv reports whether an environment variable may be set on a browser
// process by a launch plan.
func AllowedEnv(name string) bool {
	if name == "FONTCONFIG_PATH" {
		return true
	}
	if strings.HasPrefix(name, "CAMOU_CONFIG_") || strings.HasPrefix(name, "CAMOU_PREFS_") {
		suffix := strings.TrimPrefix(strings.TrimPrefix(name, "CAMOU_CONFIG_"), "CAMOU_PREFS_")
		if _, err := strconv.Atoi(suffix); err == nil {
			return true
		}
	}
	return false
}
