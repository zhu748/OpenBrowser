package kernelcfg

import (
	crand "crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"math/rand"
	"strings"
)

// Locale is a coherent language/timezone pair. The timezone matches the
// region of the primary language so a page cannot observe an impossible
// combination such as ja-JP with America/New_York.
type Locale struct {
	Language string `json:"language"`
	Timezone string `json:"timezone"`
	Region   string `json:"region"`
}

// Locales is the public list the frontend offers for selection. It is ordered
// by estimated usage and is intentionally small; every entry is verified to
// be a valid BCP 47 tag and IANA zone by tests.
var Locales = []Locale{
	{"en-US", "America/New_York", "US"},
	{"en-GB", "Europe/London", "GB"},
	{"de-DE", "Europe/Berlin", "DE"},
	{"fr-FR", "Europe/Paris", "FR"},
	{"es-ES", "Europe/Madrid", "ES"},
	{"it-IT", "Europe/Rome", "IT"},
	{"pt-BR", "America/Sao_Paulo", "BR"},
	{"ja-JP", "Asia/Tokyo", "JP"},
	{"zh-CN", "Asia/Shanghai", "CN"},
	{"zh-TW", "Asia/Taipei", "TW"},
	{"ko-KR", "Asia/Seoul", "KR"},
	{"ru-RU", "Europe/Moscow", "RU"},
	{"nl-NL", "Europe/Amsterdam", "NL"},
	{"pl-PL", "Europe/Warsaw", "PL"},
	{"tr-TR", "Europe/Istanbul", "TR"},
	{"id-ID", "Asia/Jakarta", "ID"},
	{"vi-VN", "Asia/Ho_Chi_Minh", "VN"},
	{"th-TH", "Asia/Bangkok", "TH"},
	{"ar-SA", "Asia/Riyadh", "SA"},
	{"hi-IN", "Asia/Kolkata", "IN"},
	{"en-IN", "Asia/Kolkata", "IN"},
	{"en-CA", "America/Toronto", "CA"},
	{"en-AU", "Australia/Sydney", "AU"},
	{"es-MX", "America/Mexico_City", "MX"},
}

// CoresPool is the pool of plausible logical CPU counts.
var CoresPool = []int{4, 6, 8, 8, 12, 12, 16}

// brands are the Fingerprint Chromium user-agent brands with weights that
// roughly follow desktop market share.
var brands = []struct {
	Name   string
	Weight int
}{{"Chrome", 85}, {"Edge", 13}, {"Opera", 1}, {"Vivaldi", 1}}

// Options is the selectable vocabulary exposed to the frontend. The frontend
// never hard-codes kernel specifics.
type Options struct {
	Locales  []Locale `json:"locales"`
	Brands   []string `json:"brands"`
	Cores    []int    `json:"cores"`
	Platform []string `json:"platforms"`
}

// OptionsFor returns the selectable vocabulary of a kernel family.
func OptionsFor(family Family) (Options, error) {
	caps, err := CapabilitiesFor(family)
	if err != nil {
		return Options{}, err
	}
	o := Options{Locales: Locales, Platform: caps.Platforms, Cores: CoresPool}
	if caps.Brand {
		for _, b := range brands {
			o.Brands = append(o.Brands, b.Name)
		}
	}
	return o, nil
}

// Generator creates new identities. It is deterministic for a given seed so a
// generation can be reproduced in tests; the production generator draws its
// seed from the operating system.
type Generator struct {
	rng *rand.Rand
}

// NewGenerator returns a generator seeded from the operating system.
func NewGenerator() (*Generator, error) {
	var b [8]byte
	if _, err := crand.Read(b[:]); err != nil {
		return nil, fmt.Errorf("fingerprint entropy: %w", err)
	}
	return &Generator{rng: rand.New(rand.NewSource(int64(binary.LittleEndian.Uint64(b[:]))))}, nil
}

// NewSeededGenerator returns a generator with a fixed entropy seed for tests.
func NewSeededGenerator(seed int64) *Generator {
	return &Generator{rng: rand.New(rand.NewSource(seed))}
}

// Randomize creates a new, coherent identity for a kernel family. It is the
// only entry point that invents values; it must be called only on profile
// creation, an explicit randomize action or an explicit edit of a dependent
// field.
func (g *Generator) Randomize(family Family) (Config, error) {
	caps, err := CapabilitiesFor(family)
	if err != nil {
		return Config{}, err
	}
	cfg := Config{Schema: Schema, Family: family, Seed: int32(g.rng.Int31())}
	cfg.Platform = g.pickPlatform(family, caps)
	if caps.Brand && g.rng.Intn(100) < 90 {
		cfg.Brand = g.pickBrand()
	}
	cfg.HardwareConcurrency = CoresPool[g.rng.Intn(len(CoresPool))]
	loc := Locales[g.rng.Intn(len(Locales))]
	cfg.Language, cfg.Timezone = loc.Language, loc.Timezone
	if caps.WebRTCPolicy {
		cfg.WebRTC = WebRTCProxyOnly
	}
	if caps.Screen {
		s := screenFor(cfg.Platform)
		cfg.Screen = &s
	}
	if err := Validate(cfg); err != nil {
		return Config{}, fmt.Errorf("generated identity rejected: %w", err)
	}
	return cfg, nil
}

func (g *Generator) pickPlatform(family Family, caps Capabilities) string {
	if !caps.CrossOSRendering {
		// Keep the host platform unless the user explicitly chooses another.
		return HostPlatform()
	}
	// Desktop market share: Windows dominates, then macOS, then Linux.
	switch n := g.rng.Intn(100); {
	case n < 62:
		return "windows"
	case n < 92:
		return "macos"
	default:
		return "linux"
	}
}

func (g *Generator) pickBrand() string {
	total := 0
	for _, b := range brands {
		total += b.Weight
	}
	n := g.rng.Intn(total)
	for _, b := range brands {
		if n < b.Weight {
			return b.Name
		}
		n -= b.Weight
	}
	return brands[0].Name
}

// screenFor returns a plausible screen for a platform.
func screenFor(platform string) Screen {
	switch platform {
	case "windows":
		return Screen{Width: 1920, Height: 1080, AvailWidth: 1920, AvailHeight: 1040, DevicePixelRatio: 1}
	case "macos":
		return Screen{Width: 1440, Height: 900, AvailWidth: 1440, AvailHeight: 875, DevicePixelRatio: 2}
	default:
		return Screen{Width: 1920, Height: 1080, AvailWidth: 1920, AvailHeight: 1050, DevicePixelRatio: 1}
	}
}

// Reconcile completes a user-edited configuration so dependent fields stay
// coherent. It is called on explicit edits only and never invents a new seed.
//   - Changing the language aligns the timezone only when the submitted
//     timezone is still the previous one (the user did not touch it). A
//     timezone the user changed in the same edit is always kept.
//   - Changing the platform refreshes the screen (Firefox) so the screen fits
//     the platform.
//   - Family-specific fields the new family does not support are cleared
//     rather than carried as dead data; the original values remain in the
//     caller's revision history.
func Reconcile(cfg Config, previous Config, caps Capabilities) Config {
	if cfg.Language != previous.Language && cfg.Timezone == previous.Timezone {
		if n, ok := localeOf(cfg.Language); ok {
			cfg.Timezone = n.Timezone
		}
	}
	if cfg.Screen != nil && cfg.Platform != previous.Platform {
		s := screenFor(cfg.Platform)
		cfg.Screen = &s
	}
	if !caps.Brand {
		cfg.Brand, cfg.BrandVersion = "", ""
	}
	if !caps.PlatformVersion {
		cfg.PlatformVersion = ""
	}
	if !caps.WebRTCPolicy {
		cfg.WebRTC = ""
	}
	if !caps.DisableSpoofingEnabled() {
		cfg.DisableSpoofing = nil
	}
	if !caps.Screen {
		cfg.Screen = nil
	}
	return cfg
}

func (c Capabilities) DisableSpoofingEnabled() bool { return len(c.DisableSpoofing) > 0 }

func localeOf(language string) (Locale, bool) {
	for _, l := range Locales {
		if l.Language == language {
			return l, true
		}
	}
	return Locale{}, false
}

// KernelMajorVersion extracts the user-agent version of a kernel release tag:
// v159.0-beta.54 -> 159.0. It returns an error for tags it cannot read rather
// than inventing a version.
func KernelMajorVersion(tag string) (string, error) {
	t := strings.TrimPrefix(strings.TrimSpace(tag), "v")
	if i := strings.IndexAny(t, "-_ "); i >= 0 {
		t = t[:i]
	}
	parts := strings.Split(t, ".")
	if len(parts) < 2 {
		return "", errors.New("unreadable kernel version tag")
	}
	for _, p := range parts[:2] {
		if p == "" {
			return "", errors.New("unreadable kernel version tag")
		}
		for _, r := range p {
			if r < '0' || r > '9' {
				return "", errors.New("unreadable kernel version tag")
			}
		}
	}
	return parts[0] + "." + parts[1], nil
}
