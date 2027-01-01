package kernels

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
func sample(id KernelID, tag, name string, seq int) release {
	repo, _ := repository(id)
	return release{Tag: tag, PublishedAt: time.Unix(int64(seq), 0).UTC(), Assets: []remoteAsset{{ID: int64(seq), Name: name, Size: 1630000000, URL: expectedURL(repo, tag, name), Digest: "sha256:" + strings.Repeat("a", 64), State: "uploaded"}}}
}
func TestPortableAssets(t *testing.T) {
	tests := []struct {
		id        KernelID
		tag, name string
		p         Platform
		want      string
	}{
		{FingerprintChromium, "158.0.8127.107", "ungoogled-chromium_158.0.8127.107-1.1_windows_x64.zip", Platform{"windows", "amd64"}, "zip"},
		{FingerprintChromium, "158.0.8127.107", "ungoogled-chromium_158.0.8127.107-1.1_windows_x64.zip", Platform{"windows", "arm64"}, ""},
		{FingerprintChromium, "158.0.8127.107", "ungoogled-chromium_158.0.8127.107-1.1_installer_x64.exe", Platform{"windows", "amd64"}, ""},
		{FingerprintChromium, "158.0.8127.107", "ungoogled-chromium-158.0.8127.107-1-x86_64_linux.tar.xz", Platform{"linux", "amd64"}, "tar.xz"},
		{FingerprintChromium, "158.0.8127.107", "ungoogled-chromium-158.0.8127.107-1-x86_64.AppImage", Platform{"linux", "amd64"}, "appimage"},
		{FingerprintChromium, "158.0.8127.107", "ungoogled-chromium-148.0.7778.215-1-x86_64_linux.tar.xz", Platform{"linux", "amd64"}, ""},
		{FingerprintChromium, "148.0.7778.215", "ungoogled-chromium_148.0.7778.215-1.1_macos.dmg", Platform{"darwin", "arm64"}, ""},
		{Camoucat, "v159.0-beta.54", "camoucat-159.0-beta.54-win.i686.zip", Platform{"windows", "386"}, "zip"},
		{Camoucat, "v159.0-beta.54", "camoucat-159.0-beta.54-mac.arm64.zip", Platform{"darwin", "arm64"}, "zip"},
		{Camoucat, "v159.0-beta.54", "camoucat-159.0-beta.54-lin.x86_64.zip", Platform{"linux", "amd64"}, "zip"},
		{Camoucat, "v135.0.1-beta.24", "camoufox-135.0.1-beta.24-lin.arm64.zip", Platform{"linux", "arm64"}, "zip"},
		{Camoucat, "fonts-v2", "camoucat-fonts.zip", Platform{"linux", "amd64"}, ""},
		{Camoucat, "v159.0-beta.54", "manifest.json", Platform{"linux", "amd64"}, ""},
		{Camoucat, "v159.0-beta.54", "camoucat-159.0-beta.54-lin.x86_64.zip.asc", Platform{"linux", "amd64"}, ""},
	}
	for _, tt := range tests {
		if got := formatFor(tt.id, tt.tag, tt.name, tt.p); got != tt.want {
			t.Errorf("%s/%v: got %q want %q", tt.name, tt.p, got, tt.want)
		}
	}
}
func TestReleaseTrustAndBeta(t *testing.T) {
	id := Camoucat
	repo, _ := repository(id)
	mk := func() release { return sample(id, "v159.0-beta.54", "camoucat-159.0-beta.54-win.x86_64.zip", 1) }
	p := Platform{"windows", "amd64"}
	if v, ok := selectVersion(id, repo, p, mk()); !ok || !v.Prerelease || v.Asset.Format != "zip" {
		t.Fatal(v, ok)
	}
	for _, mutate := range []func(*release){
		func(r *release) { r.Draft = true }, func(r *release) { r.Assets[0].URL += "?untrusted" },
		func(r *release) { r.Assets[0].Digest = "" }, func(r *release) { r.Assets[0].Name += "/x" },
		func(r *release) { r.Assets[0].State = "new" }, func(r *release) { r.Assets[0].Size = 0 },
		func(r *release) { r.Assets = append(r.Assets, r.Assets[0]) },
	} {
		r := mk()
		mutate(&r)
		if _, ok := selectVersion(id, repo, p, r); ok {
			t.Fatal("accepted invalid release", r)
		}
	}
}
func TestListFetchAllThenSelectLatestAndRevalidate(t *testing.T) {
	c := NewCatalog()
	id := Camoucat
	page1 := make([]release, 100)
	page2 := make([]release, 0, 11)
	for i := 0; i < 13; i++ {
		tag := fmt.Sprintf("v159.0-beta.%d", i+1)
		r := sample(id, tag, "camoucat-"+tag[1:]+"-win.x86_64.zip", i+1)
		if i < 2 {
			page1[i] = r
		} else {
			page2 = append(page2, r)
		}
	}
	calls := 0
	cached := 0
	c.client.Transport = roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if r.URL.Host != "api.github.com" || r.URL.Path != "/repos/daijro/camoucat/releases" {
			t.Fatal(r.URL)
		}
		calls++
		rs := &http.Response{Header: http.Header{"Etag": {`"abc"`}}, Request: r, StatusCode: 200}
		if r.Header.Get("If-None-Match") == `"abc"` {
			cached++
			rs.StatusCode = 304
			rs.Body = io.NopCloser(strings.NewReader(""))
			return rs, nil
		}
		page := page1
		if r.URL.Query().Get("page") == "2" {
			page = page2
		}
		b, _ := json.Marshal(page)
		rs.Body = io.NopCloser(strings.NewReader(string(b)))
		return rs, nil
	})
	for range 2 {
		vs, err := c.List(context.Background(), id, Platform{"windows", "amd64"})
		if err != nil || len(vs) != 10 || vs[0].Tag != "v159.0-beta.13" || vs[9].Tag != "v159.0-beta.4" {
			t.Fatal(vs, err)
		}
	}
	if calls != 4 || cached != 2 {
		t.Fatal(calls, cached)
	}
}
func TestCatalogErrorsAreNotEmptySuccess(t *testing.T) {
	for _, tc := range []struct {
		status int
		body   string
	}{{403, "rate limited"}, {200, "null"}, {200, "["}, {200, strings.Repeat(" ", metadataLimit+1)}} {
		c := NewCatalog()
		c.client.Transport = roundTripFunc(func(req *http.Request) (*http.Response, error) {
			return &http.Response{StatusCode: tc.status, Body: io.NopCloser(strings.NewReader(tc.body)), Request: req}, nil
		})
		if _, err := c.List(context.Background(), Camoucat, HostPlatform()); err == nil {
			t.Fatalf("accepted %d/%d", tc.status, len(tc.body))
		}
	}
	c := NewCatalog()
	if _, err := c.List(context.Background(), "unknown", HostPlatform()); err == nil {
		t.Fatal("unknown source accepted")
	}
}

func TestCatalogDoesNotOfferUndownloadableOversizeAsset(t *testing.T) {
	id := FingerprintChromium
	repo, _ := repository(id)
	tag := "158.0.8127.107"
	r := sample(id, tag, "ungoogled-chromium-"+tag+"-1-x86_64_linux.tar.xz", 1)
	r.Assets[0].Size = maxAssetBytes + 1
	if _, ok := selectVersion(id, repo, Platform{"linux", "amd64"}, r); ok {
		t.Fatal("oversized archive offered")
	}
	fallback := sample(id, tag, "ungoogled-chromium-"+tag+"-1-x86_64.AppImage", 2).Assets[0]
	fallback.Size = maxAssetBytes
	r.Assets = append(r.Assets, fallback)
	v, ok := selectVersion(id, repo, Platform{"linux", "amd64"}, r)
	if !ok || v.Asset.ID != fallback.ID || v.Asset.Size != maxAssetBytes {
		t.Fatal("oversized preferred archive shadowed valid alternative")
	}
}
