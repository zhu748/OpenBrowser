package kernelcfg

import (
	"encoding/json"
	"testing"
)

func TestFromLegacyExportCarriesOnlyWhatKernelsSupport(t *testing.T) {
	raw := json.RawMessage(`{"windowName":"env","os":"Windows","osVersion":11,"coreType":"Chrome","userAgent":"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36","proxyCategory":"HTTP"}`)
	cfg, notes, err := FromLegacyExport(raw, Chromium)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Platform != "windows" || cfg.Brand != "Chrome" || cfg.WebRTC != WebRTCProxyOnly || cfg.Family != Chromium {
		t.Fatalf("unexpected migration: %+v", cfg)
	}
	if err := Validate(cfg); err != nil {
		t.Fatal(err)
	}
	joined := ""
	for _, u := range notes.Unsupported {
		joined += u + ";"
	}
	for _, want := range []string{"userAgent", "fonts", "webgl"} {
		if !contains(notes.Unsupported, want) && !containsPrefix(notes.Unsupported, want) {
			t.Fatalf("missing unsupported note %q in %v", want, notes.Unsupported)
		}
	}
	_ = joined
	if !contains(notes.Carried, "platform (from os)") || !contains(notes.Regenerated, "seed") {
		t.Fatalf("notes: %+v", notes)
	}
	// Deterministic: the same row yields the same identity.
	again, _, _ := FromLegacyExport(raw, Chromium)
	if !cfg.SameIdentity(again) {
		t.Fatal("migration is not deterministic")
	}
	// A conflicting user agent is reported, the OS field wins.
	conflict, n2, _ := FromLegacyExport(json.RawMessage(`{"os":"macos","userAgent":"Mozilla/5.0 (X11; Linux x86_64) Chrome/148.0.0.0"}`), Chromium)
	if conflict.Platform != "macos" || len(n2.Unsupported) == 0 || n2.Unsupported[0][:9] != "userAgent" {
		t.Fatalf("conflict not reported: %+v %+v", conflict, n2)
	}
	// Mobile and unknown OS fall back to the host platform.
	mobile, n3, _ := FromLegacyExport(json.RawMessage(`{"os":"iOS","userAgent":"Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) FxiOS/146.0"}`), Chromium)
	if mobile.Platform != HostPlatform() || !contains(n3.Regenerated, "platform") {
		t.Fatalf("mobile os not regenerated: %+v %+v", mobile, n3)
	}
	// Firefox keeps the host platform and gets a screen.
	ff, n4, _ := FromLegacyExport(json.RawMessage(`{"os":"Windows","coreType":"Firefox"}`), Firefox)
	if ff.Platform != HostPlatform() || ff.Screen == nil || ff.Brand != "" || len(n4.Unsupported) == 0 {
		t.Fatalf("firefox migration: %+v %+v", ff, n4)
	}
	if _, _, err := FromLegacyExport(json.RawMessage(`{not json`), Chromium); err == nil {
		t.Fatal("malformed row accepted")
	}
}

func containsPrefix(list []string, prefix string) bool {
	for _, s := range list {
		if len(s) >= len(prefix) && s[:len(prefix)] == prefix {
			return true
		}
	}
	return false
}
