package main

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/proxies"
)

func TestPreviewProxyMetadataOnlyBinding(t *testing.T) {
	s, e := proxies.Open(filepath.Join(t.TempDir(), "proxies"), nil)
	if e != nil {
		t.Fatal(e)
	}
	a := NewApp(catalogFixture{})
	a.proxies.store = s
	defer a.shutdown(context.Background())
	if _, e = a.CreatePreviewProxy("Fixture", "http", "http://example.invalid", 1234, ""); e == nil {
		t.Fatal("raw URL accepted")
	}
	p, e := a.CreatePreviewProxy("Fixture", "https", "example.invalid", 443, "local settings only")
	if e != nil || p.Conflict || p.Proxy.Authenticated {
		t.Fatalf("%+v %v", p, e)
	}
	newValue, e := a.UpdatePreviewProxy(p.Proxy.ID, p.Proxy.Revision, "Renamed", "https", "example.invalid", 443, "")
	if e != nil || newValue.Conflict || newValue.Proxy.Authenticated {
		t.Fatalf("%+v %v", newValue, e)
	}
	stale, e := a.UpdatePreviewProxy(p.Proxy.ID, p.Proxy.Revision, "Stale", "http", "different.invalid", 80, "")
	if e != nil || !stale.Conflict || stale.Proxy.Name != "Renamed" {
		t.Fatalf("%+v %v", stale, e)
	}
	rows, e := a.ListPreviewProxies()
	if e != nil || len(rows) != 1 || rows[0].Host != "example.invalid" {
		t.Fatalf("%+v %v", rows, e)
	}
}
