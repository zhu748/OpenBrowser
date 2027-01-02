package main

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/zhu748/OpenBrowser/desktop/internal/browserconfig"
	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
	"github.com/zhu748/OpenBrowser/desktop/internal/templates"
)

type templateState struct {
	mu         sync.Mutex
	operations sync.Mutex
	store      *templates.Store
}

// TemplateView is the explicit renderer projection of an inert record. No
// installed path, process, raw kernel diagnostic, or profile data is returned.
// GenerationStatus reflects that a saved reference is not a live verification
// claim, even if its installation was verified at the moment of selection.
type TemplateView struct {
	ID               string               `json:"id"`
	Name             string               `json:"name"`
	Remark           string               `json:"remark"`
	Family           string               `json:"family"`
	Version          string               `json:"version"`
	KernelDigest     string               `json:"kernelDigest"`
	Preferences      browserconfig.Config `json:"preferences"`
	Revision         uint64               `json:"revision"`
	CreatedAt        string               `json:"createdAt"`
	UpdatedAt        string               `json:"updatedAt"`
	GenerationStatus string               `json:"generationStatus"`
}
type TemplateMutation struct {
	Template            TemplateView `json:"template"`
	Conflict            bool         `json:"conflict"`
	DurabilityUncertain bool         `json:"durabilityUncertain"`
}

// TemplateDeletion identifies the single confirmed selection. Deleted is true
// only after native readback; a durability uncertainty is never a success.
type TemplateDeletion struct {
	ID                  string `json:"id"`
	Revision            uint64 `json:"revision"`
	Name                string `json:"name"`
	Deleted             bool   `json:"deleted"`
	Conflict            bool   `json:"conflict"`
	DurabilityUncertain bool   `json:"durabilityUncertain"`
}

var errTemplateGeneration = errors.New("selected installed template generation could not be verified")

func templateView(r templates.Record) TemplateView {
	return TemplateView{ID: r.ID, Name: r.Name, Remark: r.Remark, Family: string(r.Family), Version: r.Version, KernelDigest: r.KernelDigest, Preferences: r.Preferences, Revision: r.Revision, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt, GenerationStatus: "not-checked"}
}
func templateResult(r templates.Record, err error) (TemplateMutation, error) {
	switch {
	case err == nil:
		return TemplateMutation{Template: templateView(r)}, nil
	case errors.Is(err, templates.ErrStale):
		return TemplateMutation{Template: templateView(r), Conflict: true}, nil
	case errors.Is(err, templates.ErrDurability):
		return TemplateMutation{Template: templateView(r), DurabilityUncertain: true}, nil
	default:
		return TemplateMutation{}, templateBoundaryError(err)
	}
}

func (a *App) templateStore() (*templates.Store, error) {
	state := a.templates
	state.mu.Lock()
	defer state.mu.Unlock()
	if err := a.ctx.Err(); err != nil {
		return nil, templateBoundaryError(err)
	}
	if state.store != nil {
		return state.store, nil
	}
	root, err := previewDataRoot()
	if err != nil {
		return nil, templates.ErrIO
	}
	state.store, err = templates.Open(filepath.Join(root, "templates"))
	return state.store, templateBoundaryError(err)
}

func (a *App) ListPreviewTemplates() ([]TemplateView, error) {
	s, err := a.templateStore()
	if err != nil {
		return nil, templateBoundaryError(err)
	}
	records, err := s.List()
	if err != nil {
		return nil, templateBoundaryError(err)
	}
	out := make([]TemplateView, 0, len(records))
	for _, r := range records {
		out = append(out, templateView(r))
	}
	return out, nil
}
func (a *App) GetPreviewTemplate(id string) (TemplateView, error) {
	s, err := a.templateStore()
	if err != nil {
		return TemplateView{}, templateBoundaryError(err)
	}
	r, err := s.Get(id)
	if err != nil {
		return TemplateView{}, templateBoundaryError(err)
	}
	return templateView(r), nil
}

func templateDraft(name, remark, family, version, digest string) (templates.Draft, error) {
	// Bound raw strings before encoding and reject invalid UTF-8. Reuse the
	// store's strict normalization and validation rather than introduce an
	// independent renderer parser. Only unchanged preferences are supported.
	for i, v := range []string{name, remark, family, version, digest} {
		if len(v) > []int{480, 2000, 16, 64, 64}[i] || !utf8.ValidString(v) {
			return templates.Draft{}, templates.ErrInvalid
		}
	}
	d := templates.Draft{Name: name, Remark: remark, Family: profiledb.Family(family), Version: version, KernelDigest: digest, Preferences: browserconfig.Default()}
	b, err := json.Marshal(d)
	if err != nil {
		return templates.Draft{}, templates.ErrInvalid
	}
	return templates.DecodeDraft(b)
}

func (a *App) verifyTemplateGeneration(ctx context.Context, d templates.Draft) error {
	ref, err := d.GenerationRef()
	if err != nil {
		return err
	}
	if err = ctx.Err(); err != nil {
		return err
	}
	inventory, err := a.installStore()
	if err != nil {
		return errTemplateGeneration
	}
	verifier, ok := inventory.(verifiedInstallStore)
	if !ok {
		return errTemplateGeneration
	}
	installed, err := verifier.Verify(ctx, ref)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	// Do not pass through verification diagnostics or arbitrary file paths.
	if err != nil || installed.Ref != ref || installed.Tag != d.Version || installed.Platform != kernels.HostPlatform() || installed.Integrity != "verified" {
		return errTemplateGeneration
	}
	if err = d.Preferences.ValidateFor(browserconfig.FromInstalled(installed)); err != nil {
		return errTemplateGeneration
	}
	return nil
}

// CreatePreviewTemplate records a user-selected verified installed reference
// and explicit metadata. It cannot apply a template, create a browser profile,
// install an artifact, or accept browser preferences/identity/network settings.
func (a *App) CreatePreviewTemplate(name, remark, family, version, digest string) (TemplateMutation, error) {
	d, err := templateDraft(name, remark, family, version, digest)
	if err != nil {
		return TemplateMutation{}, templateBoundaryError(err)
	}
	p := a.templates
	p.operations.Lock()
	defer p.operations.Unlock()
	ctx, cancel := context.WithTimeout(a.ctx, 10*time.Minute)
	defer cancel()
	if err = a.verifyTemplateGeneration(ctx, d); err != nil {
		return TemplateMutation{}, templateBoundaryError(err)
	}
	s, err := a.templateStore()
	if err != nil {
		return TemplateMutation{}, templateBoundaryError(err)
	}
	if err = ctx.Err(); err != nil {
		return TemplateMutation{}, templateBoundaryError(err)
	}
	return templateResult(s.Create(d))
}

// UpdatePreviewTemplate performs an optimistic replacement of inert metadata.
// A new family needs a new record. A changed same-family reference is verified
// afresh; a name/remark-only edit of the original reference is allowed even if
// its kernel has since become unavailable. No update affects existing profiles.
func (a *App) UpdatePreviewTemplate(id string, revision uint64, name, remark, family, version, digest string) (TemplateMutation, error) {
	if revision < 1 || revision > 1<<53-1 {
		return TemplateMutation{}, templates.ErrInvalid
	}
	p := a.templates
	p.operations.Lock()
	defer p.operations.Unlock()
	s, err := a.templateStore()
	if err != nil {
		return TemplateMutation{}, templateBoundaryError(err)
	}
	current, err := s.Get(id)
	if err != nil {
		return TemplateMutation{}, templateBoundaryError(err)
	}
	if current.Revision != revision {
		return templateResult(current, templates.ErrStale)
	}
	d, err := templateDraft(name, remark, family, version, digest)
	if err != nil {
		return TemplateMutation{}, templateBoundaryError(err)
	}
	if d.Family != current.Family {
		return TemplateMutation{}, templates.ErrFamilyChange
	}
	ctx, cancel := context.WithTimeout(a.ctx, 10*time.Minute)
	defer cancel()
	if d.Version != current.Version || d.KernelDigest != current.KernelDigest {
		if err = a.verifyTemplateGeneration(ctx, d); err != nil {
			return TemplateMutation{}, templateBoundaryError(err)
		}
	}
	if err = ctx.Err(); err != nil {
		return TemplateMutation{}, templateBoundaryError(err)
	}
	return templateResult(s.Update(id, revision, d))
}

// DeletePreviewTemplate deletes a manually created preview reference only.
// The renderer must first obtain a fresh exact record and explicit consent.
// This call must never initialize a catalog or check/download a generation.
func (a *App) DeletePreviewTemplate(id string, revision uint64, name string, confirmed bool) (TemplateDeletion, error) {
	if !confirmed || revision < 1 || revision > 1<<53-1 || len(id) != 32 || len(name) > 480 || !utf8.ValidString(name) {
		return TemplateDeletion{}, templates.ErrInvalid
	}
	p := a.templates
	p.operations.Lock()
	defer p.operations.Unlock()
	if e := a.ctx.Err(); e != nil {
		return TemplateDeletion{}, templateBoundaryError(e)
	}
	p.mu.Lock()
	s := p.store
	p.mu.Unlock()
	if s == nil {
		return TemplateDeletion{}, templates.ErrIO
	}
	e := s.DeleteContext(a.ctx, id, revision, name)
	r := TemplateDeletion{ID: id, Revision: revision, Name: name}
	switch {
	case e == nil:
		r.Deleted = true
	case errors.Is(e, templates.ErrStale):
		r.Conflict = true
	case errors.Is(e, templates.ErrDurability):
		r.Deleted, r.DurabilityUncertain = true, true
	default:
		return TemplateDeletion{}, templateBoundaryError(e)
	}
	return r, nil
}

type templateExportDoc struct {
	Schema       int    `json:"schema"`
	Name         string `json:"name"`
	Remark       string `json:"remark"`
	Family       string `json:"family"`
	Version      string `json:"version"`
	KernelDigest string `json:"kernelDigest"`
}

// ExportPreviewTemplateJSON exports one local template reference as canonical JSON.
func (a *App) ExportPreviewTemplateJSON(id string) (string, error) {
	v, err := a.GetPreviewTemplate(id)
	if err != nil {
		return "", err
	}
	b, err := json.MarshalIndent(templateExportDoc{
		Schema:       1,
		Name:         v.Name,
		Remark:       v.Remark,
		Family:       v.Family,
		Version:      v.Version,
		KernelDigest: v.KernelDigest,
	}, "", "  ")
	if err != nil {
		return "", templateBoundaryError(err)
	}
	return string(b), nil
}

// ImportPreviewTemplateJSON validates and imports one exported JSON template
// whose kernel generation matches a locally verified installation.
func (a *App) ImportPreviewTemplateJSON(raw string) (TemplateMutation, error) {
	if len(raw) == 0 || len(raw) > 16384 || !utf8.ValidString(raw) {
		return TemplateMutation{}, templates.ErrInvalid
	}
	var doc templateExportDoc
	if err := json.Unmarshal([]byte(raw), &doc); err != nil {
		return TemplateMutation{}, templates.ErrInvalid
	}
	if doc.Schema != 0 && doc.Schema != 1 {
		return TemplateMutation{}, templates.ErrInvalid
	}
	return a.CreatePreviewTemplate(doc.Name, doc.Remark, doc.Family, doc.Version, doc.KernelDigest)
}

func (a *App) closeTemplates() {
	state := a.templates
	state.mu.Lock()
	defer state.mu.Unlock()
	if state.store != nil {
		_ = state.store.Close()
		state.store = nil
	}
}
