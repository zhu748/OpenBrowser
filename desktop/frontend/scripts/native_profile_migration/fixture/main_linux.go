//go:build linux && amd64

// Test-only fixed official installation into one fresh private preview config.
// No production binding, caller URL/version option, or executable launch.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"syscall"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"golang.org/x/sys/unix"
)

const (
	tag         = "158.0.8127.107"
	asset       = "ungoogled-chromium-158.0.8127.107-1-x86_64_linux.tar.xz"
	archiveURL  = "https://github.com/adryfish/fingerprint-chromium/releases/download/" + tag + "/" + asset
	bytes       = int64(167293320)
	archiveSHA  = "c2a1f0aae7e04b66a9e3603275399a15c56fc701658fd9a563e0e075c8050963"
	treeSHA     = "c296e527fd6a53647aa75ab3c13acc7d7225f883c63f7265e367e7388b2c750d"
	previewName = "OpenBrowser-Migration-Preview"
)

var targetRef = kernels.InstallRef{Kernel: kernels.FingerprintChromium, SHA256: archiveSHA}
var targetPlatform = kernels.Platform{OS: "linux", Arch: "amd64"}
var rootName = regexp.MustCompile(`^ob-profile-migration-[a-z0-9_]{8}$`)
var errFixture = errors.New("private synthetic fixture unconfirmed")
var errOfficial = errors.New("exact official stable release unconfirmed")

func privateDir(p string) bool {
	if !filepath.IsAbs(p) || filepath.Clean(p) != p {
		return false
	}
	st, e := os.Lstat(p)
	if e != nil || !st.IsDir() || st.Mode().Perm() != 0700 {
		return false
	}
	n, ok := st.Sys().(*syscall.Stat_t)
	if !ok || int(n.Uid) != os.Getuid() {
		return false
	}
	resolved, e := filepath.EvalSymlinks(p)
	return e == nil && resolved == p
}
func namesExactly(p string, expected ...string) bool {
	entries, e := os.ReadDir(p)
	if e != nil || len(entries) != len(expected) {
		return false
	}
	want := map[string]bool{}
	for _, n := range expected {
		want[n] = true
	}
	for _, x := range entries {
		if !want[x.Name()] || !x.IsDir() || !privateDir(filepath.Join(p, x.Name())) {
			return false
		}
	}
	return true
}
func checkedRoot(base, config string, install bool) (string, error) {
	if !filepath.IsAbs(base) || filepath.Clean(base) != base || !filepath.IsAbs(config) || filepath.Clean(config) != config {
		return "", errFixture
	}
	canonical, e := filepath.EvalSymlinks(base)
	if e != nil || canonical != base {
		return "", errFixture
	}
	root := filepath.Dir(config)
	if filepath.Dir(root) != base || filepath.Base(config) != "config" || !rootName.MatchString(filepath.Base(root)) || !privateDir(root) || !privateDir(config) {
		return "", errFixture
	}
	preview := filepath.Join(config, previewName)
	if !privateDir(preview) || !privateDir(filepath.Join(preview, "settings")) {
		return "", errFixture
	}
	if install {
		if !namesExactly(config, previewName) || !namesExactly(preview, "settings") {
			return "", errFixture
		}
	} else {
		for _, name := range []string{"kernel-cache", "kernels"} {
			if !privateDir(filepath.Join(preview, name)) {
				return "", errFixture
			}
		}
	}
	return preview, nil
}
func exactVersion(rows []kernels.Version) (kernels.Version, error) {
	var v kernels.Version
	n := 0
	for _, m := range rows {
		if m.Tag == tag {
			v = m
			n++
		}
	}
	if n != 1 || v.Kernel != targetRef.Kernel || v.Prerelease || v.Asset.Name != asset || v.Asset.URL != archiveURL || v.Asset.Size != bytes || v.Asset.SHA256 != archiveSHA || v.Asset.Format != "tar.xz" {
		return kernels.Version{}, errOfficial
	}
	return v, nil
}
func exactManifest(m kernels.Installed) bool {
	return m.Ref == targetRef && m.Tag == tag && m.Platform == targetPlatform && m.AssetName == asset && m.TreeSHA256 == treeSHA && m.Integrity == "verified" && m.PrereleaseKnown && !m.Prerelease && filepath.Base(m.Executable) == "chrome"
}
func diskGate(p string) error {
	var st unix.Statfs_t
	if e := unix.Statfs(p, &st); e != nil || st.Bsize <= 0 || st.Bavail < (uint64(8<<30)+uint64(st.Bsize)-1)/uint64(st.Bsize) {
		return errFixture
	}
	return nil
}

type receipt struct {
	Schema                 string `json:"schema"`
	Status                 string `json:"status"`
	Mode                   string `json:"mode"`
	Kernel                 string `json:"kernel"`
	Tag                    string `json:"tag"`
	ArchiveSHA256          string `json:"archiveSHA256"`
	TreeSHA256             string `json:"treeSHA256"`
	AssetBytes             int64  `json:"assetBytes"`
	VerifiedInventoryCount int    `json:"verifiedInventoryCount"`
	BrowserLaunch          bool   `json:"browserLaunch"`
	FailureCode            string `json:"failureCode,omitempty"`
}

func run(mode string) receipt {
	r := receipt{"ob-native-profile-kernel-fixture-v1", "incomplete", mode, string(targetRef.Kernel), tag, archiveSHA, treeSHA, bytes, 0, false, ""}
	fail := func(code string) receipt { r.FailureCode = code; return r }
	if (mode != "install" && mode != "verify") || os.Getuid() <= 0 || os.Getuid() != os.Geteuid() || kernels.HostPlatform() != targetPlatform || os.Getenv("GITHUB_ACTIONS") != "true" || os.Getenv("RUNNER_ENVIRONMENT") != "github-hosted" {
		return fail("host_or_mode_unconfirmed")
	}
	preview, e := checkedRoot(os.Getenv("RUNNER_TEMP"), os.Getenv("XDG_CONFIG_HOME"), mode == "install")
	if e != nil {
		return fail("private_fixture_unconfirmed")
	}
	if mode == "install" && diskGate(preview) != nil {
		return fail("capacity_unconfirmed")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	var selected kernels.Version
	if mode == "install" {
		rows, e := kernels.NewCatalog().List(ctx, targetRef.Kernel, targetPlatform)
		if e != nil {
			return fail(kernels.CatalogFailureCode(e))
		}
		selected, e = exactVersion(rows)
		if e != nil {
			return fail("exact_official_release_unconfirmed")
		}
	}
	cache, e := kernels.NewCache(filepath.Join(preview, "kernel-cache"))
	if e != nil {
		return fail("private_cache_unconfirmed")
	}
	store, e := kernels.NewStore(filepath.Join(preview, "kernels"), cache)
	if e != nil {
		return fail("private_store_unconfirmed")
	}
	if mode == "install" {
		m, e := store.Install(ctx, selected, nil)
		if e != nil || !exactManifest(m) {
			return fail("official_install_unconfirmed")
		}
	}
	m, e := store.Verify(ctx, targetRef)
	if e != nil || !exactManifest(m) {
		return fail("exact_tree_unconfirmed")
	}
	if _, e = store.CheckedExecutable(ctx, targetRef); e != nil {
		return fail("executable_identity_unconfirmed")
	}
	inv, e := store.InstalledVersionsContext(ctx)
	if e != nil || len(inv) != 1 || !exactManifest(inv[0]) {
		return fail("inventory_unconfirmed")
	}
	r.VerifiedInventoryCount = 1
	r.Status = "verified"
	return r
}
func main() {
	if len(os.Args) != 2 || (os.Args[1] != "install" && os.Args[1] != "verify") {
		fmt.Fprintln(os.Stderr, "fixed fixture mode required")
		os.Exit(2)
	}
	r := run(os.Args[1])
	_ = json.NewEncoder(os.Stdout).Encode(r)
	if r.Status != "verified" {
		os.Exit(1)
	}
}
