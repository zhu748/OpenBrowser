// Package browserconfig describes reviewed browser settings support. It is a
// conservative catalog, not a launcher, permission grant, or fingerprint API.
package browserconfig

import (
	"errors"
	"regexp"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
)

var (
	ErrInvalid     = errors.New("invalid browser preference configuration")
	ErrUnsupported = errors.New("browser preference not supported by reviewed artifact")
	tagPattern     = regexp.MustCompile(`^[A-Za-z0-9.\-]{1,64}$`)
	digestPattern  = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

// Target describes one immutable release generation. Obtain it from a
// backend-verified installed generation, never a renderer claim.
type Target struct {
	Kernel        kernels.KernelID `json:"kernel"`
	Tag           string           `json:"tag"`
	Platform      kernels.Platform `json:"platform"`
	ArchiveSHA256 string           `json:"archiveSha256"`
	TreeSHA256    string           `json:"treeSha256"`
}

func FromInstalled(v kernels.Installed) Target {
	return Target{v.Ref.Kernel, v.Tag, v.Platform, v.Ref.SHA256, v.TreeSHA256}
}

func (t Target) Valid() bool {
	switch t.Kernel {
	case kernels.FingerprintChromium, kernels.Camoucat:
	default:
		return false
	}
	switch t.Platform.OS {
	case "linux", "windows", "darwin":
	default:
		return false
	}
	switch t.Platform.Arch {
	case "amd64", "arm64", "386":
	default:
		return false
	}
	return tagPattern.MatchString(t.Tag) && digestPattern.MatchString(t.ArchiveSHA256) && digestPattern.MatchString(t.TreeSHA256)
}

// Evidence does not imply support: an upstream document can establish that
// the parent engine has a feature without certifying the exact fork artifact.
type Evidence string

const (
	None       Evidence = "unreviewed"
	Upstream   Evidence = "upstream-documentation"
	Advertised Evidence = "artifact-help"
	// NativeProfileLifecycle records a bounded, historical two-profile
	// native lifecycle observation, not a guarantee of future launches.
	NativeProfileLifecycle Evidence = "native-profile-lifecycle"
	// NativeRestartIntegrityRejected is a bounded historical negative
	// observation. It never describes the current host or authorizes launch.
	NativeRestartIntegrityRejected Evidence = "native-restart-integrity-rejected"
)

type Capability struct {
	Supported bool     `json:"supported"`
	Evidence  Evidence `json:"evidence"`
	Reason    string   `json:"reason"`
}

type Capabilities struct {
	Target           Target `json:"target"`
	ArtifactReviewed bool   `json:"artifactReviewed"`
	// Browser version verification is not proof of profile isolation or
	// the ability to change a preference. It is explicit and separate.
	VersionObserved         string     `json:"versionObserved,omitempty"`
	ManagedProfileDirectory Capability `json:"managedProfileDirectory"`
	UILanguage              Capability `json:"uiLanguage"`
	UITheme                 Capability `json:"uiTheme"`
}

// This matrix records exact verified Linux binaries. It intentionally does
// not infer Windows/macOS (or another archive of the same tag) support.
var chromiumLinux = Target{
	Kernel: kernels.FingerprintChromium, Tag: "158.0.8127.107", Platform: kernels.Platform{OS: "linux", Arch: "amd64"},
	ArchiveSHA256: "c2a1f0aae7e04b66a9e3603275399a15c56fc701658fd9a563e0e075c8050963",
	TreeSHA256:    "c296e527fd6a53647aa75ab3c13acc7d7225f883c63f7265e367e7388b2c750d",
}
var camoucatLinux = Target{
	Kernel: kernels.Camoucat, Tag: "v159.0-beta.54", Platform: kernels.Platform{OS: "linux", Arch: "amd64"},
	ArchiveSHA256: "120c0be0073fb6918fd4af8b0c643cc43454146e39546c59b9b2ae41881e4336",
	TreeSHA256:    "714a52225b64f06c3728dca4e7ca0ce5fcfe737cb531b58f3f4852d1f2b2ef22",
}

func disabled(ev Evidence, reason string) Capability { return Capability{false, ev, reason} }

// Lookup never executes a browser or changes its files. It reports adapter
// evidence (static review or a bounded past native observation), not whether
// a user can manually customize their browser in its own settings. No flags
// or preference keys leave this package.
func Lookup(t Target) Capabilities {
	no := disabled(None, "exact engine, release, platform or payload not reviewed")
	r := Capabilities{Target: t, ManagedProfileDirectory: no, UILanguage: no, UITheme: no}
	switch t {
	case chromiumLinux:
		r.ArtifactReviewed = true
		r.VersionObserved = "Chromium 158.0.8127.107"
		r.ManagedProfileDirectory = disabled(NativeRestartIntegrityRejected, "Ubuntu 22.04 hosted run 53196704696: first owned start and stop confirmed; before second start, installed-tree verification rejected one additional empty directory. Historical observation only; preserve data and do not bypass integrity or automatically retry")
		r.UILanguage = disabled(Upstream, "upstream browser settings and OS behavior documented; adapter UI-locale application not verified")
		r.UITheme = disabled(Upstream, "upstream browser appearance settings documented; adapter theme application and persistence not verified")
	case camoucatLinux:
		r.ArtifactReviewed = true
		r.VersionObserved = "Camoucat Camoucat 159.0-beta.54"
		r.ManagedProfileDirectory = disabled(NativeProfileLifecycle, "exact Linux artifact: two disposable profiles observed through start, independent stop and same-pin/directory restart; not a general launch or preference certification")
		r.UILanguage = disabled(Upstream, "upstream browser language packs documented; adapter UI-locale application not verified")
		r.UITheme = disabled(Upstream, "upstream browser themes documented; adapter theme application and persistence not verified")
	}
	return r
}
