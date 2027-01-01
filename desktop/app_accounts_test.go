package main

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/accounts"
)

func TestPreviewAccountMetadataOnlyWailsBinding(t *testing.T) {
	s, e := accounts.Open(filepath.Join(t.TempDir(), "accounts"))
	if e != nil {
		t.Fatal(e)
	}
	a := NewApp(catalogFixture{})
	a.accounts.store = s
	defer a.shutdown(context.Background())
	for _, bad := range []struct{ label, platform, remark string }{
		{"person@example.invalid", "Fixture", ""},
		{"Local fixture", "https://example.invalid", ""},
		{"Local fixture", "Platform", "https://example.invalid"},
	} {
		if _, e = a.CreatePreviewAccount(bad.label, bad.platform, bad.remark); !errors.Is(e, accounts.ErrInvalid) {
			t.Fatal("non-display input accepted", e)
		}
	}
	first, e := a.CreatePreviewAccount("本地展示", "示例平台", "合成备注")
	if e != nil || first.Conflict || first.DurabilityUncertain || first.Account.Revision != 1 {
		t.Fatal(first, e)
	}
	updated, e := a.UpdatePreviewAccount(first.Account.ID, first.Account.Revision, "改名", "示例平台", "新备注")
	if e != nil || updated.Conflict || updated.Account.ID != first.Account.ID || updated.Account.Revision != 2 {
		t.Fatal(updated, e)
	}
	stale, e := a.UpdatePreviewAccount(first.Account.ID, first.Account.Revision, "过期", "不同平台", "")
	if e != nil || !stale.Conflict || stale.DurabilityUncertain || stale.Account != updated.Account {
		t.Fatal(stale, e)
	}
	got, e := a.GetPreviewAccount(updated.Account.ID)
	if e != nil || got != updated.Account {
		t.Fatal(got, e)
	}
	rows, e := a.ListPreviewAccounts()
	if e != nil || len(rows) != 1 || rows[0] != got {
		t.Fatal(rows, e)
	}
	body, e := json.Marshal(updated)
	if e != nil {
		t.Fatal(e)
	}
	var receipt map[string]any
	if e = json.Unmarshal(body, &receipt); e != nil {
		t.Fatal(e)
	}
	if len(receipt) != 3 {
		t.Fatal("unexpected Wails receipt fields")
	}
	fields, ok := receipt["account"].(map[string]any)
	if !ok || len(fields) != 7 {
		t.Fatal("unexpected Wails account DTO")
	}
	for _, name := range []string{"id", "label", "platform", "remark", "revision", "createdAt", "updatedAt"} {
		if _, ok := fields[name]; !ok {
			t.Fatal(name)
		}
	}
	a.shutdown(context.Background())
	if _, e = a.ListPreviewAccounts(); !errors.Is(e, context.Canceled) {
		t.Fatal("account store reopened after shutdown", e)
	}
}
func TestAccountMutationTruthfulUncertainty(t *testing.T) {
	record := accounts.Account{ID: "synthetic"}
	r, e := accountResult(record, accounts.ErrDurabilityUncertain)
	if e != nil || !r.DurabilityUncertain || r.Conflict || r.Account != record {
		t.Fatal(r, e)
	}
	if _, e = accountResult(accounts.Account{}, accounts.ErrCorrupt); !errors.Is(e, accounts.ErrCorrupt) {
		t.Fatal(e)
	}
}
