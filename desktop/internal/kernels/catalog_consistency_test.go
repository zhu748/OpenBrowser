package kernels

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

// GitHub's page-number API is not a snapshot. A release moving over the page
// boundary can occur twice during an otherwise successful manual refresh.
func TestRepeatedCatalogTagIsOneConsistentSelectionOrNoResult(t *testing.T) {
	const tag = "158.0.8127.107"
	const name = "ungoogled-chromium-158.0.8127.107-1-x86_64_linux.tar.xz"
	p := Platform{"linux", "amd64"}
	for _, reverse := range []bool{false, true} {
		for _, tc := range []struct {
			name     string
			conflict bool
			edit     func(*release)
		}{
			{"identical", false, func(*release) {}},
			{"equal-publish-instant", false, func(r *release) { r.PublishedAt = r.PublishedAt.In(time.FixedZone("other", 3600)) }},
			{"withdrawn", true, func(r *release) { r.Draft = true }},
			{"no-longer-eligible", true, func(r *release) { r.Assets = nil }},
			{"digest", true, func(r *release) { r.Assets[0].Digest = "sha256:" + strings.Repeat("b", 64) }},
			{"asset-id", true, func(r *release) { r.Assets[0].ID++ }},
			{"size", true, func(r *release) { r.Assets[0].Size++ }},
			{"prerelease", true, func(r *release) { r.Prerelease = true }},
			{"publication-time", true, func(r *release) { r.PublishedAt = r.PublishedAt.Add(time.Minute) }},
		} {
			order := "forward"
			if reverse {
				order = "reverse"
			}
			t.Run(tc.name+"/"+order, func(t *testing.T) {
				c := NewCatalog()
				first := make([]release, 100)
				first[99] = sample(FingerprintChromium, tag, name, 42)
				last := sample(FingerprintChromium, tag, name, 42)
				tc.edit(&last)
				if reverse {
					first[99], last = last, first[99]
				}
				// Simulate one refresh using two independent, official API pages.
				calls := 0
				c.client.Transport = roundTripFunc(func(req *http.Request) (*http.Response, error) {
					calls++
					rows := first
					switch req.URL.Query().Get("page") {
					case "1":
					case "2":
						rows = []release{last}
					default:
						t.Fatalf("unexpected page %d", calls)
					}
					b, err := json.Marshal(rows)
					if err != nil {
						t.Fatal(err)
					}
					return &http.Response{StatusCode: 200, Header: http.Header{}, Request: req, Body: io.NopCloser(bytes.NewReader(b))}, nil
				})
				rows, obs, err := c.ListWithObservation(t.Context(), FingerprintChromium, p)
				if calls != 2 {
					t.Fatalf("requests %d; no automatic retry expected", calls)
				}
				if tc.conflict {
					if rows != nil || obs != (CatalogObservation{}) || CatalogFailureCode(err) != "catalog_release_changed" {
						t.Fatalf("mixed release selection should be unavailable; got %d rows, %+v, %q", len(rows), obs, CatalogFailureCode(err))
					}
					return
				}
				if err != nil || len(rows) != 1 || rows[0].Tag != tag || obs != (CatalogObservation{2, 101, 2}) {
					t.Fatalf("same release repeated: %d rows %+v, %v", len(rows), obs, err)
				}
			})
		}
	}
}
