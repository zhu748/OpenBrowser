package main

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

func TestProfileViewsReturnOnlyMetadata(t *testing.T) {
	store, e := profiledb.Open(t.TempDir())
	if e != nil {
		t.Fatal(e)
	}
	a := NewApp(catalogFixture{})
	a.profiles.store = store
	defer a.shutdown(context.Background())
	g, e := store.CreateGroup("Group")
	if e != nil {
		t.Fatal(e)
	}
	p, e := store.CreateProfile(profiledb.ProfileDraft{Name: "Local profile", GroupID: g.ID, Family: profiledb.Chromium, Version: "158.0.8127.107", KernelDigest: strings.Repeat("a", 64)})
	if e != nil {
		t.Fatal(e)
	}
	rows, e := a.ListProfiles()
	if e != nil || len(rows) != 1 || rows[0].ID != p.ID || rows[0].GroupID != g.ID {
		t.Fatalf("%+v %v", rows, e)
	}
	b, e := json.Marshal(rows)
	if e != nil || strings.Contains(string(b), p.DataDirID) || strings.Contains(string(b), "dataDirId") {
		t.Fatal("private directory leaked")
	}
	groups, e := a.ListGroups()
	if e != nil || len(groups) != 1 || groups[0].ID != g.ID {
		t.Fatalf("%+v %v", groups, e)
	}
}
