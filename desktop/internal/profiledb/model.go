// Package profiledb manages explicitly selected, local preview profiles.
// It does not read legacy files, import credentials, modify browser settings,
// or resolve downloadable/executable paths from user input.
package profiledb

import (
	"encoding/json"
	"errors"
	"github.com/zhu748/OpenBrowser/desktop/internal/kernelcfg"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

type Family string

const (
	Chromium      Family = "chromium"
	Firefox       Family = "firefox"
	schemaVersion        = 2
	maxRows              = 10000
	maxRevisions  uint64 = 1<<53 - 1 // exact on both Go and JS sides
)

var (
	ErrClosed                 = errors.New("preview profile store closed")
	ErrBusy                   = errors.New("preview profile store already open")
	ErrNotFound               = errors.New("preview record not found")
	ErrStale                  = errors.New("preview record revision is stale")
	ErrInvalid                = errors.New("invalid preview record")
	ErrGroupInUse             = errors.New("group still has profiles")
	ErrFamilyChange           = errors.New("create a new profile for a different browser family")
	ErrProfileArchived        = errors.New("preview profile is archived")
	ErrInvalidFingerprint     = errors.New("fingerprint configuration is invalid for this kernel family")
	ErrArchiveTransition      = errors.New("preview profile already has the requested archive state")
	ErrGenerationRequired     = errors.New("kernel pin changes require a verified copy-on-write data generation")
	ErrGenerationUnchanged    = errors.New("selected kernel generation is already pinned")
	ErrCandidatePending       = errors.New("a data generation candidate is already pending for this profile")
	ErrCandidateInvalid       = errors.New("invalid, stale or consumed data generation candidate")
	ErrCandidateValidation    = errors.New("data generation candidate validation failed")
	ErrCorrupt                = errors.New("preview store unavailable; original files were preserved")
	ErrDurabilityUncertain    = errors.New("change published; disk durability could not be confirmed")
	ErrPublicationUnconfirmed = errors.New("preview state publication could not be confirmed; reconcile before retrying")
	ErrCapacity               = errors.New("preview store capacity reached")
	idPattern                 = regexp.MustCompile(`^[0-9a-f]{32}$`)
	versionPattern            = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,119}$`)
	kernelDigestPattern       = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

type Revision = uint64

type Group struct {
	ID       string   `json:"id"`
	Name     string   `json:"name"`
	Revision Revision `json:"revision"`
}

// ProfileDraft contains no arbitrary arguments, fingerprint override, path,
// authentication data, or executable. Version is an explicit release label.
// KernelDigest is the installed generation's archive SHA-256, as verified
// by the trusted service that calls the store. Neither is proof on its own
// that the corresponding generation is installed or safe to run.
type ProfileDraft struct {
	Name         string `json:"name"`
	GroupID      string `json:"groupId"`
	Family       Family `json:"family"`
	Version      string `json:"version"`
	KernelDigest string `json:"kernelDigest"`
}

type Profile struct {
	ID string `json:"id"`
	ProfileDraft
	DataDirID string   `json:"dataDirId"`
	Revision  Revision `json:"revision"`
	// PreviewNumber is generated only by this store; zero means unknown legacy preview metadata.
	PreviewNumber uint64 `json:"previewNumber,omitempty"`
	// Favorite is local display metadata, never a browser setting or pin.
	// Omission in existing schema-2 snapshots means false.
	Favorite bool `json:"favorite,omitempty"`
	// Remark is optional non-sensitive local display text, not a browser
	// setting or credential field. Omission in prior snapshots means empty.
	Remark string `json:"remark,omitempty"`
	// Archived is reversible local metadata. The same data directory and
	// exact pin remain reserved; no browser payload or retired ID changes.
	Archived bool `json:"archived,omitempty"`
	// OpenBlankPage is a local launch preference; absence preserves browser-native
	// startup behavior for existing profiles. It is not an engine preference,
	// URL input, identity override, or a request to change browser profile files.
	OpenBlankPage BlankPagePreference `json:"openBlankPage,omitempty"`
	// Fingerprint is the normalized identity configuration produced by the
	// kernelcfg layer. It is written only on profile creation, an explicit
	// randomize action or an explicit edit; launch never changes it. Absence
	// (older records or cleared) means the kernel's own default behaviour.
	Fingerprint *kernelcfg.Config `json:"fingerprint,omitempty"`
	// ProxyID binds the profile to a proxy record in the proxy store. Empty
	// means a direct connection. The profile store only validates the shape;
	// the trusted backend verifies the referenced record exists.
	ProxyID string `json:"proxyId,omitempty"`
	// ExtensionIDs lists committed packages of the extension store the
	// profile launches with. Only the Chromium family loads extensions
	// through its kernel's public DevTools command; the store refuses the
	// assignment for other families instead of recording a no-op. The
	// wrapper keeps Profile comparable with == for the existing revision
	// checks; it serializes as a plain JSON array.
	ExtensionIDs *ExtensionSet `json:"extensionIds,omitempty"`
}

// ExtensionSet is a digest-shaped, unique, sorted list of package ids.
type ExtensionSet struct {
	IDs []string `json:"-"`
}

// MarshalJSON writes the set as a JSON array (null when absent).
func (e *ExtensionSet) MarshalJSON() ([]byte, error) {
	if e == nil {
		return []byte("null"), nil
	}
	return json.Marshal(e.IDs)
}

// UnmarshalJSON reads a JSON array; it never accepts a non-array shape.
func (e *ExtensionSet) UnmarshalJSON(raw []byte) error {
	var ids []string
	if err := json.Unmarshal(raw, &ids); err != nil {
		return err
	}
	if !validExtensionIDs(ids) {
		return ErrInvalid
	}
	e.IDs = ids
	return nil
}

// Clone returns a deep copy; nil stays nil.
func (e *ExtensionSet) Clone() *ExtensionSet {
	if e == nil {
		return nil
	}
	return &ExtensionSet{IDs: append([]string{}, e.IDs...)}
}

var extensionIDPattern = regexp.MustCompile(`^[0-9a-f]{64}$`)

// ErrExtensionsUnsupported rejects an extension assignment for a kernel
// family whose public interface cannot load unpacked extensions.
var ErrExtensionsUnsupported = errors.New("extensions cannot be loaded for this kernel family")

// validExtensionIDs reports whether ids are unique, sorted digest-shaped
// package identifiers.
func validExtensionIDs(ids []string) bool {
	seen := map[string]bool{}
	for i, id := range ids {
		if !extensionIDPattern.MatchString(id) || seen[id] || (i > 0 && ids[i-1] >= id) {
			return false
		}
		seen[id] = true
	}
	return true
}

// validFingerprint guards the persisted form: a stored configuration must
// validate against its kernel family and match the profile's family, so a
// corrupt or foreign record is refused at load instead of being launched.
func validFingerprint(f *kernelcfg.Config, family Family) bool {
	if f == nil {
		return true
	}
	if f.Family != kernelcfg.Family(family) {
		return false
	}
	return kernelcfg.Validate(*f) == nil
}

type snapshot struct {
	Schema          int                `json:"schema"`
	Groups          map[string]Group   `json:"groups"`
	Profiles        map[string]Profile `json:"profiles"`
	RetiredDataDirs map[string]bool    `json:"retiredDataDirs"`
	// Optional additive schema-2 receipt ledger; absent old snapshots remain
	// byte-compatible. Older previews refuse the new field rather than
	// dropping proof. It contains no raw names or credentials.
	GroupImports groupImportLedger `json:"groupImports,omitempty"`
	// Immutable deduplication and original receipt for explicitly reviewed
	// imported metadata-only profiles; no original source ID or payload.
	ProfileImports profileImportLedger `json:"profileImports,omitempty"`
	// Monotone high-water mark for the new preview sequence, not an old
	// profile number. Never reduced by edits, retirements or browser rollback.
	PreviewNumberHighWater uint64 `json:"previewNumberHighWater,omitempty"`
}

func emptySnapshot() snapshot {
	return snapshot{Schema: schemaVersion, Groups: map[string]Group{}, Profiles: map[string]Profile{}, RetiredDataDirs: map[string]bool{}}
}
func (s snapshot) copy() snapshot {
	n := emptySnapshot()
	for id, g := range s.Groups {
		n.Groups[id] = g
	}
	for id, p := range s.Profiles {
		p.Fingerprint = kernelcfg.CloneConfig(p.Fingerprint)
		p.ExtensionIDs = p.ExtensionIDs.Clone()
		n.Profiles[id] = p
	}
	for id, v := range s.RetiredDataDirs {
		n.RetiredDataDirs[id] = v
	}
	n.GroupImports = copyGroupImports(s.GroupImports)
	n.ProfileImports = copyProfileImports(s.ProfileImports)
	n.PreviewNumberHighWater = s.PreviewNumberHighWater
	return n
}
func validName(name string) bool {
	return utf8.ValidString(name) && strings.TrimSpace(name) != "" && utf8.RuneCountInString(name) <= 100 && strings.IndexFunc(name, unicode.IsControl) < 0
}

// KernelPin identifies a specific verified installed release generation;
// its correspondence to an installed immutable artifact is verified by
// trusted caller services, not by path resolution or arbitrary renderer input.
type KernelPin struct {
	Family       Family
	Version      string
	KernelDigest string
}

func (d ProfileDraft) Pin() KernelPin {
	return KernelPin{Family: d.Family, Version: d.Version, KernelDigest: d.KernelDigest}
}

func validPin(p KernelPin) bool {
	return (p.Family == Chromium || p.Family == Firefox) &&
		versionPattern.MatchString(p.Version) && strings.ContainsAny(p.Version, "0123456789") &&
		!strings.Contains(p.Version, "..") && kernelDigestPattern.MatchString(p.KernelDigest)
}
func validDraft(d ProfileDraft) bool {
	return validName(d.Name) && (d.GroupID == "" || idPattern.MatchString(d.GroupID)) && validPin(d.Pin())
}
func validRevision(rev Revision) bool { return rev > 0 && rev <= maxRevisions }
func checkRevision(current, expected Revision) error {
	if current != expected {
		return ErrStale
	}
	if current == maxRevisions {
		return ErrCapacity
	}
	return nil
}
func (s snapshot) validate() bool {
	if s.Schema != schemaVersion || s.Groups == nil || s.Profiles == nil || s.RetiredDataDirs == nil ||
		len(s.Groups) > maxRows || len(s.Profiles)+len(s.RetiredDataDirs) > maxRows {
		return false
	}
	for id, g := range s.Groups {
		if id != g.ID || !idPattern.MatchString(id) || !validName(g.Name) || !validRevision(g.Revision) {
			return false
		}
	}
	dirs := make(map[string]bool, len(s.Profiles)+len(s.RetiredDataDirs))
	for id, retired := range s.RetiredDataDirs {
		if !retired || !idPattern.MatchString(id) {
			return false
		}
		dirs[id] = true
	}
	for id, p := range s.Profiles {
		if id != p.ID || !idPattern.MatchString(id) || !validDraft(p.ProfileDraft) || !validRevision(p.Revision) || !validRemark(p.Remark) ||
			!idPattern.MatchString(p.DataDirID) || dirs[p.DataDirID] || !validFingerprint(p.Fingerprint, p.Family) || (p.ProxyID != "" && !idPattern.MatchString(p.ProxyID)) || (p.ExtensionIDs != nil && (p.Family != Chromium || p.ExtensionIDs.IDs == nil || !validExtensionIDs(p.ExtensionIDs.IDs))) {
			return false
		}
		if p.GroupID != "" {
			if _, ok := s.Groups[p.GroupID]; !ok {
				return false
			}
		}
		dirs[p.DataDirID] = true
	}
	return s.validatePreviewNumbers() && s.validateGroupImports() && s.validateProfileImports()
}
