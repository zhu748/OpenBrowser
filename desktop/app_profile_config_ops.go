package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernelcfg"
	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
	"github.com/zhu748/OpenBrowser/desktop/internal/proxies"
)

const (
	profileConfigFormat   = "openbrowser-profile-config"
	profileConfigVersion  = 1
	maxProfileConfigBytes = 256 << 10
)

var (
	errProfileConfigInvalid = errors.New("profile configuration JSON is invalid")
	errKernelGenRequired    = errors.New("verified kernel generation is required")
)

// ProfileConfigSnapshot is the non-secret, portable configuration of one
// profile. It never contains dataDirId, OS paths, proxy credentials, cookies,
// or tokens.
type ProfileConfigSnapshot struct {
	Name          string   `json:"name"`
	Family        string   `json:"family"`
	Version       string   `json:"version,omitempty"`
	KernelDigest  string   `json:"kernelDigest,omitempty"`
	Remark        string   `json:"remark,omitempty"`
	OpenBlankPage bool     `json:"openBlankPage,omitempty"`
	ProxyID       string   `json:"proxyId,omitempty"`
	ExtensionIDs  []string `json:"extensionIds,omitempty"`
}

// ProfileConfigExport wraps one portable profile configuration document.
type ProfileConfigExport struct {
	Format      string                `json:"format"`
	Version     int                   `json:"version"`
	Profile     ProfileConfigSnapshot `json:"profile"`
	Fingerprint *kernelcfg.Config     `json:"fingerprint,omitempty"`
}

// ProfileConfigImportResult reports a profile created from an exported
// configuration document, along with any skipped references or unsupported
// fingerprint fields that were not applied.
type ProfileConfigImportResult struct {
	Profile             ProfileView `json:"profile"`
	DurabilityUncertain bool        `json:"durabilityUncertain"`
	Warnings            []string    `json:"warnings,omitempty"`
	UnsupportedFields   []string    `json:"unsupportedFields,omitempty"`
}

// DuplicatePreviewProfile creates a brand-new environment (fresh ID and
// DataDirID) from an existing profile. When keepFingerprint is true, the
// source identity is cloned exactly; otherwise a fresh random identity is
// generated. The source record's revision must match expected.
func (a *App) DuplicatePreviewProfile(id string, expected uint64, name string, keepFingerprint bool) (ProfileMutation, error) {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" || utf8.RuneCountInString(trimmed) > 100 || strings.IndexFunc(trimmed, unicode.IsControl) >= 0 {
		return ProfileMutation{}, profiledb.ErrInvalid
	}
	s, err := a.profileStore()
	if err != nil {
		return ProfileMutation{}, profileMetadataBoundaryError(err)
	}
	installs, err := a.installStore()
	if err != nil {
		return ProfileMutation{}, err
	}
	verifier, ok := installs.(verifiedInstallStore)
	if !ok {
		return ProfileMutation{}, errors.New("verified inventory unavailable")
	}
	a.profiles.operations.Lock()
	defer a.profiles.operations.Unlock()
	ctx, cancel := context.WithTimeout(a.ctx, 10*time.Minute)
	defer cancel()
	if err = ctx.Err(); err != nil {
		return ProfileMutation{}, err
	}
	src, err := s.GetProfile(id)
	if err != nil {
		return ProfileMutation{}, profileMetadataBoundaryError(err)
	}
	if src.Revision != expected {
		return ProfileMutation{}, profiledb.ErrStale
	}
	if src.Archived {
		return ProfileMutation{}, profiledb.ErrProfileArchived
	}
	kernel, err := familyKernel(string(src.Family))
	if err != nil {
		return ProfileMutation{}, err
	}
	ref := kernels.InstallRef{Kernel: kernel, SHA256: src.KernelDigest}
	installed, err := verifier.Verify(ctx, ref)
	if err != nil {
		return ProfileMutation{}, err
	}
	if installed.Ref != ref || installed.Tag != src.Version || installed.Integrity != "verified" {
		return ProfileMutation{}, errors.New("selected installed release generation is not verified")
	}
	if src.ProxyID != "" {
		ps, err := a.proxyStore()
		if err != nil {
			return ProfileMutation{}, previewBoundaryError(err, errPreviewProfileMetadataUnavailable)
		}
		if _, err := ps.Get(src.ProxyID); err != nil {
			if errors.Is(err, proxies.ErrNotFound) {
				return ProfileMutation{}, ErrProxyNotFound
			}
			return ProfileMutation{}, previewBoundaryError(err, errPreviewProfileMetadataUnavailable)
		}
	}
	var extIDs []string
	if src.ExtensionIDs != nil && len(src.ExtensionIDs.IDs) > 0 {
		if src.Family != profiledb.Chromium {
			return ProfileMutation{}, profiledb.ErrExtensionsUnsupported
		}
		es, err := a.extensionStore()
		if err != nil {
			return ProfileMutation{}, extensionBoundaryError(err)
		}
		for _, xid := range src.ExtensionIDs.IDs {
			if _, err := es.ContentDir(xid); err != nil {
				return ProfileMutation{}, ErrExtensionNotFound
			}
		}
		extIDs = dedupeSorted(src.ExtensionIDs.IDs)
	}
	var identity *kernelcfg.Config
	if keepFingerprint {
		identity = kernelcfg.CloneConfig(src.Fingerprint)
	} else {
		identity, err = newIdentity(kernelcfg.Family(src.Family))
		if err != nil {
			return ProfileMutation{}, fingerprintBoundaryError(err)
		}
	}
	draft := profiledb.ProfileDraft{
		Name:         trimmed,
		GroupID:      src.GroupID,
		Family:       src.Family,
		Version:      src.Version,
		KernelDigest: src.KernelDigest,
	}
	p, err := s.CreateProfileWithFingerprint(draft, identity)
	if err != nil {
		if errors.Is(err, profiledb.ErrDurabilityUncertain) && p.ID != "" {
			return ProfileMutation{Profile: profileView(p), DurabilityUncertain: true}, nil
		}
		return ProfileMutation{}, profileMetadataBoundaryError(err)
	}
	uncertain := false
	applyErr := func(next profiledb.Profile, e error) error {
		if e == nil {
			p = next
			return nil
		}
		if errors.Is(e, profiledb.ErrDurabilityUncertain) {
			if next.ID != "" {
				p = next
			}
			uncertain = true
			return nil
		}
		return e
	}
	if src.ProxyID != "" {
		if e := applyErr(s.SetProfileProxy(p.ID, p.Revision, src.ProxyID)); e != nil {
			return ProfileMutation{Profile: profileView(p), DurabilityUncertain: uncertain}, profileMetadataBoundaryError(e)
		}
	}
	if len(extIDs) > 0 {
		if e := applyErr(s.SetProfileExtensions(p.ID, p.Revision, extIDs)); e != nil {
			return ProfileMutation{Profile: profileView(p), DurabilityUncertain: uncertain}, profileMetadataBoundaryError(e)
		}
	}
	if bool(src.OpenBlankPage) {
		if e := applyErr(s.SetProfileOpenBlankPage(p.ID, p.Revision, true)); e != nil {
			return ProfileMutation{Profile: profileView(p), DurabilityUncertain: uncertain}, profileMetadataBoundaryError(e)
		}
	}
	if src.Remark != "" {
		if e := applyErr(s.SetProfileRemark(p.ID, p.Revision, src.Remark)); e != nil {
			return ProfileMutation{Profile: profileView(p), DurabilityUncertain: uncertain}, profileMetadataBoundaryError(e)
		}
	}
	return ProfileMutation{Profile: profileView(p), DurabilityUncertain: uncertain}, nil
}

// ExportPreviewProfileConfig returns the portable JSON configuration of one
// profile. It never exports dataDirId, local paths, proxy secrets, or cookies.
func (a *App) ExportPreviewProfileConfig(id string) (string, error) {
	if err := a.ctx.Err(); err != nil {
		return "", err
	}
	s, err := a.profileStore()
	if err != nil {
		return "", profileMetadataBoundaryError(err)
	}
	a.profiles.operations.Lock()
	defer a.profiles.operations.Unlock()
	p, err := s.GetProfile(id)
	if err != nil {
		return "", profileMetadataBoundaryError(err)
	}
	var extIDs []string
	if p.ExtensionIDs != nil && len(p.ExtensionIDs.IDs) > 0 {
		extIDs = append([]string{}, p.ExtensionIDs.IDs...)
	}
	doc := ProfileConfigExport{
		Format:  profileConfigFormat,
		Version: profileConfigVersion,
		Profile: ProfileConfigSnapshot{
			Name:          p.Name,
			Family:        string(p.Family),
			Version:       p.Version,
			KernelDigest:  p.KernelDigest,
			Remark:        p.Remark,
			OpenBlankPage: bool(p.OpenBlankPage),
			ProxyID:       p.ProxyID,
			ExtensionIDs:  extIDs,
		},
		Fingerprint: kernelcfg.CloneConfig(p.Fingerprint),
	}
	encoded, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return "", err
	}
	return string(encoded), nil
}

var knownFingerprintKeys = map[string]bool{
	"schema":              true,
	"family":              true,
	"seed":                true,
	"platform":            true,
	"platformVersion":     true,
	"brand":               true,
	"brandVersion":        true,
	"hardwareConcurrency": true,
	"language":            true,
	"timezone":            true,
	"webrtc":              true,
	"disableSpoofing":     true,
	"screen":              true,
}

func parseProfileConfigJSON(rawJSON string) (ProfileConfigSnapshot, map[string]json.RawMessage, []string, error) {
	raw := bytes.TrimPrefix([]byte(rawJSON), []byte{0xef, 0xbb, 0xbf})
	if len(raw) == 0 || len(raw) > maxProfileConfigBytes || !utf8.Valid(raw) {
		return ProfileConfigSnapshot{}, nil, nil, errProfileConfigInvalid
	}
	var envelope map[string]json.RawMessage
	dec := json.NewDecoder(bytes.NewReader(raw))
	if err := dec.Decode(&envelope); err != nil || envelope == nil {
		return ProfileConfigSnapshot{}, nil, nil, errProfileConfigInvalid
	}
	if _, err := dec.Token(); err != io.EOF {
		return ProfileConfigSnapshot{}, nil, nil, errProfileConfigInvalid
	}
	var format string
	var version int
	if json.Unmarshal(envelope["format"], &format) != nil || format != profileConfigFormat {
		return ProfileConfigSnapshot{}, nil, nil, errProfileConfigInvalid
	}
	if json.Unmarshal(envelope["version"], &version) != nil || version != profileConfigVersion {
		return ProfileConfigSnapshot{}, nil, nil, errProfileConfigInvalid
	}
	for key := range envelope {
		switch key {
		case "format", "version", "profile", "fingerprint":
		default:
			return ProfileConfigSnapshot{}, nil, nil, errProfileConfigInvalid
		}
	}
	var snap ProfileConfigSnapshot
	if len(envelope["profile"]) == 0 || json.Unmarshal(envelope["profile"], &snap) != nil {
		return ProfileConfigSnapshot{}, nil, nil, errProfileConfigInvalid
	}
	var unsupported []string
	var fpFields map[string]json.RawMessage
	if fpRaw := bytes.TrimSpace(envelope["fingerprint"]); len(fpRaw) > 0 && !bytes.Equal(fpRaw, []byte("null")) {
		if err := json.Unmarshal(fpRaw, &fpFields); err != nil || fpFields == nil {
			return ProfileConfigSnapshot{}, nil, nil, errProfileConfigInvalid
		}
		for k := range fpFields {
			if !knownFingerprintKeys[k] {
				unsupported = append(unsupported, k)
			}
		}
		sort.Strings(unsupported)
	}
	return snap, fpFields, unsupported, nil
}

// ImportPreviewProfileConfig validates an exported profile config JSON
// document and creates a new environment bound to an installed, verified
// kernel generation of the matching family. Unknown fingerprint keys are
// reported in UnsupportedFields instead of silently pretending they apply;
// missing local proxy/extension references are reported in Warnings and
// skipped safely.
func (a *App) ImportPreviewProfileConfig(rawJSON, nameOverride, groupID, kernelDigest string) (ProfileConfigImportResult, error) {
	snap, fpFields, unsupported, err := parseProfileConfigJSON(rawJSON)
	if err != nil {
		return ProfileConfigImportResult{}, err
	}
	kernel, err := familyKernel(snap.Family)
	if err != nil {
		return ProfileConfigImportResult{}, err
	}
	name := strings.TrimSpace(nameOverride)
	if name == "" {
		name = strings.TrimSpace(snap.Name)
	}
	if name == "" || utf8.RuneCountInString(name) > 100 || strings.IndexFunc(name, unicode.IsControl) >= 0 {
		return ProfileConfigImportResult{}, profiledb.ErrInvalid
	}
	digest := strings.TrimSpace(kernelDigest)
	if digest == "" {
		digest = strings.TrimSpace(snap.KernelDigest)
	}
	if len(digest) != 64 {
		return ProfileConfigImportResult{}, errKernelGenRequired
	}
	s, err := a.profileStore()
	if err != nil {
		return ProfileConfigImportResult{}, profileMetadataBoundaryError(err)
	}
	installs, err := a.installStore()
	if err != nil {
		return ProfileConfigImportResult{}, err
	}
	verifier, ok := installs.(verifiedInstallStore)
	if !ok {
		return ProfileConfigImportResult{}, errors.New("verified inventory unavailable")
	}
	a.profiles.operations.Lock()
	defer a.profiles.operations.Unlock()
	ctx, cancel := context.WithTimeout(a.ctx, 10*time.Minute)
	defer cancel()
	if err = ctx.Err(); err != nil {
		return ProfileConfigImportResult{}, err
	}
	ref := kernels.InstallRef{Kernel: kernel, SHA256: digest}
	installed, err := verifier.Verify(ctx, ref)
	if err != nil {
		return ProfileConfigImportResult{}, err
	}
	if installed.Ref != ref || installed.Integrity != "verified" {
		return ProfileConfigImportResult{}, errors.New("selected installed release generation is not verified")
	}
	if groupID != "" {
		if _, err := s.GetGroup(groupID); err != nil {
			return ProfileConfigImportResult{}, profileMetadataBoundaryError(err)
		}
	}
	var identity *kernelcfg.Config
	if fpFields != nil {
		family := kernelcfg.Family(snap.Family)
		caps, err := kernelcfg.CapabilitiesFor(family)
		if err != nil {
			return ProfileConfigImportResult{}, fingerprintBoundaryError(err)
		}
		known := make(map[string]json.RawMessage, len(fpFields))
		for k, v := range fpFields {
			if knownFingerprintKeys[k] {
				known[k] = v
			}
		}
		knownBytes, err := json.Marshal(known)
		if err != nil {
			return ProfileConfigImportResult{}, errProfileConfigInvalid
		}
		var submitted kernelcfg.Config
		if err := json.Unmarshal(knownBytes, &submitted); err != nil {
			return ProfileConfigImportResult{}, errProfileConfigInvalid
		}
		if submitted.Family != "" && submitted.Family != family {
			return ProfileConfigImportResult{}, &kernelcfg.FieldError{Reason: kernelcfg.ReasonFamily, Detail: string(submitted.Family)}
		}
		submitted.Schema = kernelcfg.Schema
		submitted.Family = family
		// Record capability-unsupported fields explicitly rather than silently dropping.
		if !caps.HardwareConcurrency && submitted.HardwareConcurrency != 0 {
			unsupported = append(unsupported, "hardwareConcurrency")
			submitted.HardwareConcurrency = 0
		}
		if !caps.Screen && submitted.Screen != nil {
			unsupported = append(unsupported, "screen")
			submitted.Screen = nil
		}
		if !caps.Brand && submitted.Brand != "" {
			unsupported = append(unsupported, "brand")
			submitted.Brand = ""
		}
		if !caps.BrandVersion && submitted.BrandVersion != "" {
			unsupported = append(unsupported, "brandVersion")
			submitted.BrandVersion = ""
		}
		if !caps.PlatformVersion && submitted.PlatformVersion != "" {
			unsupported = append(unsupported, "platformVersion")
			submitted.PlatformVersion = ""
		}
		if !caps.Timezone && submitted.Timezone != "" {
			unsupported = append(unsupported, "timezone")
			submitted.Timezone = ""
		}
		if !caps.WebRTCPolicy && submitted.WebRTC != "" {
			unsupported = append(unsupported, "webrtc")
			submitted.WebRTC = ""
		}
		if submitted.Seed == 0 {
			fresh, err := newIdentity(family)
			if err != nil {
				return ProfileConfigImportResult{}, fingerprintBoundaryError(err)
			}
			submitted.Seed = fresh.Seed
		}
		previous := kernelcfg.Config{Family: family, Seed: submitted.Seed, Platform: submitted.Platform, Language: submitted.Language}
		if previous.Platform == "" || previous.Language == "" {
			fresh, err := newIdentity(family)
			if err != nil {
				return ProfileConfigImportResult{}, fingerprintBoundaryError(err)
			}
			if submitted.Platform == "" {
				submitted.Platform = fresh.Platform
				previous.Platform = fresh.Platform
			}
			if submitted.Language == "" {
				submitted.Language = fresh.Language
				previous.Language = fresh.Language
			}
		}
		normalized := kernelcfg.Reconcile(submitted, previous, caps)
		if err := kernelcfg.Validate(normalized); err != nil {
			return ProfileConfigImportResult{}, fingerprintBoundaryError(err)
		}
		identity = &normalized
		if len(unsupported) > 1 {
			sort.Strings(unsupported)
			unsupported = dedupeSorted(unsupported)
		}
	}
	var warnings []string
	proxyToBind := ""
	if snap.ProxyID != "" {
		if ps, err := a.proxyStore(); err == nil {
			if _, err := ps.Get(snap.ProxyID); err == nil {
				proxyToBind = snap.ProxyID
			} else {
				warnings = append(warnings, "proxy_missing")
			}
		} else {
			warnings = append(warnings, "proxy_missing")
		}
	}
	var extToBind []string
	if len(snap.ExtensionIDs) > 0 {
		if profiledb.Family(snap.Family) != profiledb.Chromium {
			warnings = append(warnings, "extensions_unsupported")
		} else if es, err := a.extensionStore(); err == nil {
			missing := false
			for _, xid := range dedupeSorted(snap.ExtensionIDs) {
				if _, err := es.ContentDir(xid); err == nil {
					extToBind = append(extToBind, xid)
				} else {
					missing = true
				}
			}
			if missing {
				warnings = append(warnings, "extension_missing")
			}
		} else {
			warnings = append(warnings, "extension_missing")
		}
	}
	draft := profiledb.ProfileDraft{
		Name:         name,
		GroupID:      groupID,
		Family:       profiledb.Family(snap.Family),
		Version:      installed.Tag,
		KernelDigest: digest,
	}
	p, err := s.CreateProfileWithFingerprint(draft, identity)
	if err != nil {
		if errors.Is(err, profiledb.ErrDurabilityUncertain) && p.ID != "" {
			return ProfileConfigImportResult{Profile: profileView(p), DurabilityUncertain: true, Warnings: warnings, UnsupportedFields: unsupported}, nil
		}
		return ProfileConfigImportResult{}, profileMetadataBoundaryError(err)
	}
	uncertain := false
	applyErr := func(next profiledb.Profile, e error) error {
		if e == nil {
			p = next
			return nil
		}
		if errors.Is(e, profiledb.ErrDurabilityUncertain) {
			if next.ID != "" {
				p = next
			}
			uncertain = true
			return nil
		}
		return e
	}
	if proxyToBind != "" {
		if e := applyErr(s.SetProfileProxy(p.ID, p.Revision, proxyToBind)); e != nil {
			return ProfileConfigImportResult{Profile: profileView(p), DurabilityUncertain: uncertain, Warnings: warnings, UnsupportedFields: unsupported}, profileMetadataBoundaryError(e)
		}
	}
	if len(extToBind) > 0 {
		if e := applyErr(s.SetProfileExtensions(p.ID, p.Revision, extToBind)); e != nil {
			return ProfileConfigImportResult{Profile: profileView(p), DurabilityUncertain: uncertain, Warnings: warnings, UnsupportedFields: unsupported}, profileMetadataBoundaryError(e)
		}
	}
	if snap.OpenBlankPage {
		if e := applyErr(s.SetProfileOpenBlankPage(p.ID, p.Revision, true)); e != nil {
			return ProfileConfigImportResult{Profile: profileView(p), DurabilityUncertain: uncertain, Warnings: warnings, UnsupportedFields: unsupported}, profileMetadataBoundaryError(e)
		}
	}
	if snap.Remark != "" {
		if e := applyErr(s.SetProfileRemark(p.ID, p.Revision, snap.Remark)); e != nil {
			return ProfileConfigImportResult{Profile: profileView(p), DurabilityUncertain: uncertain, Warnings: warnings, UnsupportedFields: unsupported}, profileMetadataBoundaryError(e)
		}
	}
	return ProfileConfigImportResult{
		Profile:             profileView(p),
		DurabilityUncertain: uncertain,
		Warnings:            warnings,
		UnsupportedFields:   unsupported,
	}, nil
}
