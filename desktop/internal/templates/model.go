// Package templates stores inert, manually authored local preview templates.
// A record is not an executable plan, browser profile, or launch permission.
package templates

import (
	"errors"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/zhu748/OpenBrowser/desktop/internal/browserconfig"
	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

const (
	maxRecords         = 1000
	maxRevision uint64 = 1<<53 - 1
)

var (
	ErrInvalid                = errors.New("invalid preview template")
	ErrUnsupportedPreference  = errors.New("browser preference is not supported by preview templates")
	ErrFamilyChange           = errors.New("create a separate template for a different browser family")
	ErrStale                  = errors.New("stale preview template revision")
	ErrNotFound               = errors.New("preview template not found")
	ErrCapacity               = errors.New("preview template catalog capacity reached")
	ErrLocked                 = errors.New("preview template catalog already open")
	ErrCorrupt                = errors.New("unrecognized or damaged preview template catalog")
	ErrIO                     = errors.New("preview template catalog unavailable")
	ErrDurability             = errors.New("template update published; durability uncertain")
	ErrPublicationUnconfirmed = errors.New("template deletion publication could not be confirmed")
	ErrClosed                 = errors.New("preview template catalog closed")
	idRE                      = regexp.MustCompile(`^[a-f0-9]{32}$`)
	digestRE                  = regexp.MustCompile(`^[a-f0-9]{64}$`)
	chromiumTag               = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$`)
	geckoTag                  = regexp.MustCompile(`^v([0-9]+(?:\.[0-9]+){1,3})(-(?:alpha|beta|rc)\.[0-9]+)?$`)
)

// Draft only records a display label, remark, exact generation reference and
// bounded browser preference policy. Version is the release tag, KernelDigest
// the archive SHA-256. Neither proves an artifact is installed or verified.
type Draft struct {
	Name         string               `json:"name"`
	Remark       string               `json:"remark"`
	Family       profiledb.Family     `json:"family"`
	Version      string               `json:"version"`
	KernelDigest string               `json:"kernelDigest"`
	Preferences  browserconfig.Config `json:"preferences"`
}
type Record struct {
	ID string `json:"id"`
	Draft
	Revision  uint64 `json:"revision"`
	CreatedAt string `json:"createdAt"`
	UpdatedAt string `json:"updatedAt"`
}

// GenerationRef maps a syntactically valid draft to the native inventory key.
// A caller must look it up through the backend-owned installed store and check
// the exact Tag, platform, integrity and capability policy separately. This
// method never checks storage, downloads, launches or verifies anything.
func (d Draft) GenerationRef() (kernels.InstallRef, error) {
	if len(d.Version) > 64 || len(d.KernelDigest) != 64 || !digestRE.MatchString(d.KernelDigest) {
		return kernels.InstallRef{}, ErrInvalid
	}
	var k kernels.KernelID
	switch d.Family {
	case profiledb.Chromium:
		k = kernels.FingerprintChromium
		if !chromiumTag.MatchString(d.Version) {
			return kernels.InstallRef{}, ErrInvalid
		}
	case profiledb.Firefox:
		k = kernels.Camoucat
		if !geckoTag.MatchString(d.Version) {
			return kernels.InstallRef{}, ErrInvalid
		}
	default:
		return kernels.InstallRef{}, ErrInvalid
	}
	return kernels.InstallRef{Kernel: k, SHA256: d.KernelDigest}, nil
}
func normalize(d Draft) (Draft, error) {
	// Explicit template labels are not credential or URL storage.
	d.Name = strings.TrimSpace(d.Name)
	d.Remark = strings.TrimSpace(d.Remark)
	if !validText(d.Name, 120, false) || !validText(d.Remark, 500, true) {
		return Draft{}, ErrInvalid
	}
	if _, e := d.GenerationRef(); e != nil {
		return Draft{}, e
	}
	if e := d.Preferences.Validate(); e != nil {
		return Draft{}, ErrInvalid
	}
	// Current browserconfig matrix verifies no active preference adapter.
	// Fail closed even for recognized benign options until trusted integration
	// and exact artifact evidence exist; unchanged is the only supported value.
	if d.Preferences != browserconfig.Default() {
		return Draft{}, ErrUnsupportedPreference
	}
	return d, nil
}
func validText(s string, max int, optional bool) bool {
	return len(s) <= max*4 && utf8.ValidString(s) && (optional || s != "") && utf8.RuneCountInString(s) <= max && strings.IndexFunc(s, func(r rune) bool { return unicode.IsControl(r) || unicode.Is(unicode.Bidi_Control, r) || r == '\uFEFF' }) < 0 && !strings.Contains(s, "://")
}
func validTime(s string) bool {
	v, e := time.Parse(time.RFC3339Nano, s)
	return e == nil && !v.IsZero() && v.UTC().Format(time.RFC3339Nano) == s
}
