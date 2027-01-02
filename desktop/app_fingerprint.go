package main

import (
	"errors"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernelcfg"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

// FingerprintCapabilitiesView is what the frontend needs to render the
// identity editor for one kernel family: the native capability matrix, the
// selectable vocabulary and the host platform. Nothing here is a promise
// beyond what the kernel documents.
type FingerprintCapabilitiesView struct {
	Family       string                 `json:"family"`
	Capabilities kernelcfg.Capabilities `json:"capabilities"`
	Options      kernelcfg.Options      `json:"options"`
	HostPlatform string                 `json:"hostPlatform"`
}

// GetKernelFingerprintCapabilities returns the capability matrix and options
// for a kernel family. An unknown family is an error, never an empty matrix.
func (a *App) GetKernelFingerprintCapabilities(family string) (FingerprintCapabilitiesView, error) {
	f := kernelcfg.Family(family)
	caps, err := kernelcfg.CapabilitiesFor(f)
	if err != nil {
		return FingerprintCapabilitiesView{}, err
	}
	options, err := kernelcfg.OptionsFor(f)
	if err != nil {
		return FingerprintCapabilitiesView{}, err
	}
	return FingerprintCapabilitiesView{Family: string(f), Capabilities: caps, Options: options, HostPlatform: kernelcfg.HostPlatform()}, nil
}

// FingerprintMutation is the result of an identity change.
type FingerprintMutation struct {
	Profile             ProfileView       `json:"profile"`
	Fingerprint         *kernelcfg.Config `json:"fingerprint"`
	DurabilityUncertain bool              `json:"durabilityUncertain"`
}

func (a *App) fingerprintResult(p profiledb.Profile, err error) (FingerprintMutation, error) {
	if err != nil && !errors.Is(err, profiledb.ErrDurabilityUncertain) {
		return FingerprintMutation{}, fingerprintBoundaryError(err)
	}
	return FingerprintMutation{Profile: profileView(p), Fingerprint: kernelcfg.CloneConfig(p.Fingerprint), DurabilityUncertain: err != nil}, nil
}

// fingerprintBoundaryError projects store and validation errors to the
// public set the renderer already handles, plus the typed field errors.
func fingerprintBoundaryError(err error) error {
	var fe *kernelcfg.FieldError
	if errors.As(err, &fe) {
		return fe
	}
	return previewBoundaryError(err, profiledb.ErrInvalidFingerprint, profiledb.ErrPublicationUnconfirmed, profiledb.ErrDurabilityUncertain,
		profiledb.ErrStale, profiledb.ErrProfileArchived, profiledb.ErrNotFound, profiledb.ErrInvalid, profiledb.ErrClosed, profiledb.ErrBusy, profiledb.ErrCorrupt)
}

// newIdentity creates a fresh identity for a family using operating-system
// entropy. It never reuses a previous configuration.
func newIdentity(family kernelcfg.Family) (*kernelcfg.Config, error) {
	g, err := kernelcfg.NewGenerator()
	if err != nil {
		return nil, err
	}
	cfg, err := g.Randomize(family)
	if err != nil {
		return nil, fingerprintBoundaryError(err)
	}
	return &cfg, nil
}

// RandomizePreviewProfileFingerprint is the explicit "regenerate" action. It
// is the only way an existing identity is replaced wholesale; the store
// requires the exact current revision so a stale dialog cannot overwrite a
// newer edit.
func (a *App) RandomizePreviewProfileFingerprint(id string, expected uint64) (FingerprintMutation, error) {
	s, err := a.profileStore()
	if err != nil {
		return FingerprintMutation{}, fingerprintBoundaryError(err)
	}
	a.profiles.operations.Lock()
	defer a.profiles.operations.Unlock()
	if err = a.ctx.Err(); err != nil {
		return FingerprintMutation{}, fingerprintBoundaryError(err)
	}
	p, err := s.GetProfile(id)
	if err != nil {
		return FingerprintMutation{}, fingerprintBoundaryError(err)
	}
	if p.Revision != expected {
		return FingerprintMutation{}, profiledb.ErrStale
	}
	cfg, err := newIdentity(kernelcfg.Family(p.Family))
	if err != nil {
		return FingerprintMutation{}, fingerprintBoundaryError(err)
	}
	return a.fingerprintResult(s.SetProfileFingerprint(id, expected, cfg))
}

// SetPreviewProfileFingerprint stores an explicit user edit. The submitted
// configuration is reconciled (dependent fields aligned) and validated against
// the kernel family before it is written; a nil configuration clears the
// identity so the profile launches with kernel defaults. Field-level problems
// are returned as typed kernelcfg.FieldError values.
func (a *App) SetPreviewProfileFingerprint(id string, expected uint64, cfg *kernelcfg.Config) (FingerprintMutation, error) {
	s, err := a.profileStore()
	if err != nil {
		return FingerprintMutation{}, fingerprintBoundaryError(err)
	}
	a.profiles.operations.Lock()
	defer a.profiles.operations.Unlock()
	if err = a.ctx.Err(); err != nil {
		return FingerprintMutation{}, fingerprintBoundaryError(err)
	}
	p, err := s.GetProfile(id)
	if err != nil {
		return FingerprintMutation{}, fingerprintBoundaryError(err)
	}
	if p.Revision != expected {
		return FingerprintMutation{}, profiledb.ErrStale
	}
	if cfg != nil {
		family := kernelcfg.Family(p.Family)
		caps, err := kernelcfg.CapabilitiesFor(family)
		if err != nil {
			return FingerprintMutation{}, fingerprintBoundaryError(err)
		}
		// The record's identity is fixed to its family; a submission for
		// another family is a mismatch, never coerced.
		if cfg.Family != "" && cfg.Family != family {
			return FingerprintMutation{}, &kernelcfg.FieldError{Reason: kernelcfg.ReasonFamily, Detail: string(cfg.Family)}
		}
		submitted := cfg.Clone()
		if submitted.Schema == 0 {
			submitted.Schema = kernelcfg.Schema
		}
		submitted.Family = family
		previous := kernelcfg.Config{Family: family}
		if p.Fingerprint != nil {
			previous = *p.Fingerprint
		} else {
			// First identity for a native-default profile: derive the missing
			// required pieces (seed, screen) explicitly rather than failing.
			fresh, err := newIdentity(family)
			if err != nil {
				return FingerprintMutation{}, fingerprintBoundaryError(err)
			}
			previous = *fresh
			submitted.Seed = fresh.Seed
			if submitted.Platform == "" {
				submitted.Platform = fresh.Platform
			}
			if submitted.Language == "" {
				submitted.Language = fresh.Language
			}
			if family == kernelcfg.Firefox && submitted.HardwareConcurrency == 0 {
				submitted.HardwareConcurrency = fresh.HardwareConcurrency
			}
		}
		normalized := kernelcfg.Reconcile(submitted, previous, caps)
		if err := kernelcfg.Validate(normalized); err != nil {
			return FingerprintMutation{}, fingerprintBoundaryError(err)
		}
		cfg = &normalized
	}
	return a.fingerprintResult(s.SetProfileFingerprint(id, expected, cfg))
}
