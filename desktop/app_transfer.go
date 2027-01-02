package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
	"github.com/zhu748/OpenBrowser/desktop/internal/transfer"
)

type transferState struct {
	mu    sync.Mutex
	store *transfer.Store
}

func (a *App) transferStore() (*transfer.Store, error) {
	st := a.transfer
	st.mu.Lock()
	defer st.mu.Unlock()
	if err := a.ctx.Err(); err != nil {
		return nil, err
	}
	if st.store != nil {
		return st.store, nil
	}
	root, err := previewDataRoot()
	if err != nil {
		return nil, err
	}
	s, err := transfer.Open(filepath.Join(root, "transfer"))
	if err != nil {
		return nil, err
	}
	st.store = s
	return s, nil
}

func (a *App) closeTransfer() {
	st := a.transfer
	st.mu.Lock()
	s := st.store
	st.store = nil
	st.mu.Unlock()
	if s != nil {
		_ = s.Close()
	}
}

type TransferImportResult struct {
	Job      transfer.Job `json:"job"`
	Profile  ProfileView  `json:"profile"`
	Warnings []string     `json:"warnings,omitempty"`
}

func (a *App) ListTransferJobs() ([]transfer.Job, error) {
	s, err := a.transferStore()
	if err != nil {
		return nil, err
	}
	return s.ListJobs()
}

func (a *App) ListTransferPackages() ([]transfer.InspectResult, error) {
	s, err := a.transferStore()
	if err != nil {
		return nil, err
	}
	return s.ListPackages()
}

func (a *App) ExportProfileTransfer(profileID, passphrase string, includeCookies bool) (transfer.Job, error) {
	ts, err := a.transferStore()
	if err != nil {
		return transfer.Job{}, err
	}
	ps, err := a.profileStore()
	if err != nil {
		return transfer.Job{}, err
	}
	p, err := ps.GetProfile(profileID)
	if err != nil {
		return transfer.Job{}, err
	}
	payload := transfer.Payload{
		ProfileName:   p.Name,
		Family:        string(p.Family),
		Version:       p.Version,
		KernelDigest:  p.KernelDigest,
		Remark:        p.Remark,
		OpenBlankPage: bool(p.OpenBlankPage),
		Fingerprint:   p.Fingerprint,
	}
	if a.workspaceCatalog != nil {
		if view, verr := a.ListPreviewProfileCatalog([]string{p.ID}); verr == nil {
			for _, row := range view.Rows {
				if row.ID == p.ID {
					payload.Tags = row.Tags
					break
				}
			}
		}
	}
	if includeCookies {
		a.processes.mu.Lock()
		m := a.processes.manager
		a.processes.mu.Unlock()
		if cm, ok := m.(cookieService); ok && cm != nil {
			ctx, cancel := context.WithTimeout(a.ctx, 10*time.Second)
			if cookies, cerr := cm.ExportCookies(ctx, p.ID); cerr == nil {
				payload.Cookies = cookies
			}
			cancel()
		}
	}
	return ts.WriteExport(p.ID, payload, passphrase)
}

func (a *App) InspectTransferPackage(fileName, passphrase string) (transfer.InspectResult, error) {
	ts, err := a.transferStore()
	if err != nil {
		return transfer.InspectResult{}, err
	}
	raw, safe, err := ts.ReadPackageFile(fileName)
	if err != nil {
		return transfer.InspectResult{}, err
	}
	payload, env, err := transfer.DecodePackage(raw, passphrase)
	if err != nil {
		return transfer.InspectResult{}, err
	}
	return transfer.InspectResult{
		FileName:      safe,
		Format:        env.Format,
		Version:       env.Version,
		CreatedAt:     env.CreatedAt,
		Encrypted:     env.Encrypted,
		SHA256:        env.SHA256,
		SizeBytes:     int64(len(raw)),
		ProfileName:   payload.ProfileName,
		Family:        payload.Family,
		KernelVersion: payload.Version,
		CookieCount:   len(payload.Cookies),
	}, nil
}

func (a *App) ImportTransferPackage(fileName, passphrase, overrideName, groupID string) (TransferImportResult, error) {
	ts, err := a.transferStore()
	if err != nil {
		return TransferImportResult{}, err
	}
	raw, safe, err := ts.ReadPackageFile(fileName)
	if err != nil {
		return TransferImportResult{}, err
	}
	payload, env, err := transfer.DecodePackage(raw, passphrase)
	if err != nil {
		return TransferImportResult{}, err
	}
	name := strings.TrimSpace(overrideName)
	if name == "" {
		name = payload.ProfileName
	}
	targetKernel, err := familyKernel(payload.Family)
	if err != nil {
		return TransferImportResult{}, err
	}
	installed, err := a.ListInstalledKernels()
	if err != nil {
		return TransferImportResult{}, err
	}
	var chosen *InstalledKernel
	var warnings []string
	for i := range installed {
		if installed[i].Kernel == string(targetKernel) && installed[i].SHA256 == payload.KernelDigest && installed[i].State == "verified" {
			chosen = &installed[i]
			break
		}
	}
	if chosen == nil {
		for i := range installed {
			if installed[i].Kernel == string(targetKernel) && installed[i].State == "verified" {
				chosen = &installed[i]
				warnings = append(warnings, "original kernel digest unavailable locally; bound to installed "+installed[i].Tag)
				break
			}
		}
	}
	if chosen == nil {
		return TransferImportResult{}, errors.New("no verified installed kernel available for family " + payload.Family)
	}
	ps, err := a.profileStore()
	if err != nil {
		return TransferImportResult{}, err
	}
	ctx, cancel := context.WithTimeout(a.ctx, 30*time.Second)
	defer cancel()
	created, err := ps.CreateConfiguredProfile(ctx, profiledb.ProfileDraft{
		Name:         name,
		GroupID:      strings.TrimSpace(groupID),
		Family:       profiledb.Family(payload.Family),
		Version:      chosen.Tag,
		KernelDigest: chosen.SHA256,
	}, profiledb.InitialProfileSettings{
		Remark:        payload.Remark,
		OpenBlankPage: payload.OpenBlankPage,
		Fingerprint:   payload.Fingerprint,
	})
	job := transfer.Job{
		ID:          newTransferJobID(),
		Direction:   "import",
		ProfileName: name,
		FileName:    safe,
		Encrypted:   env.Encrypted,
		SHA256:      env.SHA256,
		SizeBytes:   int64(len(raw)),
		CreatedAt:   time.Now().UTC().Format(time.RFC3339Nano),
	}
	if err != nil {
		job.Status = "failed"
		job.Error = err.Error()
		job.FinishedAt = time.Now().UTC().Format(time.RFC3339Nano)
		job.UpdatedAt = job.FinishedAt
		_ = ts.SaveJob(job)
		return TransferImportResult{Job: job}, err
	}
	if len(payload.Tags) > 0 {
		if _, terr := a.SetPreviewProfileTags(created.ID, uint64(created.Revision), payload.Tags); terr != nil {
			warnings = append(warnings, "tags skipped: "+terr.Error())
		}
	}
	if len(payload.Cookies) > 0 {
		warnings = append(warnings, "package includes cookies; start the profile and import cookies from its menu if desired")
	}
	job.ProfileID = created.ID
	job.Status = "completed"
	job.FinishedAt = time.Now().UTC().Format(time.RFC3339Nano)
	job.UpdatedAt = job.FinishedAt
	_ = ts.SaveJob(job)
	return TransferImportResult{Job: job, Profile: profileView(created), Warnings: warnings}, nil
}

func newTransferJobID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

func (a *App) UploadTransferPackage(fileName, base64Data string) (string, error) {
	if len(base64Data) == 0 || len(base64Data) > transfer.MaxPkgBytes*2 {
		return "", transfer.ErrInvalid
	}
	raw, err := base64.StdEncoding.DecodeString(base64Data)
	if err != nil {
		return "", transfer.ErrInvalid
	}
	ts, err := a.transferStore()
	if err != nil {
		return "", err
	}
	return ts.StoreUploadedPackage(fileName, raw)
}

func (a *App) DownloadTransferPackage(fileName string) (string, error) {
	ts, err := a.transferStore()
	if err != nil {
		return "", err
	}
	raw, _, err := ts.ReadPackageFile(fileName)
	if err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(raw), nil
}

func (a *App) DeleteTransferJob(id string) error {
	ts, err := a.transferStore()
	if err != nil {
		return err
	}
	return ts.DeleteJob(id)
}

var _ = processes.Cookie{}
