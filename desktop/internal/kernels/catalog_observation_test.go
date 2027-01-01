package kernels

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
)

type catalogBrokenReader struct{}

func (catalogBrokenReader) Read([]byte) (int, error) {
	return 0, errors.New("private response path/token")
}

func TestCatalogFailureCodeIsClosedAndObserved(t *testing.T) {
	cases := []struct {
		name         string
		status       int
		body         string
		transportErr error
		brokenBody   bool
		expected     string
	}{
		{name: "429", status: 429, expected: "catalog_rate_limited"},
		{name: "bare forbidden", status: 403, body: "rate limited private raw html", expected: "catalog_http_forbidden"},
		{name: "unauthorized", status: 401, expected: "catalog_http_unauthorized"},
		{name: "not found", status: 404, expected: "catalog_http_not_found"},
		{name: "client error", status: 422, expected: "catalog_http_client_error"},
		{name: "server error", status: 503, expected: "catalog_http_server_error"},
		{name: "unexpected not modified", status: 304, expected: "catalog_http_unexpected_status"},
		{name: "malformed json", status: 200, body: "<html>private token</html>", expected: "catalog_metadata_json"},
		{name: "null page", status: 200, body: "null", expected: "catalog_metadata_shape"},
		{name: "oversize", status: 200, body: strings.Repeat("x", metadataLimit+1), expected: "catalog_metadata_too_large"},
		{name: "broken body", status: 200, brokenBody: true, expected: "catalog_metadata_read"},
		{name: "transport", transportErr: errors.New("https://private.invalid?token=secret"), expected: "catalog_transport"},
		{name: "deadline", transportErr: context.DeadlineExceeded, expected: "catalog_deadline"},
		{name: "cancel", transportErr: context.Canceled, expected: "catalog_canceled"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			c := NewCatalog()
			c.client.Transport = roundTripFunc(func(req *http.Request) (*http.Response, error) {
				if tc.transportErr != nil {
					return nil, tc.transportErr
				}
				var r io.Reader = strings.NewReader(tc.body)
				if tc.brokenBody {
					r = catalogBrokenReader{}
				}
				return &http.Response{StatusCode: tc.status, Request: req, Header: http.Header{}, Body: io.NopCloser(r)}, nil
			})
			rows, obs, err := c.ListWithObservation(t.Context(), Camoucat, Platform{"linux", "amd64"})
			if rows != nil || obs != (CatalogObservation{}) || err == nil || CatalogFailureCode(err) != tc.expected {
				t.Fatalf("expected fixed classification %q; actual %q", tc.expected, CatalogFailureCode(err))
			}
		})
	}
	if CatalogFailureCode(errors.New("catalog_rate_limited https://private.invalid")) != "catalog_unclassified" || CatalogFailureCode(nil) != "" {
		t.Fatal("untrusted error text classified or no-op rejected")
	}
	c := NewCatalog()
	calls := 0
	page, _ := json.Marshal(make([]release, 100))
	c.client.Transport = roundTripFunc(func(req *http.Request) (*http.Response, error) {
		calls++
		return &http.Response{StatusCode: 200, Request: req, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(string(page)))}, nil
	})
	rows, obs, err := c.ListWithObservation(t.Context(), Camoucat, Platform{"linux", "amd64"})
	if rows != nil || obs != (CatalogObservation{}) || CatalogFailureCode(err) != "catalog_pagination_limit" || calls != 30 {
		t.Fatalf("paginated failure not bounded/classified: %q calls %d", CatalogFailureCode(err), calls)
	}
}

func TestCatalogObservationCountsRawAndEligibleSeparately(t *testing.T) {
	p := Platform{"linux", "amd64"}
	eligible := sample(Camoucat, "v159.0-beta.54", "camoucat-159.0-beta.54-lin.x86_64.zip", 54)
	for _, tc := range []struct {
		raw   []release
		want  CatalogObservation
		count int
	}{
		{[]release{}, CatalogObservation{Pages: 1}, 0},
		{[]release{{Tag: "fonts-v2"}}, CatalogObservation{Pages: 1, ReleaseRows: 1}, 0},
		{[]release{{Tag: "fonts-v2"}, eligible}, CatalogObservation{Pages: 1, ReleaseRows: 2, EligibleRows: 1}, 1},
	} {
		c := NewCatalog()
		calls := 0
		data, _ := json.Marshal(tc.raw)
		c.client.Transport = roundTripFunc(func(req *http.Request) (*http.Response, error) {
			calls++
			return &http.Response{StatusCode: 200, Request: req, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(string(data)))}, nil
		})
		rows, obs, err := c.ListWithObservation(t.Context(), Camoucat, p)
		if err != nil || obs != tc.want || len(rows) != tc.count || calls != 1 {
			t.Fatalf("invalid bounded observed counts: %+v", obs)
		}
		plain, err := c.List(t.Context(), Camoucat, p)
		if err != nil || len(plain) != len(rows) || calls != 2 {
			t.Fatal("ordinary List behavior changed")
		}
	}
}
