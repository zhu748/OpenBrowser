package main

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

func TestDuplicateExportImportProfileConfig(t *testing.T) {
	s, err := profiledb.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	a := NewApp(catalogFixture{})
	a.profiles.store = s
	defer a.shutdown(context.Background())
	digest := strings.Repeat("a", 64)
	a.tasks.store = &profileInstallFixture{installed: kernels.Installed{
		Ref:       kernels.InstallRef{Kernel: kernels.FingerprintChromium, SHA256: digest},
		Tag:       "158.0.8127.107",
		Integrity: "verified",
	}}
	g, err := a.CreatePreviewGroup("Config Ops")
	if err != nil {
		t.Fatal(err)
	}
	created, err := a.CreatePreviewProfile("Primary", g.Group.ID, "chromium", "158.0.8127.107", digest)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := a.SetPreviewProfileRemark(created.Profile.ID, created.Profile.Revision, "keep-note"); err != nil {
		t.Fatal(err)
	}
	cur, err := s.GetProfile(created.Profile.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := a.SetPreviewProfileOpenBlankPage(cur.ID, cur.Revision, true); err != nil {
		t.Fatal(err)
	}
	cur, err = s.GetProfile(created.Profile.ID)
	if err != nil {
		t.Fatal(err)
	}
	identity := cur.Fingerprint.Clone()
	identity.Seed = 0
	identity.UserAgent = "OpenBrowser-Profile-Test/1.0"
	if _, err := a.SetPreviewProfileFingerprint(cur.ID, cur.Revision, &identity); err != nil {
		t.Fatal(err)
	}
	cur, err = s.GetProfile(cur.ID)
	if err != nil {
		t.Fatal(err)
	}

	// Duplicate keeping fingerprint clones identity & metadata into a distinct profile.
	dupKeep, err := a.DuplicatePreviewProfile(cur.ID, cur.Revision, "Primary Copy", true)
	if err != nil {
		t.Fatalf("duplicate keep: %v", err)
	}
	if dupKeep.Profile.ID == cur.ID || dupKeep.Profile.Remark != "keep-note" || !dupKeep.Profile.OpenBlankPage || dupKeep.Profile.GroupID != g.Group.ID {
		t.Fatalf("duplicate metadata mismatch: %+v", dupKeep.Profile)
	}
	if dupKeep.Profile.Fingerprint == nil || !dupKeep.Profile.Fingerprint.SameIdentity(identity) {
		t.Fatalf("expected cloned seed, got %+v vs %+v", dupKeep.Profile.Fingerprint, cur.Fingerprint)
	}
	dupKeepFull, err := s.GetProfile(dupKeep.Profile.ID)
	if err != nil || dupKeepFull.DataDirID == cur.DataDirID {
		t.Fatalf("duplicate must have isolated DataDirID: %v %q == %q", err, dupKeepFull.DataDirID, cur.DataDirID)
	}

	// Duplicate without keeping fingerprint creates a fresh identity.
	dupFresh, err := a.DuplicatePreviewProfile(cur.ID, cur.Revision, "Primary Fresh", false)
	if err != nil {
		t.Fatalf("duplicate fresh: %v", err)
	}
	if dupFresh.Profile.ID == cur.ID || dupFresh.Profile.Fingerprint == nil || dupFresh.Profile.Fingerprint.UserAgent != "" {
		t.Fatalf("expected fresh seed, got %+v vs %+v", dupFresh.Profile.Fingerprint, cur.Fingerprint)
	}

	// Stale revision is rejected.
	if _, err := a.DuplicatePreviewProfile(cur.ID, cur.Revision-1, "Stale", true); !errors.Is(err, profiledb.ErrStale) {
		t.Fatalf("expected ErrStale, got %v", err)
	}

	// Export omits dataDirId/paths and round-trips cleanly.
	raw, err := a.ExportPreviewProfileConfig(cur.ID)
	if err != nil {
		t.Fatalf("export: %v", err)
	}
	if strings.Contains(raw, "dataDirId") || strings.Contains(raw, cur.DataDirID) {
		t.Fatalf("export leaked internal dataDirId: %s", raw)
	}

	// Inject unsupported legacy fingerprint keys + missing proxy/extension references.
	var doc map[string]any
	if err := json.Unmarshal([]byte(raw), &doc); err != nil {
		t.Fatal(err)
	}
	prof := doc["profile"].(map[string]any)
	prof["proxyId"] = strings.Repeat("f", 32)
	prof["extensionIds"] = []string{strings.Repeat("e", 64)}
	fp := doc["fingerprint"].(map[string]any)
	fp["deviceMemory"] = 8
	fp["webglVendor"] = "LegacyVendor"
	modified, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}

	imported, err := a.ImportPreviewProfileConfig(string(modified), "Imported One", g.Group.ID, digest)
	if err != nil {
		t.Fatalf("import: %v", err)
	}
	if imported.Profile.Name != "Imported One" || imported.Profile.GroupID != g.Group.ID || imported.Profile.Remark != "keep-note" || !imported.Profile.OpenBlankPage {
		t.Fatalf("imported profile mismatch: %+v", imported.Profile)
	}
	if imported.Profile.Fingerprint == nil || !imported.Profile.Fingerprint.SameIdentity(identity) {
		t.Fatalf("imported fingerprint mismatch: %+v", imported.Profile.Fingerprint)
	}
	if len(imported.UnsupportedFields) != 2 || imported.UnsupportedFields[0] != "deviceMemory" || imported.UnsupportedFields[1] != "webglVendor" {
		t.Fatalf("expected unsupportedFields [deviceMemory webglVendor], got %+v", imported.UnsupportedFields)
	}
	if len(imported.Warnings) != 2 || imported.Warnings[0] != "proxy_missing" || imported.Warnings[1] != "extension_missing" {
		t.Fatalf("expected missing ref warnings, got %+v", imported.Warnings)
	}
	if imported.Profile.Revision != 1 || dupKeep.Profile.Revision != 1 {
		t.Fatal("each configured profile should be published in a single revision")
	}

	prof["remark"] = strings.Repeat("x", 501)
	badRemark, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := a.ImportPreviewProfileConfig(string(badRemark), "Invalid remark", "", digest); err == nil {
		t.Fatal("accepted an invalid remark")
	}
	prof["remark"] = "keep-note"
	fp["schema"] = identity.Schema + 1
	future, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := a.ImportPreviewProfileConfig(string(future), "Future config", "", digest); err == nil {
		t.Fatal("accepted a future fingerprint schema")
	}
	rows, err := s.ListProfiles()
	if err != nil || len(rows) != 4 {
		t.Fatalf("invalid import left a partial record: %d profiles, %v", len(rows), err)
	}

	// Malformed or wrong-format payloads are rejected.
	for _, bad := range []string{"", "{}", `{"format":"other","version":1,"profile":{}}`, `{"format":"openbrowser-profile-config","version":2,"profile":{}}`, raw + " trailing"} {
		if _, err := a.ImportPreviewProfileConfig(bad, "Bad", "", digest); err == nil {
			t.Fatalf("accepted invalid config: %q", bad)
		}
	}
}

func TestFingerprintCapabilitiesMatchRendererJSON(t *testing.T) {
	a := NewApp(catalogFixture{})
	for _, family := range []string{"chromium", "firefox"} {
		view, err := a.GetKernelFingerprintCapabilities(family)
		if err != nil {
			t.Fatal(err)
		}
		body, err := json.Marshal(view)
		if err != nil {
			t.Fatal(err)
		}
		var result struct {
			Capabilities map[string]json.RawMessage `json:"capabilities"`
			Options      struct {
				Brands []string `json:"brands"`
			} `json:"options"`
		}
		if err := json.Unmarshal(body, &result); err != nil {
			t.Fatal(err)
		}
		if len(result.Capabilities["platforms"]) == 0 || string(result.Capabilities["arbitraryUserAgent"]) != "true" || result.Options.Brands == nil {
			t.Fatalf("capability response cannot be read by the editor: %s", body)
		}
	}
}
