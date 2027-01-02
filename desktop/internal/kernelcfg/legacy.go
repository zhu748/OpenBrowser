package kernelcfg

import (
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"strings"
)

// LegacyExportRow is the plaintext projection the legacy application writes
// to its profile export files. The legacy database encrypts every profile
// record as a whole and the export omits the privacy/fingerprint settings,
// so these fields are the only identity hints that can be carried over.
type LegacyExportRow struct {
	OS          string `json:"os"`
	UserAgent   string `json:"userAgent"`
	CoreType    string `json:"coreType"`
	CoreVersion string `json:"coreVersion"`
}

// MigrationNotes lists what a migration could and could not carry over.
type MigrationNotes struct {
	// Carried lists the fields derived from the legacy row.
	Carried []string `json:"carried"`
	// Unsupported lists legacy settings no target kernel exposes; their
	// original values stay in the preserved legacy record.
	Unsupported []string `json:"unsupported"`
	// Regenerated lists fields that received a fresh value because the
	// legacy export does not contain them.
	Regenerated []string `json:"regenerated"`
}

// FromLegacyExport derives a new identity from a legacy export row for a
// kernel family. The platform comes from the legacy OS field when it names a
// desktop platform and is cross-checked against the user-agent token; a
// conflict keeps the OS field and is reported. A valid desktop user-agent
// string can be retained when it agrees with the selected platform. The seed
// is derived deterministically so the same export yields the same identity.
func FromLegacyExport(raw json.RawMessage, family Family) (Config, MigrationNotes, error) {
	var row LegacyExportRow
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &row); err != nil {
			return Config{}, MigrationNotes{}, fmt.Errorf("%w: legacy row: %v", ErrInvalid, err)
		}
	}
	caps, err := CapabilitiesFor(family)
	if err != nil {
		return Config{}, MigrationNotes{}, err
	}
	notes := MigrationNotes{}
	cfg := Config{Schema: Schema, Family: family}
	h := fnv.New32a()
	_, _ = h.Write(raw)
	cfg.Seed = int32(h.Sum32() & 0x7fffffff)
	notes.Regenerated = append(notes.Regenerated, "seed", "hardwareConcurrency", "language", "timezone")
	platform := legacyPlatform(row.OS)
	uaPlatform := platformFromUserAgent(row.UserAgent)
	uaConflicts := uaPlatform != "" && platform != "" && uaPlatform != platform
	if uaConflicts {
		notes.Unsupported = append(notes.Unsupported, "userAgent conflicts with os")
	} else if uaPlatform != "" && platform == "" {
		platform = uaPlatform
		notes.Carried = append(notes.Carried, "platform (from userAgent)")
	} else if platform != "" {
		notes.Carried = append(notes.Carried, "platform (from os)")
	}
	if platform == "" || !contains(caps.Platforms, platform) {
		platform = HostPlatform()
		notes.Regenerated = append(notes.Regenerated, "platform")
	}
	if !caps.CrossOSRendering && platform != HostPlatform() {
		notes.Unsupported = append(notes.Unsupported, "cross-platform identity: this kernel renders only the host platform")
		platform = HostPlatform()
	}
	cfg.Platform = platform
	if row.UserAgent != "" && !uaConflicts {
		if caps.ArbitraryUserAgent && uaPlatform == platform && validUserAgent(row.UserAgent) {
			cfg.UserAgent = row.UserAgent
			notes.Carried = append(notes.Carried, "userAgent")
		} else {
			notes.Unsupported = append(notes.Unsupported, "userAgent incompatible with selected desktop platform")
		}
	}
	for _, legacy := range []string{"fonts", "webgl", "canvas", "audio", "clientRects", "screen", "webrtc", "mediaDevices", "battery", "network", "mac", "deviceName"} {
		notes.Unsupported = append(notes.Unsupported, legacy)
	}
	g := NewSeededGenerator(int64(cfg.Seed))
	cfg.HardwareConcurrency = CoresPool[g.rng.Intn(len(CoresPool))]
	loc := Locales[g.rng.Intn(len(Locales))]
	cfg.Language, cfg.Timezone = loc.Language, loc.Timezone
	if caps.WebRTCPolicy {
		cfg.WebRTC = WebRTCProxyOnly
	}
	if caps.Screen {
		s := screenFor(platform)
		cfg.Screen = &s
	}
	if caps.Brand {
		cfg.Brand = "Chrome"
	}
	if err := Validate(cfg); err != nil {
		return Config{}, MigrationNotes{}, fmt.Errorf("migrated identity rejected: %w", err)
	}
	return cfg, notes, nil
}

var errNoLegacy = errors.New("no legacy row")

func legacyPlatform(os string) string {
	switch strings.ToLower(strings.TrimSpace(os)) {
	case "windows", "win", "win32":
		return "windows"
	case "macos", "mac", "macintosh", "osx", "darwin":
		return "macos"
	case "linux", "ubuntu", "debian", "x11":
		return "linux"
	}
	return ""
}

// platformFromUserAgent reads the desktop OS token of a Chrome or Firefox
// user-agent string. Mobile tokens are ignored: no supported kernel renders
// a mobile identity.
func platformFromUserAgent(ua string) string {
	// Mobile identities are not rendered by any supported kernel.
	if strings.Contains(ua, "iPhone") || strings.Contains(ua, "iPad") || strings.Contains(ua, "Android") || strings.Contains(ua, "Mobile") {
		return ""
	}
	switch {
	case strings.Contains(ua, "Windows"):
		return "windows"
	case strings.Contains(ua, "Macintosh"), strings.Contains(ua, "Mac OS X"):
		return "macos"
	case strings.Contains(ua, "X11"), strings.Contains(ua, "Linux x86_64"):
		return "linux"
	}
	return ""
}
