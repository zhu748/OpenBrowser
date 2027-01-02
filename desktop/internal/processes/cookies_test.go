package processes

import (
	"math"
	"testing"
)

func TestNormalizeCookiesValidation(t *testing.T) {
	out, err := normalizeCookies([]Cookie{{Name: "a", Value: "1", Domain: "example.test", SameSite: "Lax"}})
	if err != nil {
		t.Fatal(err)
	}
	if out[0].Path != "/" {
		t.Fatalf("expected default path '/', got %q", out[0].Path)
	}
	for _, bad := range [][]Cookie{
		nil,
		{{Name: "", Value: "1", Domain: "example.test"}},
		{{Name: "a", Value: "1", Domain: "example.test", Expires: -1}},
		{{Name: "a", Value: "1", Domain: "example.test", Expires: math.NaN()}},
		{{Name: "a", Value: "1", Domain: "example.test", Expires: math.Inf(1)}},
		{{Name: "a", Value: "1", Domain: "example.test", SameSite: "Invalid"}},
		{{Name: "a\r\n", Value: "1", Domain: "example.test"}},
	} {
		if _, err := normalizeCookies(bad); err == nil {
			t.Fatalf("malformed cookies accepted: %+v", bad)
		}
	}
}
