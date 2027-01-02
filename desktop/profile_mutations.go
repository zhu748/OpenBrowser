package main

import (
	"context"
	"errors"
	"github.com/zhu748/OpenBrowser/desktop/internal/kernelcfg"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

// Profiles are created against an exact verified install generation. Neither
// arbitrary executable paths nor browser options are accepted from the view.
type verifiedInstallStore interface {
	Verify(context.Context, kernels.InstallRef) (kernels.Installed, error)
}
type ProfileMutation struct {
	Profile             ProfileView `json:"profile"`
	DurabilityUncertain bool        `json:"durabilityUncertain"`
}
type GroupMutation struct {
	Group               profiledb.Group `json:"group"`
	DurabilityUncertain bool            `json:"durabilityUncertain"`
}

func profileResult(p profiledb.Profile, err error) (ProfileMutation, error) {
	if err != nil && !errors.Is(err, profiledb.ErrDurabilityUncertain) {
		return ProfileMutation{}, err
	}
	return ProfileMutation{profileView(p), err != nil}, nil
}
func groupResult(g profiledb.Group, err error) (GroupMutation, error) {
	if err != nil && !errors.Is(err, profiledb.ErrDurabilityUncertain) {
		return GroupMutation{}, err
	}
	return GroupMutation{g, err != nil}, nil
}
func (a *App) CreatePreviewGroup(name string) (GroupMutation, error) {
	s, err := a.profileStore()
	if err != nil {
		return GroupMutation{}, err
	}
	a.profiles.operations.Lock()
	defer a.profiles.operations.Unlock()
	if err = a.ctx.Err(); err != nil {
		return GroupMutation{}, err
	}
	return groupResult(s.CreateGroup(name))
}
func (a *App) RenamePreviewGroup(id string, expected uint64, name string) (GroupMutation, error) {
	s, err := a.profileStore()
	if err != nil {
		return GroupMutation{}, err
	}
	a.profiles.operations.Lock()
	defer a.profiles.operations.Unlock()
	if err = a.ctx.Err(); err != nil {
		return GroupMutation{}, err
	}
	return groupResult(s.UpdateGroup(id, expected, name))
}
func familyKernel(family string) (kernels.KernelID, error) {
	switch profiledb.Family(family) {
	case profiledb.Chromium:
		return kernels.FingerprintChromium, nil
	case profiledb.Firefox:
		return kernels.Camoucat, nil
	}
	return "", errors.New("unsupported profile family")
}
func (a *App) CreatePreviewProfile(name, groupID, family, version, digest string) (ProfileMutation, error) {
	kernel, err := familyKernel(family)
	if err != nil {
		return ProfileMutation{}, err
	}
	s, err := a.profileStore()
	if err != nil {
		return ProfileMutation{}, err
	}
	installs, err := a.installStore()
	if err != nil {
		return ProfileMutation{}, err
	}
	verifier, ok := installs.(verifiedInstallStore)
	if !ok {
		return ProfileMutation{}, errors.New("verified inventory unavailable")
	}
	ctx, cancel := context.WithTimeout(a.ctx, 10*time.Minute)
	defer cancel()
	a.profiles.operations.Lock()
	defer a.profiles.operations.Unlock()
	if err = ctx.Err(); err != nil {
		return ProfileMutation{}, err
	}
	ref := kernels.InstallRef{Kernel: kernel, SHA256: digest}
	installed, err := verifier.Verify(ctx, ref)
	if err != nil {
		return ProfileMutation{}, err
	}
	if installed.Ref != ref || installed.Tag != version || installed.Integrity != "verified" {
		return ProfileMutation{}, errors.New("selected installed release generation is not verified")
	}
	if err = ctx.Err(); err != nil {
		return ProfileMutation{}, err
	}
	// A new environment always receives a freshly generated, persisted
	// identity; it is never derived again at launch.
	identity, err := newIdentity(kernelcfg.Family(family))
	if err != nil {
		return ProfileMutation{}, err
	}
	return profileResult(s.CreateProfileWithFingerprint(profiledb.ProfileDraft{Name: name, GroupID: groupID, Family: profiledb.Family(family), Version: version, KernelDigest: digest}, identity))
}

var errPreviewProfileMetadataUnavailable = errors.New("preview profile metadata unavailable; reconcile before retrying")

func profileMetadataBoundaryError(err error) error {
	return previewBoundaryError(err, errPreviewProfileMetadataUnavailable,
		profiledb.ErrPublicationUnconfirmed, profiledb.ErrDurabilityUncertain, profiledb.ErrStale,
		profiledb.ErrProfileArchived, profiledb.ErrArchiveTransition, profiledb.ErrNotFound, profiledb.ErrInvalid,
		profiledb.ErrClosed, profiledb.ErrBusy, profiledb.ErrCorrupt, profiledb.ErrCapacity,
		profiledb.ErrFamilyChange, profiledb.ErrGenerationRequired, profiledb.ErrGroupInUse)
}
func (a *App) RenamePreviewProfile(id string, expected uint64, name, groupID string) (ProfileMutation, error) {
	s, err := a.profileStore()
	if err != nil {
		return ProfileMutation{}, profileMetadataBoundaryError(err)
	}
	a.profiles.operations.Lock()
	defer a.profiles.operations.Unlock()
	if err = a.ctx.Err(); err != nil {
		return ProfileMutation{}, profileMetadataBoundaryError(err)
	}
	p, err := s.GetProfile(id)
	if err != nil {
		return ProfileMutation{}, profileMetadataBoundaryError(err)
	}
	draft := p.ProfileDraft
	draft.Name = name
	draft.GroupID = groupID
	result, err := profileResult(s.UpdateProfile(id, expected, draft))
	return result, profileMetadataBoundaryError(err)
}
