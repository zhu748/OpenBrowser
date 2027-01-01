package main

import (
	"errors"
	"path/filepath"
	"sync"

	"github.com/zhu748/OpenBrowser/desktop/internal/accounts"
)

type accountState struct {
	mu    sync.Mutex
	store *accounts.Store
}

// AccountMutation exposes only the local display metadata record and the
// optimistic conflict/publication outcome. It is not sign-in information.
type AccountMutation struct {
	Account             accounts.Account `json:"account"`
	Conflict            bool             `json:"conflict"`
	DurabilityUncertain bool             `json:"durabilityUncertain"`
}

func (a *App) accountStore() (*accounts.Store, error) {
	state := a.accounts
	state.mu.Lock()
	defer state.mu.Unlock()
	if e := a.ctx.Err(); e != nil {
		return nil, e
	}
	if state.store != nil {
		return state.store, nil
	}
	root, e := previewDataRoot()
	if e != nil {
		return nil, e
	}
	state.store, e = accounts.Open(filepath.Join(root, "accounts"))
	return state.store, e
}

// The only account preview operations are read and explicit local display
// metadata edits. No username, URL, credential, token, session, network,
// profile assignment, import/export, or login arguments exist.
func (a *App) ListPreviewAccounts() ([]accounts.Account, error) {
	s, e := a.accountStore()
	if e != nil {
		return nil, e
	}
	return s.List()
}
func (a *App) GetPreviewAccount(id string) (accounts.Account, error) {
	s, e := a.accountStore()
	if e != nil {
		return accounts.Account{}, e
	}
	return s.Get(id)
}
func accountResult(v accounts.Account, e error) (AccountMutation, error) {
	switch {
	case e == nil:
		return AccountMutation{Account: v}, nil
	case errors.Is(e, accounts.ErrStale):
		return AccountMutation{Account: v, Conflict: true}, nil
	case errors.Is(e, accounts.ErrDurabilityUncertain):
		return AccountMutation{Account: v, DurabilityUncertain: true}, nil
	default:
		return AccountMutation{}, e
	}
}
func (a *App) CreatePreviewAccount(label, platform, remark string) (AccountMutation, error) {
	s, e := a.accountStore()
	if e != nil {
		return AccountMutation{}, e
	}
	if e = a.ctx.Err(); e != nil {
		return AccountMutation{}, e
	}
	return accountResult(s.Create(accounts.AccountDraft{Label: label, Platform: platform, Remark: remark}))
}
func (a *App) UpdatePreviewAccount(id string, revision uint64, label, platform, remark string) (AccountMutation, error) {
	s, e := a.accountStore()
	if e != nil {
		return AccountMutation{}, e
	}
	if e = a.ctx.Err(); e != nil {
		return AccountMutation{}, e
	}
	return accountResult(s.Update(id, revision, accounts.AccountDraft{Label: label, Platform: platform, Remark: remark}))
}
func (a *App) closeAccounts() {
	state := a.accounts
	state.mu.Lock()
	defer state.mu.Unlock()
	if state.store != nil {
		_ = state.store.Close()
		state.store = nil
	}
}
