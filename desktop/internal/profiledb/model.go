// Package profiledb manages explicitly selected, local preview profiles.
// It does not read legacy files, import credentials, modify browser settings,
// or resolve downloadable/executable paths from user input.
package profiledb

import (
	"errors"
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
	ErrClosed              = errors.New("preview profile store closed")
	ErrBusy                = errors.New("preview profile store already open")
	ErrNotFound            = errors.New("preview record not found")
	ErrStale               = errors.New("preview record revision is stale")
	ErrInvalid             = errors.New("invalid preview record")
	ErrGroupInUse          = errors.New("group still has profiles")
	ErrFamilyChange        = errors.New("create a new profile for a different browser family")
	ErrCorrupt             = errors.New("preview store unavailable; original files were preserved")
	ErrDurabilityUncertain = errors.New("change published; disk durability could not be confirmed")
	ErrCapacity            = errors.New("preview store capacity reached")
	idPattern              = regexp.MustCompile(`^[0-9a-f]{32}$`)
	versionPattern         = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,119}$`)
	kernelDigestPattern    = regexp.MustCompile(`^[0-9a-f]{64}$`)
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
}

type snapshot struct {
	Schema          int                `json:"schema"`
	Groups          map[string]Group   `json:"groups"`
	Profiles        map[string]Profile `json:"profiles"`
	RetiredDataDirs map[string]bool    `json:"retiredDataDirs"`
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
		n.Profiles[id] = p
	}
	for id, v := range s.RetiredDataDirs {
		n.RetiredDataDirs[id] = v
	}
	return n
}
func validName(name string) bool {
	return utf8.ValidString(name) && strings.TrimSpace(name) != "" && utf8.RuneCountInString(name) <= 100 && strings.IndexFunc(name, unicode.IsControl) < 0
}
func validDraft(d ProfileDraft) bool {
	return validName(d.Name) &&
		(d.GroupID == "" || idPattern.MatchString(d.GroupID)) &&
		(d.Family == Chromium || d.Family == Firefox) &&
		versionPattern.MatchString(d.Version) && strings.ContainsAny(d.Version, "0123456789") &&
		!strings.Contains(d.Version, "..") && kernelDigestPattern.MatchString(d.KernelDigest)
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
		if id != p.ID || !idPattern.MatchString(id) || !validDraft(p.ProfileDraft) || !validRevision(p.Revision) ||
			!idPattern.MatchString(p.DataDirID) || dirs[p.DataDirID] {
			return false
		}
		if p.GroupID != "" {
			if _, ok := s.Groups[p.GroupID]; !ok {
				return false
			}
		}
		dirs[p.DataDirID] = true
	}
	return true
}
