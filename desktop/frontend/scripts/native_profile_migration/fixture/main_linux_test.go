//go:build linux && amd64

package main

import (
	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"os"
	"path/filepath"
	"testing"
)

func TestExactOfficialStableSelection(t *testing.T) {
	v := kernels.Version{Kernel: targetRef.Kernel, Tag: tag, Asset: kernels.Asset{Name: asset, URL: archiveURL, Size: bytes, SHA256: archiveSHA, Format: "tar.xz"}}
	if _, e := exactVersion([]kernels.Version{v}); e != nil {
		t.Fatal(e)
	}
	for _, m := range []func(*kernels.Version){func(v *kernels.Version) { v.Asset.URL = "https://example.invalid" }, func(v *kernels.Version) { v.Asset.SHA256 = "bad" }, func(v *kernels.Version) { v.Asset.Size++ }, func(v *kernels.Version) { v.Prerelease = true }, func(v *kernels.Version) { v.Tag = "1.2.3.4" }} {
		x := v
		m(&x)
		if _, e := exactVersion([]kernels.Version{x}); e == nil {
			t.Fatal("incorrect official release accepted")
		}
	}
	if _, e := exactVersion([]kernels.Version{v, v}); e == nil {
		t.Fatal("ambiguous release accepted")
	}
}
func TestFreshPrivateFixtureRoot(t *testing.T) {
	base := t.TempDir()
	root := filepath.Join(base, "ob-profile-migration-abcdefgh")
	config := filepath.Join(root, "config")
	preview := filepath.Join(config, previewName)
	for _, p := range []string{root, config, preview, filepath.Join(preview, "settings")} {
		if e := os.Mkdir(p, 0700); e != nil {
			t.Fatal(e)
		}
	}
	if got, e := checkedRoot(base, config, true); e != nil || got != preview {
		t.Fatal("fresh root rejected")
	}
	if _, e := checkedRoot(filepath.Dir(base), config, true); e == nil {
		t.Fatal("outside direct runner scope accepted")
	}
	if e := os.Mkdir(filepath.Join(preview, "kernels"), 0700); e != nil {
		t.Fatal(e)
	}
	if _, e := checkedRoot(base, config, true); e == nil {
		t.Fatal("existing kernel root accepted")
	}
	if _, e := checkedRoot(base, config, false); e == nil {
		t.Fatal("missing cache accepted")
	}
	link := filepath.Join(root, "other")
	if e := os.Symlink(config, link); e == nil {
		if _, e := checkedRoot(base, link, true); e == nil {
			t.Fatal("symlink config accepted")
		}
	}
}
