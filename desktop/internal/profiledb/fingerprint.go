package profiledb

import (
	"errors"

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
		p.Fingerprint = kernelcfg.CloneConfig(p.Fingerprint)
		return p, nil
	}
	if e := checkRevision(p.Revision, expected); e != nil {
		return Profile{}, e
	}
	p.Fingerprint = kernelcfg.CloneConfig(cfg)
	p.Revision++
	next := s.state.copy()
	next.Profiles[id] = p
	if e := s.commit(next, nil); e != nil && !errors.Is(e, ErrDurabilityUncertain) {
		return Profile{}, e
	}
	return p, nil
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
	if p.ProxyID == proxyID {
		return p, nil
	}
	if e := checkRevision(p.Revision, expected); e != nil {
		return Profile{}, e
	}
	p.ProxyID = proxyID
	p.Revision++
	next := s.state.copy()
	next.Profiles[id] = p
	if e := s.commit(next, nil); e != nil && !errors.Is(e, ErrDurabilityUncertain) {
		return Profile{}, e
	}
	return p, nil
}
