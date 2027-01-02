package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

func TestPreviewLocalAPIExplicitEnableAndPrivateToken(t *testing.T) {
	db, e := profiledb.Open(t.TempDir())
	if e != nil {
		t.Fatal(e)
	}
	a := NewApp(catalogFixture{})
	a.profiles.store = db
	defer a.shutdown(context.Background())
	if status := a.GetPreviewLocalAPIStatus(); status.Enabled || !status.ReadOnly || status.Address != "" {
		t.Fatalf("default %+v", status)
	}
	enabled, e := a.EnablePreviewLocalAPI()
	if e != nil {
		if strings.Contains(strings.ToLower(e.Error()), "operation not permitted") || strings.Contains(strings.ToLower(e.Error()), "permission denied") {
			t.Skipf("loopback denied: %v", e)
		}
		t.Fatal(e)
	}
	if !enabled.Status.Enabled || enabled.Status.ReadOnly || !strings.HasPrefix(enabled.Status.Address, "127.0.0.1:") || enabled.Token == "" {
		t.Fatalf("missing loopback result or wrong readOnly flag: %+v", enabled.Status)
	}
	if status := a.GetPreviewLocalAPIStatus(); !status.Enabled || status.ReadOnly || status.Address != enabled.Status.Address {
		t.Fatalf("status mismatch after enable: %+v", status)
	}
	if _, e = a.EnablePreviewLocalAPI(); e == nil {
		t.Fatal("enable silently rotated token")
	}
	b, _ := json.Marshal(a.GetPreviewLocalAPIStatus())
	if strings.Contains(string(b), enabled.Token) {
		t.Fatal("token exposed in status")
	}
	client := &http.Client{Timeout: 2 * time.Second, Transport: &http.Transport{Proxy: nil}}
	defer client.CloseIdleConnections()
	req, e := http.NewRequest("GET", "http://"+enabled.Status.Address+"/preview/v1/status", nil)
	if e != nil {
		t.Fatal(e)
	}
	req.Header.Set("Authorization", "Bearer "+enabled.Token)
	res, e := client.Do(req)
	if e != nil {
		t.Fatal(e)
	}
	_, _ = io.Copy(io.Discard, res.Body)
	res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("status code %d", res.StatusCode)
	}
	a.DisablePreviewLocalAPI()
	if a.GetPreviewLocalAPIStatus().Enabled {
		t.Fatal("disable did not clear server")
	}
	next, e := a.EnablePreviewLocalAPI()
	if e != nil || next.Token == enabled.Token {
		t.Fatal("token rotation failed")
	}
}
