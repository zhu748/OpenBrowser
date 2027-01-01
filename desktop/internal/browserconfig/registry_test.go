package browserconfig

import (
	"bytes"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
)

func TestReviewedArtifactsAreExactAndNotLaunchCertification(t *testing.T) {
	for _, target := range []Target{chromiumLinux, camoucatLinux} {
		r := Lookup(target)
		if !target.Valid() || !r.ArtifactReviewed || r.VersionObserved == "" {
			t.Fatal(r)
		}
		for _, f := range []Capability{r.ManagedProfileDirectory, r.UILanguage, r.UITheme} {
			if f.Supported || f.Reason == "" {
				t.Fatal("unverified feature enabled", f)
			}
		}
		// Review does not propagate to a reissued archive, an installation
		// with a different tree, new patch/build, or another native platform.
		for _, edit := range []func(*Target){
			func(p *Target) { p.Tag += ".1" },
			func(p *Target) { p.Platform.Arch = "arm64" },
			func(p *Target) { p.Platform.OS = "windows" },
			func(p *Target) { p.Platform.OS = "darwin" },
			func(p *Target) { p.ArchiveSHA256 = strings.Repeat("a", 64) },
			func(p *Target) { p.TreeSHA256 = strings.Repeat("b", 64) },
			func(p *Target) { p.Kernel = "camoufox" },
			func(p *Target) { p.Tag = "../../payload" },
		} {
			changed := target
			edit(&changed)
			other := Lookup(changed)
			if other.ArtifactReviewed || other.VersionObserved != "" {
				t.Fatal("review inherited", other)
			}
			for _, f := range []Capability{other.ManagedProfileDirectory, other.UILanguage, other.UITheme} {
				if f.Supported || f.Evidence != None || f.Reason == "" {
					t.Fatal("unknown target activated", f)
				}
			}
		}
	}
}
func TestExplicitDisabledBooleansInReport(t *testing.T) {
	b, e := json.Marshal(Lookup(Target{}))
	if e != nil {
		t.Fatal(e)
	}
	if bytes.Count(b, []byte(`"supported":false`)) != 3 {
		t.Fatal(string(b))
	}
}
func TestFromInstalledUsesOnlyImmutableIdentity(t *testing.T) {
	p := chromiumLinux
	v := kernels.Installed{Ref: kernels.InstallRef{Kernel: p.Kernel, SHA256: p.ArchiveSHA256}, Tag: p.Tag, Platform: p.Platform, TreeSHA256: p.TreeSHA256,
		Executable: "ignored", Integrity: "unknown", AssetName: "ignored"}
	if FromInstalled(v) != p {
		t.Fatal(FromInstalled(v))
	}
	// Mapping an inventory record is not validation of its installed bytes.
}
func TestConfigPolicy(t *testing.T) {
	for _, p := range []Target{chromiumLinux, camoucatLinux, {Kernel: kernels.Camoucat, Tag: "v160.0", Platform: kernels.Platform{OS: "darwin", Arch: "arm64"}, ArchiveSHA256: strings.Repeat("c", 64), TreeSHA256: strings.Repeat("d", 64)}} {
		if err := Default().ValidateFor(p); err != nil {
			t.Fatal(err)
		}
		for _, locale := range []string{"zh-CN", "en", "ru"} {
			c := Default()
			c.UILanguage = locale
			if c.Validate() != nil || !errors.Is(c.ValidateFor(p), ErrUnsupported) {
				t.Fatal(c)
			}
		}
		for _, theme := range []string{"system", "dark", "light"} {
			c := Default()
			c.UITheme = theme
			if c.Validate() != nil || !errors.Is(c.ValidateFor(p), ErrUnsupported) {
				t.Fatal(c)
			}
		}
	}
	if !errors.Is(Default().ValidateFor(Target{}), ErrInvalid) {
		t.Fatal("invalid target accepted")
	}
	for _, c := range []Config{{}, {Schema: 2, UILanguage: Unchanged, UITheme: Unchanged}, {Schema: 1, UILanguage: "en-US", UITheme: Unchanged}, {Schema: 1, UILanguage: Unchanged, UITheme: "auto"}} {
		if !errors.Is(c.Validate(), ErrInvalid) {
			t.Fatal(c)
		}
	}
}
func TestStrictConfigJSON(t *testing.T) {
	ok := `{"schema":1,"uiLanguage":"unchanged","uiTheme":"unchanged"}`
	if c, e := Decode([]byte(ok)); e != nil || c != Default() {
		t.Fatal(c, e)
	}
	for _, bad := range []string{
		"", "null", "[]", ok + "null", ok[:len(ok)-1],
		ok[:len(ok)-1] + `,"schema":1}`,
		ok[:len(ok)-1] + `,"profilePath":"outside"}`,
		ok[:len(ok)-1] + `,"unknown":{}}`,
		`{"Schema":1,"uiLanguage":"unchanged","uiTheme":"unchanged"}`,
		`{"schema":1,"uiLanguage":"unchanged"}`,
		`{"schema":1,"uiLanguage":null,"uiTheme":"unchanged"}`,
		`{"schema":"1","uiLanguage":"unchanged","uiTheme":"unchanged"}`,
		ok + strings.Repeat(" ", 512),
	} {
		if c, e := Decode([]byte(bad)); !errors.Is(e, ErrInvalid) || c != (Config{}) {
			t.Fatal("accepted invalid JSON", bad, c, e)
		}
	}
}
