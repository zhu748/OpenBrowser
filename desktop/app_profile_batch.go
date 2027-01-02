package main

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernelcfg"
	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
	"github.com/zhu748/OpenBrowser/desktop/internal/proxies"
)

// BatchCreateRequest describes a batch of new environments that share one
// verified kernel release, group, proxy and extension assignment. Every
// environment receives its own freshly generated identity; nothing is
// derived again at launch.
type BatchCreateRequest struct {
	Prefix        string   `json:"prefix"`
	Count         int      `json:"count"`
	GroupID       string   `json:"groupId"`
	Family        string   `json:"family"`
	Version       string   `json:"version"`
	Digest        string   `json:"digest"`
	ProxyID       string   `json:"proxyId,omitempty"`
	ExtensionIDs  []string `json:"extensionIds,omitempty"`
	OpenBlankPage *bool    `json:"openBlankPage,omitempty"`
}

// BatchCreateResult lists what the batch produced. Created holds every
// environment committed so far; a failure after the first commit leaves the
// earlier ones in place and is reported with the remaining count.
type BatchCreateResult struct {
	Created             []ProfileView `json:"created"`
	NotCreated          int           `json:"notCreated"`
	DurabilityUncertain bool          `json:"durabilityUncertain"`
}

const maxBatchProfiles = 100

var errBatchInvalid = errors.New("batch request is invalid")

// CreatePreviewProfilesBatch validates the whole request first (kernel
// generation verified, group, proxy and extensions present, names free) and
// then creates the environments one by one. The batch never reuses an
// identity between environments.
func (a *App) CreatePreviewProfilesBatch(req BatchCreateRequest) (BatchCreateResult, error) {
	kernel, err := familyKernel(req.Family)
	if err != nil {
		return BatchCreateResult{}, err
	}
	prefix := strings.TrimSpace(req.Prefix)
	if err := a.ctx.Err(); err != nil {
		return BatchCreateResult{}, err
	}
	if req.Count < 1 || req.Count > maxBatchProfiles || prefix == "" || utf8.RuneCountInString(prefix) > 80 {
		return BatchCreateResult{}, errBatchInvalid
	}
	for _, r := range prefix {
		if r < 0x20 || r == 0x7f {
			return BatchCreateResult{}, errBatchInvalid
		}
	}
	s, err := a.profileStore()
	if err != nil {
		return BatchCreateResult{}, err
	}
	installs, err := a.installStore()
	if err != nil {
		return BatchCreateResult{}, err
	}
	verifier, ok := installs.(verifiedInstallStore)
	if !ok {
		return BatchCreateResult{}, errors.New("verified inventory unavailable")
	}
	a.profiles.operations.Lock()
	defer a.profiles.operations.Unlock()
	ctx, cancel := context.WithTimeout(a.ctx, 10*time.Minute)
	defer cancel()
	if err = ctx.Err(); err != nil {
		return BatchCreateResult{}, err
	}
	// Whole-batch validation before the first commit.
	ref := kernels.InstallRef{Kernel: kernel, SHA256: req.Digest}
	installed, err := verifier.Verify(ctx, ref)
	if err != nil {
		return BatchCreateResult{}, err
	}
	if installed.Ref != ref || installed.Tag != req.Version || installed.Integrity != "verified" {
		return BatchCreateResult{}, errors.New("selected installed release generation is not verified")
	}
	if req.GroupID != "" {
		if _, err := s.GetGroup(req.GroupID); err != nil {
			return BatchCreateResult{}, profileMetadataBoundaryError(err)
		}
	}
	if req.ProxyID != "" {
		ps, err := a.proxyStore()
		if err != nil {
			return BatchCreateResult{}, previewBoundaryError(err, errPreviewProfileMetadataUnavailable)
		}
		if _, err := ps.Get(req.ProxyID); err != nil {
			if errors.Is(err, proxies.ErrNotFound) {
				return BatchCreateResult{}, ErrProxyNotFound
			}
			return BatchCreateResult{}, previewBoundaryError(err, errPreviewProfileMetadataUnavailable)
		}
	}
	ids := dedupeSorted(req.ExtensionIDs)
	if len(ids) > 0 {
		if profiledb.Family(req.Family) != profiledb.Chromium {
			return BatchCreateResult{}, profiledb.ErrExtensionsUnsupported
		}
		store, err := a.extensionStore()
		if err != nil {
			return BatchCreateResult{}, extensionBoundaryError(err)
		}
		for _, xid := range ids {
			if _, err := store.ContentDir(xid); err != nil {
				return BatchCreateResult{}, ErrExtensionNotFound
			}
		}
	}
	existing, err := s.ListProfiles()
	if err != nil {
		return BatchCreateResult{}, profileMetadataBoundaryError(err)
	}
	// ListProfiles includes archived environments; their names stay taken.
	taken := map[string]bool{}
	for _, p := range existing {
		taken[p.Name] = true
	}
	names := make([]string, 0, req.Count)
	for i := 1; i <= req.Count; i++ {
		name := fmt.Sprintf("%s-%d", prefix, i)
		if taken[name] || utf8.RuneCountInString(name) > 100 {
			return BatchCreateResult{}, errBatchInvalid
		}
		taken[name] = true
		names = append(names, name)
	}
	if err = ctx.Err(); err != nil {
		return BatchCreateResult{}, err
	}
	// Creation: each environment gets its own identity; proxy, extensions
	// and the blank-page preference are applied as ordinary revisions.
	var result BatchCreateResult
	var firstErr error
	for _, name := range names {
		identity, err := newIdentity(kernelcfg.Family(req.Family))
		if err != nil {
			firstErr = err
			result.NotCreated = len(names) - len(result.Created)
			break
		}
		p, err := s.CreateProfileWithFingerprint(profiledb.ProfileDraft{Name: name, GroupID: req.GroupID, Family: profiledb.Family(req.Family), Version: req.Version, KernelDigest: req.Digest}, identity)
		if err != nil {
			if errors.Is(err, profiledb.ErrDurabilityUncertain) {
				result.DurabilityUncertain = true
				if p.ID != "" {
					result.Created = append(result.Created, profileView(p))
				}
			}
			firstErr = err
			result.NotCreated = len(names) - len(result.Created)
			break
		}
		if req.ProxyID != "" {
			p, err = s.SetProfileProxy(p.ID, p.Revision, req.ProxyID)
			if err != nil {
				firstErr = err
			}
		}
		if firstErr == nil && len(ids) > 0 {
			p, err = s.SetProfileExtensions(p.ID, p.Revision, ids)
			if err != nil {
				firstErr = err
			}
		}
		if firstErr == nil && req.OpenBlankPage != nil && *req.OpenBlankPage {
			p, err = s.SetProfileOpenBlankPage(p.ID, p.Revision, true)
			if err != nil {
				firstErr = err
			}
		}
		result.Created = append(result.Created, profileView(p))
		if firstErr != nil {
			if errors.Is(firstErr, profiledb.ErrDurabilityUncertain) {
				result.DurabilityUncertain = true
			}
			result.NotCreated = len(names) - len(result.Created)
			break
		}
	}
	if firstErr != nil && !errors.Is(firstErr, profiledb.ErrDurabilityUncertain) {
		return result, profileMetadataBoundaryError(firstErr)
	}
	return result, nil
}

func dedupeSorted(in []string) []string {
	if len(in) == 0 {
		return nil
	}
	cp := append([]string{}, in...)
	sort.Strings(cp)
	out := cp[:0]
	for _, s := range cp {
		if len(out) == 0 || out[len(out)-1] != s {
			out = append(out, s)
		}
	}
	return out
}
