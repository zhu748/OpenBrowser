package profiledb

import (
	"errors"
	"sort"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernelcfg"
)

// SetProfileFingerprint stores an explicit identity change. It is the only
// mutation that writes the identity after creation; callers invoke it solely
// for a user-initiated randomize or edit. A nil configuration clears the
// identity so the profile launches with the kernel's own defaults; the
// previous values remain recoverable from the caller's revision snapshot.
//
// The configuration is validated against the profile's kernel family. A
// configuration for another family is rejected, never coerced. An identical
// configuration is a no-op that returns the unchanged record.
func (s *Store) SetProfileFingerprint(id string, expected Revision, cfg *kernelcfg.Config) (Profile, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if e := s.checkState(); e != nil {
		return Profile{}, e
	}
	p, ok := s.state.Profiles[id]
	if !ok {
		return Profile{}, ErrNotFound
	}
	if p.Revision != expected {
		return Profile{}, ErrStale
	}
	if p.Archived {
		return Profile{}, ErrProfileArchived
	}
	if cfg != nil {
		if cfg.Family != kernelcfg.Family(p.Family) {
			return Profile{}, ErrInvalidFingerprint
		}
		if e := kernelcfg.Validate(*cfg); e != nil {
			return Profile{}, ErrInvalidFingerprint
		}
	}
	if kernelcfg.SameIdentityPtr(p.Fingerprint, cfg) {
		return p.clone(), nil
	}
	if e := checkRevision(p.Revision, expected); e != nil {
		return Profile{}, e
	}
	p.Fingerprint = kernelcfg.CloneConfig(cfg)
	p.Revision++
	next := s.state.copy()
	next.Profiles[id] = p
	e := s.commit(next, nil)
	if e != nil && !errors.Is(e, ErrDurabilityUncertain) {
		return Profile{}, e
	}
	return p.clone(), e
}

// SetProfileProxy binds or unbinds (empty proxyID) a proxy record. The
// referenced record is verified by the caller; this store only validates the
// identifier shape and applies the revision check. Binding an identical value
// is a no-op.
func (s *Store) SetProfileProxy(id string, expected Revision, proxyID string) (Profile, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if e := s.checkState(); e != nil {
		return Profile{}, e
	}
	if proxyID != "" && !idPattern.MatchString(proxyID) {
		return Profile{}, ErrInvalid
	}
	p, ok := s.state.Profiles[id]
	if !ok {
		return Profile{}, ErrNotFound
	}
	if p.Revision != expected {
		return Profile{}, ErrStale
	}
	if p.Archived {
		return Profile{}, ErrProfileArchived
	}
	if p.ProxyID == proxyID {
		return p.clone(), nil
	}
	if e := checkRevision(p.Revision, expected); e != nil {
		return Profile{}, e
	}
	p.ProxyID = proxyID
	p.Revision++
	next := s.state.copy()
	next.Profiles[id] = p
	e := s.commit(next, nil)
	if e != nil && !errors.Is(e, ErrDurabilityUncertain) {
		return Profile{}, e
	}
	return p.clone(), e
}

// SetProfileExtensions replaces the extension assignment of a Chromium
// profile. The trusted backend verifies every package exists; this store
// validates the shape, refuses other kernel families and applies the
// revision check. An identical assignment is a no-op.
func (s *Store) SetProfileExtensions(id string, expected Revision, extensionIDs []string) (Profile, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if e := s.checkState(); e != nil {
		return Profile{}, e
	}
	p, ok := s.state.Profiles[id]
	if !ok {
		return Profile{}, ErrNotFound
	}
	if p.Revision != expected {
		return Profile{}, ErrStale
	}
	if p.Archived {
		return Profile{}, ErrProfileArchived
	}
	set, err := extensionSet(p.Family, extensionIDs)
	if err != nil {
		return Profile{}, err
	}
	if extensionSetsEqual(p.ExtensionIDs, set) {
		return p.clone(), nil
	}
	if e := checkRevision(p.Revision, expected); e != nil {
		return Profile{}, e
	}
	p.ExtensionIDs = set
	p.Revision++
	next := s.state.copy()
	next.Profiles[id] = p
	e := s.commit(next, nil)
	if e != nil && !errors.Is(e, ErrDurabilityUncertain) {
		return Profile{}, e
	}
	return p.clone(), e
}

func extensionSet(family Family, ids []string) (*ExtensionSet, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	if family != Chromium {
		return nil, ErrExtensionsUnsupported
	}
	sorted := append([]string(nil), ids...)
	sort.Strings(sorted)
	if !validExtensionIDs(sorted) {
		return nil, ErrInvalid
	}
	return &ExtensionSet{IDs: sorted}, nil
}

func (p Profile) clone() Profile {
	p.Fingerprint = kernelcfg.CloneConfig(p.Fingerprint)
	if p.ExtensionIDs != nil {
		p.ExtensionIDs = &ExtensionSet{IDs: append([]string(nil), p.ExtensionIDs.IDs...)}
	}
	return p
}

func sameStrings(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// sameProfile compares two records field by field; Profile carries a slice
// (ExtensionIDs) and is therefore not comparable with ==.
func sameProfile(a, b Profile) bool {
	return a.ID == b.ID && a.ProfileDraft == b.ProfileDraft && a.DataDirID == b.DataDirID && a.Revision == b.Revision && a.PreviewNumber == b.PreviewNumber &&
		a.Favorite == b.Favorite && a.Remark == b.Remark && a.Archived == b.Archived && a.OpenBlankPage == b.OpenBlankPage &&
		kernelcfg.SameIdentityPtr(a.Fingerprint, b.Fingerprint) && a.ProxyID == b.ProxyID && extensionSetsEqual(a.ExtensionIDs, b.ExtensionIDs)
}

func extensionSetsEqual(a, b *ExtensionSet) bool {
	if a == nil || b == nil {
		return a == b
	}
	return sameStrings(a.IDs, b.IDs)
}
