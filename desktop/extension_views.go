package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"path/filepath"
	"sync"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/extensions"
)

type extensionPicker func(kind string) (string, error)
type extensionState struct {
	mu        sync.Mutex
	store     *extensions.Store
	pick      extensionPicker
	busy      bool
	candidate *extensions.Candidate
	token     string
}

// ErrExtensionNotFound marks an assigned package that is not committed.
var ErrExtensionNotFound = errors.New("extension package not found")

type ExtensionView struct {
	ID         string              `json:"id"`
	SHA256     string              `json:"sha256"`
	Source     string              `json:"source"`
	Metadata   extensions.Metadata `json:"metadata"`
	FileCount  int                 `json:"fileCount"`
	SizeBytes  int64               `json:"sizeBytes"`
	ImportedAt string              `json:"importedAt"`
}
type ExtensionSelection struct {
	Token     string         `json:"token,omitempty"`
	Extension *ExtensionView `json:"extension,omitempty"`
	Cancelled bool           `json:"cancelled"`
}
type ExtensionImportResult struct {
	Extension           ExtensionView `json:"extension"`
	Duplicate           bool          `json:"duplicate"`
	DurabilityUncertain bool          `json:"durabilityUncertain"`
}

func extensionView(r extensions.Record) ExtensionView {
	return ExtensionView{r.ID, r.SHA256, string(r.Source), r.Metadata, r.FileCount, r.SizeBytes, r.ImportedAt.UTC().Format(time.RFC3339Nano)}
}
func (a *App) setExtensionPicker(p extensionPicker) {
	s := a.extensions
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pick = p
}
func (a *App) extensionStore() (*extensions.Store, error) {
	s := a.extensions
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := a.ctx.Err(); err != nil {
		return nil, extensionBoundaryError(err)
	}
	if s.store != nil {
		return s.store, nil
	}
	root, err := previewDataRoot()
	if err != nil {
		return nil, extensionBoundaryError(err)
	}
	s.store, err = extensions.New(filepath.Join(root, "extensions"))
	return s.store, extensionBoundaryError(err)
}
func (a *App) ListPreviewExtensions() ([]ExtensionView, error) {
	s, err := a.extensionStore()
	if err != nil {
		return nil, extensionBoundaryError(err)
	}
	ctx, cancel := context.WithTimeout(a.ctx, 30*time.Second)
	defer cancel()
	rows, err := s.List(ctx)
	if err != nil {
		return nil, extensionBoundaryError(err)
	}
	out := make([]ExtensionView, 0, len(rows))
	for _, r := range rows {
		out = append(out, extensionView(r))
	}
	return out, nil
}

// SelectPreviewExtension invokes a trusted native chooser, then stages an
// inert package. The renderer is never allowed to supply a filesystem path.
func (a *App) SelectPreviewExtension(kind string) (ExtensionSelection, error) {
	if kind != "file" && kind != "directory" {
		return ExtensionSelection{}, errors.New("unsupported local selection type")
	}
	if err := a.ctx.Err(); err != nil {
		return ExtensionSelection{}, extensionBoundaryError(err)
	}
	state := a.extensions
	state.mu.Lock()
	if state.busy || state.candidate != nil {
		state.mu.Unlock()
		return ExtensionSelection{}, errors.New("finish or cancel the current extension selection first")
	}
	p := state.pick
	if p == nil {
		state.mu.Unlock()
		return ExtensionSelection{}, errors.New("native extension file selection unavailable")
	}
	state.busy = true
	state.mu.Unlock()
	defer func() { state.mu.Lock(); state.busy = false; state.mu.Unlock() }()
	selected, err := p(kind)
	if err != nil {
		return ExtensionSelection{}, extensionBoundaryError(err)
	}
	if selected == "" {
		return ExtensionSelection{Cancelled: true}, nil
	}
	if err = a.ctx.Err(); err != nil {
		return ExtensionSelection{}, extensionBoundaryError(err)
	}
	store, err := a.extensionStore()
	if err != nil {
		return ExtensionSelection{}, extensionBoundaryError(err)
	}
	ctx, cancel := context.WithTimeout(a.ctx, 10*time.Minute)
	defer cancel()
	candidate, err := store.PrepareImport(ctx, selected)
	if err != nil {
		return ExtensionSelection{}, extensionBoundaryError(err)
	}
	var random [16]byte
	if _, err = rand.Read(random[:]); err != nil {
		_ = store.CancelImport(candidate)
		return ExtensionSelection{}, extensionBoundaryError(err)
	}
	token := hex.EncodeToString(random[:])
	v := extensionView(candidate.Record())
	state.mu.Lock()
	defer state.mu.Unlock()
	if a.ctx.Err() != nil {
		_ = store.CancelImport(candidate)
		return ExtensionSelection{}, extensionBoundaryError(a.ctx.Err())
	}
	state.candidate = candidate
	state.token = token
	return ExtensionSelection{Token: token, Extension: &v}, nil
}
func (a *App) takeExtensionCandidate(token string) (*extensions.Store, *extensions.Candidate, error) {
	s := a.extensions
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.busy || token == "" || token != s.token || s.candidate == nil || s.store == nil {
		return nil, nil, extensions.ErrInvalidCandidate
	}
	c := s.candidate
	s.candidate = nil
	s.token = ""
	s.busy = true
	return s.store, c, nil
}
func (a *App) endExtensionOperation() { s := a.extensions; s.mu.Lock(); s.busy = false; s.mu.Unlock() }
func (a *App) CommitPreviewExtensionImport(token string) (ExtensionImportResult, error) {
	s, c, err := a.takeExtensionCandidate(token)
	if err != nil {
		return ExtensionImportResult{}, extensionBoundaryError(err)
	}
	defer a.endExtensionOperation()
	ctx, cancel := context.WithTimeout(a.ctx, 10*time.Minute)
	defer cancel()
	r, err := s.CommitImport(ctx, c)
	if err != nil && !errors.Is(err, extensions.ErrCommitDurability) {
		return ExtensionImportResult{}, extensionBoundaryError(err)
	}
	return ExtensionImportResult{extensionView(r.Record), r.Duplicate, err != nil}, nil
}
func (a *App) CancelPreviewExtensionImport(token string) error {
	s, c, err := a.takeExtensionCandidate(token)
	if err != nil {
		return extensionBoundaryError(err)
	}
	defer a.endExtensionOperation()
	return extensionBoundaryError(s.CancelImport(c))
}

// VerifyPreviewExtension re-checks a committed extension's record and manifest.
func (a *App) VerifyPreviewExtension(id string) (ExtensionView, error) {
	s, err := a.extensionStore()
	if err != nil {
		return ExtensionView{}, extensionBoundaryError(err)
	}
	ctx, cancel := context.WithTimeout(a.ctx, 30*time.Second)
	defer cancel()
	r, err := s.Verify(ctx, id)
	if err != nil {
		return ExtensionView{}, extensionBoundaryError(err)
	}
	return extensionView(r), nil
}

// RemovePreviewExtension deletes an unassigned extension package from the local store.
func (a *App) RemovePreviewExtension(id string) error {
	if err := a.ctx.Err(); err != nil {
		return extensionBoundaryError(err)
	}
	if ps, err := a.profileStore(); err == nil {
		if rows, err := ps.ListProfiles(); err == nil {
			for _, p := range rows {
				if p.ExtensionIDs == nil {
					continue
				}
				for _, eid := range p.ExtensionIDs.IDs {
					if eid == id {
						return errors.New("extension is assigned to an active profile")
					}
				}
			}
		}
	}
	s, err := a.extensionStore()
	if err != nil {
		return extensionBoundaryError(err)
	}
	ctx, cancel := context.WithTimeout(a.ctx, 30*time.Second)
	defer cancel()
	return extensionBoundaryError(s.Remove(ctx, id))
}
func (a *App) closeExtensions() {
	s := a.extensions
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pick = nil
	s.candidate = nil
	s.token = ""
	if s.store != nil {
		_ = s.store.Close()
		s.store = nil
	}
}
