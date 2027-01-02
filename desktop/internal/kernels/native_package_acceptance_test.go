package kernels

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// This is a distribution/install-integrity observation, never a runtime,
// UI-click, executable launch, browser feature or publisher-signature test.
type nativePackageReport struct {
	Schema                    string   `json:"schema"`
	Mode                      string   `json:"mode"`
	Platform                  Platform `json:"platform"`
	Kernel                    KernelID `json:"kernel,omitempty"`
	Status                    string   `json:"status"`
	Phase                     string   `json:"phase"`
	FailureCode               string   `json:"failureCode,omitempty"`
	CatalogEligible           int      `json:"catalogEligible"`
	CatalogStable             int      `json:"catalogStable"`
	AllowPrerelease           bool     `json:"allowPrerelease"`
	Tag                       string   `json:"tag,omitempty"`
	Prerelease                bool     `json:"prerelease"`
	AssetName                 string   `json:"assetName,omitempty"`
	Format                    string   `json:"format,omitempty"`
	OfficialArchiveBytes      int64    `json:"officialArchiveBytes,omitempty"`
	OfficialArchiveSHA256     string   `json:"officialArchiveSHA256,omitempty"`
	ObservedArchiveBytes      int64    `json:"observedArchiveBytes,omitempty"`
	ObservedArchiveSHA256     string   `json:"observedArchiveSHA256,omitempty"`
	InstalledTreeSHA256       string   `json:"installedTreeSHA256,omitempty"`
	FirstCacheHTTPAttempts    int64    `json:"firstCacheHTTPAttempts"`
	FirstDownloadObserved     bool     `json:"firstDownloadObserved"`
	FirstInventoryVerified    bool     `json:"firstInventoryVerified"`
	FirstFullVerify           bool     `json:"firstFullVerify"`
	ReopenedInventoryVerified bool     `json:"reopenedInventoryVerified"`
	RepeatCacheHTTPAttempts   int64    `json:"repeatCacheHTTPAttempts"`
	RepeatArchiveSHA256       string   `json:"repeatArchiveSHA256,omitempty"`
	RepeatFullVerify          bool     `json:"repeatFullVerify"`
	RepeatInventoryVerified   bool     `json:"repeatInventoryVerified"`
	SameGenerationRetained    bool     `json:"sameGenerationRetained"`
	SameCacheArchiveRetained  bool     `json:"sameCacheArchiveRetained"`
	RepeatNoCacheHTTP         bool     `json:"repeatNoCacheHTTP"`
	PinsUnchanged             bool     `json:"pinsUnchanged"`
	BrowserExecuted           bool     `json:"browserExecuted"`
}

var (
	errAcceptanceNoEligible  = errors.New("no_eligible_catalog_release")
	errAcceptanceNoStable    = errors.New("no_stable_in_returned_catalog")
	errAcceptanceNoBeta      = errors.New("no_explicit_beta_in_returned_catalog")
	errAcceptanceBadCatalog  = errors.New("unexpected_catalog_shape")
	errAcceptanceFreshRoot   = errors.New("test_root_not_fresh")
	errAcceptanceReceipt     = errors.New("installed_receipt_mismatch")
	errAcceptanceProgress    = errors.New("download_progress_not_confirmed")
	errAcceptanceLayout      = errors.New("unexpected_installed_layout")
	errAcceptanceRepeatHTTP  = errors.New("unexpected_repeat_cache_http")
	errAcceptanceNotRetained = errors.New("existing_generation_not_retained")
)

// Catalog.List already orders the eligible (at most ten) releases by newest
// publication time. Preserve its exact in-process selected Version handle.
// Absence of a stable candidate means absence within the returned catalog,
// not absence in all upstream history.
func acceptanceVersion(rows []Version, allowPrerelease bool) (Version, int, error) {
	if len(rows) == 0 {
		return Version{}, 0, errAcceptanceNoEligible
	}
	if len(rows) > 10 {
		return Version{}, 0, errAcceptanceBadCatalog
	}
	stable := 0
	var selected Version
	for _, v := range rows {
		if !v.Prerelease {
			if stable == 0 {
				selected = v
			}
			stable++
		}
	}
	if stable != 0 {
		return selected, stable, nil
	}
	if !allowPrerelease {
		return Version{}, 0, errAcceptanceNoStable
	}
	// The explicit approval is for a publisher-labeled beta test only;
	// do not silently use an alpha, RC, or numeric prerelease without that
	// channel evidence. Stable releases still always take precedence.
	for _, v := range rows {
		if v.Prerelease && strings.Contains(v.Tag, "-beta.") {
			return v, 0, nil
		}
	}
	return Version{}, 0, errAcceptanceNoBeta
}

// Wrap only the actual cache transport: the real transport, request creation,
// TLS, redirect allowlist, range checks and cache verification still belong to
// Cache. On a repeated install, deny and count every unexpected attempt. A
// zero count proves no Cache HTTP RoundTrip was attempted by that install,
// rather than inferring reuse from a progress callback or elapsed time.
type packageHTTPProbe struct {
	base     http.RoundTripper
	deny     bool
	attempts atomic.Int64
}

func (p *packageHTTPProbe) RoundTrip(r *http.Request) (*http.Response, error) {
	p.attempts.Add(1)
	if p.deny {
		return nil, errAcceptanceRepeatHTTP
	}
	return p.base.RoundTrip(r)
}
func (p *packageHTTPProbe) CloseIdleConnections() {
	if c, ok := p.base.(interface{ CloseIdleConnections() }); ok {
		c.CloseIdleConnections()
	}
}

func attachAcceptanceTransport(cache *Cache, base http.RoundTripper, deny bool) *packageHTTPProbe {
	if base == nil {
		base = cache.client.Transport
		if base == nil {
			base = http.DefaultTransport
		}
	}
	p := &packageHTTPProbe{base: base, deny: deny}
	cache.client.Transport = p
	return p
}

func packageReceiptMatches(v Version, m Installed) bool {
	return m.Ref == (InstallRef{Kernel: v.Kernel, SHA256: v.Asset.SHA256}) &&
		m.Tag == v.Tag && m.Platform == HostPlatform() && m.AssetName == v.Asset.Name &&
		m.PrereleaseKnown && m.Prerelease == v.Prerelease && m.Integrity == "verified" && m.Diagnostic == "" &&
		shaDigest.MatchString("sha256:"+m.TreeSHA256) && !m.CreatedAt.IsZero() && m.Executable != ""
}
func samePackageReceipt(a, b Installed) bool {
	if !a.CreatedAt.Equal(b.CreatedAt) {
		return false
	}
	a.CreatedAt = time.Time{}
	b.CreatedAt = time.Time{}
	return a == b
}
func verifyAcceptanceReceipt(ctx context.Context, s *Store, v Version, want Installed) error {
	actual, e := s.Verify(ctx, want.Ref)
	if e != nil {
		return e
	}
	if !packageReceiptMatches(v, actual) || !samePackageReceipt(want, actual) {
		return errAcceptanceReceipt
	}
	return nil
}
func verifyAcceptanceInventory(ctx context.Context, s *Store, v Version, want Installed) error {
	rows, e := s.InstalledVersionsContext(ctx)
	if e != nil {
		return e
	}
	if len(rows) != 1 || !packageReceiptMatches(v, rows[0]) || !samePackageReceipt(want, rows[0]) {
		return errAcceptanceReceipt
	}
	return nil
}

// Independently measure the actual cached file bytes after production install,
// while holding the precise root-relative regular file descriptor.
type observedPackageArchive struct {
	info   os.FileInfo
	bytes  int64
	digest string
}

func observeAcceptanceArchive(ctx context.Context, cacheDir string, a Asset) (observedPackageArchive, error) {
	root, e := os.OpenRoot(cacheDir)
	if e != nil {
		return observedPackageArchive{}, e
	}
	defer root.Close()
	name := a.SHA256 + ".archive"
	entries, e := fs.ReadDir(root.FS(), ".")
	if e != nil {
		return observedPackageArchive{}, e
	}
	// Fresh per-case directory: only the published immutable archive and its
	// lock are expected, never a leftover partial archive or extra file.
	if len(entries) != 2 {
		return observedPackageArchive{}, errAcceptanceLayout
	}
	for _, entry := range entries {
		if entry.Name() != name && entry.Name() != a.SHA256+".lock" {
			return observedPackageArchive{}, errAcceptanceLayout
		}
	}
	before, e := root.Lstat(name)
	if e != nil {
		return observedPackageArchive{}, e
	}
	if !before.Mode().IsRegular() || before.Size() != a.Size {
		return observedPackageArchive{}, ErrIntegrity
	}
	f, e := root.Open(name)
	if e != nil {
		return observedPackageArchive{}, e
	}
	defer f.Close()
	held, e := f.Stat()
	if e != nil {
		return observedPackageArchive{}, e
	}
	if !archiveInfoMatches(before, held, a.Size) {
		return observedPackageArchive{}, ErrIntegrity
	}
	h := sha256.New()
	n, e := io.Copy(h, contextReader{ctx, io.LimitReader(f, a.Size+1)})
	if e != nil {
		return observedPackageArchive{}, e
	}
	digest := hex.EncodeToString(h.Sum(nil))
	after, e := f.Stat()
	if e != nil {
		return observedPackageArchive{}, e
	}
	if n != a.Size || digest != a.SHA256 || !archiveInfoMatches(held, after, a.Size) {
		return observedPackageArchive{}, ErrIntegrity
	}
	if e = archiveNamedAs(root, name, f, a.Size); e != nil {
		return observedPackageArchive{}, e
	}
	return observedPackageArchive{info: after, bytes: n, digest: digest}, ctx.Err()
}

type observedPackageLayout struct{ generation, manifest, payload os.FileInfo }

// No path from the archive or renderer is executed or used to make an
// arbitrary filesystem choice. Observe canonical generation metadata only.
func observeAcceptanceLayout(s *Store, ref InstallRef) (observedPackageLayout, error) {
	var result observedPackageLayout
	name, e := refName(ref)
	if e != nil {
		return result, e
	}
	root, e := os.OpenRoot(s.dir)
	if e != nil {
		return result, e
	}
	defer root.Close()
	entries, e := fs.ReadDir(root.FS(), "versions")
	if e != nil {
		return result, e
	}
	if len(entries) != 1 || entries[0].Name() != name || !entries[0].IsDir() {
		return result, errAcceptanceLayout
	}
	pins, e := fs.ReadDir(root.FS(), "pins")
	if e != nil {
		return result, e
	}
	if len(pins) != 0 {
		return result, errAcceptanceLayout
	}
	g, e := root.OpenRoot(filepath.Join("versions", name))
	if e != nil {
		return result, e
	}
	defer g.Close()
	result.generation, e = g.Stat(".")
	if e != nil || !result.generation.IsDir() {
		return result, errors.Join(errAcceptanceLayout, e)
	}
	manifest, e := g.Open("install.json")
	if e != nil {
		return result, e
	}
	defer manifest.Close()
	result.manifest, e = manifest.Stat()
	if e != nil || !result.manifest.Mode().IsRegular() {
		return result, errors.Join(errAcceptanceLayout, e)
	}
	payload, e := g.OpenRoot("payload")
	if e != nil {
		return result, e
	}
	defer payload.Close()
	result.payload, e = payload.Stat(".")
	if e != nil || !result.payload.IsDir() {
		return result, errors.Join(errAcceptanceLayout, e)
	}
	return result, nil
}
func sameAcceptanceLayout(a, b observedPackageLayout) bool {
	return os.SameFile(a.generation, b.generation) && os.SameFile(a.manifest, b.manifest) &&
		os.SameFile(a.payload, b.payload) && a.manifest.Size() == b.manifest.Size() &&
		a.manifest.ModTime().Equal(b.manifest.ModTime())
}

// Both actual CI and offline fixtures call the same acceptance path. work is
// freshly allocated by testing.TempDir; no existing profile or caller-supplied
// cache.Store is opened.
func runNativePackageAcceptance(ctx context.Context, work string, v Version, transport http.RoundTripper, r *nativePackageReport) error {
	r.Phase = "fresh_work_root"
	entries, e := os.ReadDir(work)
	if e != nil {
		return e
	}
	if len(entries) != 0 {
		return errAcceptanceFreshRoot
	}
	cacheDir, storeDir := filepath.Join(work, "cache"), filepath.Join(work, "store")
	c, e := NewCache(cacheDir)
	if e != nil {
		return e
	}
	first := attachAcceptanceTransport(c, transport, false)
	defer first.CloseIdleConnections()
	defer func() { r.FirstCacheHTTPAttempts = first.attempts.Load() }()
	s, e := NewStore(storeDir, c)
	if e != nil {
		return e
	}
	rows, e := s.InstalledVersionsContext(ctx)
	if e != nil {
		return e
	}
	if len(rows) != 0 {
		return errAcceptanceFreshRoot
	}
	r.Phase = "first_download_or_install"
	complete, badProgress := false, false
	m, installErr := s.Install(ctx, v, func(received, total int64) {
		if total != v.Asset.Size || received < 0 || received > total {
			badProgress = true
		}
		if total == v.Asset.Size && received == total {
			complete = true
		}
	})
	// Even when extraction/publication fails, a complete verified cache file
	// can establish the distinct successful download phase. Never invent
	// that evidence from progress alone, or repeat a failed installation.
	var a observedPackageArchive
	var archiveErr error
	if complete && !badProgress && first.attempts.Load() > 0 {
		a, archiveErr = observeAcceptanceArchive(ctx, cacheDir, v.Asset)
		if archiveErr == nil {
			r.ObservedArchiveBytes = a.bytes
			r.ObservedArchiveSHA256 = a.digest
			r.FirstDownloadObserved = true
		}
	}
	if installErr != nil {
		if r.FirstDownloadObserved {
			r.Phase = "first_install"
		}
		return installErr
	}
	r.Phase = "first_download_observation"
	if !complete || badProgress || first.attempts.Load() == 0 {
		return errAcceptanceProgress
	}
	r.Phase = "archive_sha256"
	if archiveErr != nil {
		return archiveErr
	}
	if !r.FirstDownloadObserved {
		return ErrIntegrity
	}
	r.Phase = "first_install_receipt"
	// A publication/durability uncertainty is not a passing install result.
	if !packageReceiptMatches(v, m) {
		return errAcceptanceReceipt
	}
	r.InstalledTreeSHA256 = m.TreeSHA256
	r.Phase = "first_verify"
	if e = verifyAcceptanceReceipt(ctx, s, v, m); e != nil {
		return e
	}
	r.FirstFullVerify = true
	r.Phase = "first_inventory"
	if e = verifyAcceptanceInventory(ctx, s, v, m); e != nil {
		return e
	}
	r.FirstInventoryVerified = true
	r.Phase = "first_layout"
	layout, e := observeAcceptanceLayout(s, m.Ref)
	if e != nil {
		return e
	}
	// New cache and store instances must find the persisted exact generation.
	// Denial is test-local: no transport/TLS policy or production API changes.
	r.Phase = "reopen"
	c2, e := NewCache(cacheDir)
	if e != nil {
		return e
	}
	repeat := attachAcceptanceTransport(c2, transport, true)
	defer repeat.CloseIdleConnections()
	defer func() { r.RepeatCacheHTTPAttempts = repeat.attempts.Load() }()
	s2, e := NewStore(storeDir, c2)
	if e != nil {
		return e
	}
	r.Phase = "reopened_inventory"
	if e = verifyAcceptanceInventory(ctx, s2, v, m); e != nil {
		return e
	}
	r.ReopenedInventoryVerified = true
	r.Phase = "repeat_install"
	m2, e := s2.Install(ctx, v, nil)
	if repeat.attempts.Load() != 0 {
		return errAcceptanceRepeatHTTP
	}
	if e != nil {
		return e
	}
	if !packageReceiptMatches(v, m2) || !samePackageReceipt(m, m2) {
		return errAcceptanceReceipt
	}
	r.Phase = "repeat_archive_sha256"
	a2, e := observeAcceptanceArchive(ctx, cacheDir, v.Asset)
	if e != nil {
		return e
	}
	r.RepeatArchiveSHA256 = a2.digest
	r.SameCacheArchiveRetained = archiveInfoMatches(a.info, a2.info, v.Asset.Size) && a2.digest == a.digest
	if !r.SameCacheArchiveRetained {
		return errAcceptanceNotRetained
	}
	r.Phase = "repeat_verify"
	if e = verifyAcceptanceReceipt(ctx, s2, v, m); e != nil {
		return e
	}
	r.RepeatFullVerify = true
	r.Phase = "repeat_inventory"
	if e = verifyAcceptanceInventory(ctx, s2, v, m); e != nil {
		return e
	}
	r.RepeatInventoryVerified = true
	r.Phase = "repeat_layout"
	layout2, e := observeAcceptanceLayout(s2, m.Ref)
	if e != nil {
		return e
	}
	r.SameGenerationRetained = sameAcceptanceLayout(layout, layout2)
	if !r.SameGenerationRetained {
		return errAcceptanceNotRetained
	}
	r.PinsUnchanged = true
	r.RepeatNoCacheHTTP = repeat.attempts.Load() == 0
	if !r.RepeatNoCacheHTTP {
		return errAcceptanceRepeatHTTP
	}
	if e = ctx.Err(); e != nil {
		return e
	}
	r.Phase = "complete"
	return nil
}

// Log only known, bounded stage/error codes. In particular never echo a
// transport URL or signed CDN redirect, private path, or raw archive contents.
func nativePackageFailureCode(e error) string {
	for _, tt := range []struct {
		err  error
		code string
	}{
		{errAcceptanceNoEligible, "no_eligible_catalog_release"},
		{errAcceptanceNoStable, "no_stable_in_returned_catalog"},
		{errAcceptanceNoBeta, "no_explicit_beta_in_returned_catalog"},
		{errAcceptanceBadCatalog, "unexpected_catalog_shape"},
		{errAcceptanceFreshRoot, "test_root_not_fresh"},
		{errAcceptanceReceipt, "installed_receipt_mismatch"},
		{errAcceptanceProgress, "download_progress_not_confirmed"},
		{errAcceptanceLayout, "unexpected_installed_layout"},
		{errAcceptanceRepeatHTTP, "unexpected_repeat_cache_http"},
		{errAcceptanceNotRetained, "existing_generation_not_retained"},
		{ErrInstallPublicationUnconfirmed, "publication_unconfirmed"},
		{ErrDurabilityUncertain, "durability_uncertain"},
		{ErrReleaseIdentityConflict, "release_identity_conflict"},
		{ErrIntegrity, "integrity_failure"},
		{errDownloadIdle, "download_idle_timeout"},
		{context.Canceled, "cancelled"},
		{context.DeadlineExceeded, "deadline_exceeded"},
		{os.ErrPermission, "permission_denied"},
		{os.ErrNotExist, "required_file_missing"},
		{io.ErrUnexpectedEOF, "incomplete_stream"},
	} {
		if errors.Is(e, tt.err) {
			return tt.code
		}
	}
	var transport *url.Error
	if errors.As(e, &transport) {
		return "http_transport_failure"
	}
	if e != nil {
		for _, prefix := range []string{"GitHub releases: HTTP ", "release asset: HTTP "} {
			if code, ok := strings.CutPrefix(e.Error(), prefix); ok {
				if n, x := strconv.Atoi(code); x == nil && n >= 100 && n <= 599 {
					return "http_" + strconv.Itoa(n)
				}
			}
		}
	}
	return "operation_failed"
}

func TestNativeOfficialPackageInstall(t *testing.T) {
	if os.Getenv("OPENBROWSER_NATIVE_PACKAGE_INSTALL") != "1" {
		t.Skip("opt-in native official release installation integrity only")
	}
	r := nativePackageReport{Schema: "ob-native-package-install-v1", Mode: "live-official-package-install", Platform: HostPlatform(), Status: "failed", Phase: "configuration"}
	// Registered before TempDir cleanup: a cleanup failure cannot report a
	// passing test. No archive/executable bytes enter a report or artifact.
	t.Cleanup(func() {
		if !t.Failed() && r.Phase == "complete" {
			r.Status = "passed"
		} else if r.FailureCode == "" {
			r.FailureCode = "test_or_cleanup_failed"
			if r.Phase == "complete" {
				r.Phase = "cleanup"
			}
		}
		body, _ := json.Marshal(r)
		t.Logf("native-package-install-report %s", body)
	})
	fail := func(e error) {
		r.FailureCode = nativePackageFailureCode(e)
		t.Fatalf("native package acceptance failed at %s: %s", r.Phase, r.FailureCode)
	}
	id := KernelID(os.Getenv("OPENBROWSER_NATIVE_PACKAGE_CHANNEL"))
	if id != FingerprintChromium && id != Camoucat {
		r.FailureCode = "invalid_channel"
		t.Fatal("invalid native package channel")
	}
	r.Kernel = id
	if r.Platform.Arch != "amd64" || (r.Platform.OS != "windows" && r.Platform.OS != "linux") || os.Getenv("OPENBROWSER_NATIVE_PACKAGE_OS") != r.Platform.OS {
		r.FailureCode = "native_platform_mismatch"
		t.Fatal("expected native Windows/Linux amd64 runner")
	}
	allow := os.Getenv("OPENBROWSER_NATIVE_PACKAGE_ALLOW_PRERELEASE")
	if allow != "" && allow != "0" && allow != "1" {
		r.FailureCode = "invalid_prerelease_option"
		t.Fatal("invalid prerelease acceptance option")
	}
	r.AllowPrerelease = allow == "1"
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Minute)
	defer cancel()
	catalog := NewCatalog()
	defer catalog.client.CloseIdleConnections()
	r.Phase = "official_catalog"
	rows, e := catalog.List(ctx, id, r.Platform)
	if e != nil {
		fail(e)
	}
	r.CatalogEligible = len(rows)
	v, stable, e := acceptanceVersion(rows, r.AllowPrerelease)
	r.CatalogStable = stable
	if e != nil {
		fail(e)
	}
	r.Tag = v.Tag
	r.Prerelease = v.Prerelease
	r.AssetName = v.Asset.Name
	r.Format = v.Asset.Format
	r.OfficialArchiveBytes = v.Asset.Size
	r.OfficialArchiveSHA256 = v.Asset.SHA256
	r.Phase = "private_ci_directory"
	work := t.TempDir()
	if e = runNativePackageAcceptance(ctx, work, v, nil, &r); e != nil {
		fail(e)
	}
}

func TestNativePackageAcceptanceSelection(t *testing.T) {
	beta := Version{Tag: "v159.0-beta.54", Prerelease: true}
	stable := Version{Tag: "v158.0"}
	older := Version{Tag: "v157.0"}
	for _, allow := range []bool{false, true} {
		v, n, e := acceptanceVersion([]Version{beta, stable, older}, allow)
		if e != nil || n != 2 || v.Tag != stable.Tag {
			t.Fatal(v, n, e)
		}
	}
	if _, n, e := acceptanceVersion([]Version{beta}, false); n != 0 || !errors.Is(e, errAcceptanceNoStable) {
		t.Fatal(n, e)
	}
	if v, n, e := acceptanceVersion([]Version{beta}, true); n != 0 || e != nil || v.Tag != beta.Tag {
		t.Fatal(v, n, e)
	}
	rc := Version{Tag: "v160.0-rc.1", Prerelease: true}
	if v, n, e := acceptanceVersion([]Version{rc, beta}, true); e != nil || n != 0 || v.Tag != beta.Tag {
		t.Fatal(v, n, e)
	}
	if _, _, e := acceptanceVersion([]Version{rc}, true); !errors.Is(e, errAcceptanceNoBeta) {
		t.Fatal(e)
	}
	if _, _, e := acceptanceVersion(nil, true); !errors.Is(e, errAcceptanceNoEligible) {
		t.Fatal(e)
	}
	if _, _, e := acceptanceVersion(make([]Version, 11), true); !errors.Is(e, errAcceptanceBadCatalog) {
		t.Fatal(e)
	}
}

func TestNativePackageAcceptanceSynthetic(t *testing.T) {
	exe, e := os.Executable()
	if e != nil {
		t.Fatal(e)
	}
	binary, e := os.ReadFile(exe)
	if e != nil {
		t.Fatal(e)
	}
	// The test executable is merely inert package fixture bytes. It is never
	// run from the extracted location.
	entry := "bin/camoucat-bin"
	switch runtime.GOOS {
	case "windows":
		entry += ".exe"
	case "darwin":
		entry = "Camoucat.app/Contents/MacOS/camoucat-bin"
	}
	body := zipBytes(t, zipEntry{entry, binary, 0755}, zipEntry{"release-info", []byte("synthetic distribution fixture"), 0644})
	v, url := nativePackage(t, "v999.0", body)
	transport := roundTripFunc(func(q *http.Request) (*http.Response, error) {
		if q.URL.String() != url {
			return nil, errors.New("unexpected synthetic URL")
		}
		return resp(200, body), nil
	})
	r := nativePackageReport{Mode: "synthetic-fixture"}
	if e = runNativePackageAcceptance(context.Background(), t.TempDir(), v, transport, &r); e != nil {
		t.Fatal(r.Phase, e)
	}
	if r.Phase != "complete" || !r.FirstDownloadObserved || r.FirstCacheHTTPAttempts != 1 || !r.FirstFullVerify || !r.FirstInventoryVerified ||
		!r.ReopenedInventoryVerified || !r.RepeatFullVerify || !r.RepeatInventoryVerified || !r.SameCacheArchiveRetained ||
		!r.SameGenerationRetained || !r.PinsUnchanged || !r.RepeatNoCacheHTTP || r.RepeatCacheHTTPAttempts != 0 ||
		r.ObservedArchiveSHA256 != v.Asset.SHA256 || r.RepeatArchiveSHA256 != v.Asset.SHA256 || r.BrowserExecuted {
		t.Fatal(r)
	}
}

func TestNativePackageAcceptanceSyntheticHashFailure(t *testing.T) {
	body := []byte("declared synthetic archive")
	v, _ := nativePackage(t, "v999.0", body)
	bad := append([]byte(nil), body...)
	bad[0] ^= 1
	work := t.TempDir()
	r := nativePackageReport{Mode: "synthetic-fixture"}
	e := runNativePackageAcceptance(context.Background(), work, v, roundTripFunc(func(*http.Request) (*http.Response, error) { return resp(200, bad), nil }), &r)
	if !errors.Is(e, ErrIntegrity) || r.Phase != "first_download_or_install" || r.FirstDownloadObserved || r.RepeatNoCacheHTTP {
		t.Fatal(r, e)
	}
	versions, e := os.ReadDir(filepath.Join(work, "store", "versions"))
	if e != nil || len(versions) != 0 {
		t.Fatal(versions, e)
	}
}

func TestNativePackageAcceptanceSyntheticInstallFailureRetainsDownloadEvidence(t *testing.T) {
	entry := "bin/camoucat-bin"
	switch runtime.GOOS {
	case "windows":
		entry += ".exe"
	case "darwin":
		entry = "Camoucat.app/Contents/MacOS/camoucat-bin"
	}
	body := zipBytes(t, zipEntry{entry, []byte("not an executable"), 0755})
	v, _ := nativePackage(t, "v999.0", body)
	work := t.TempDir()
	r := nativePackageReport{Mode: "synthetic-fixture"}
	e := runNativePackageAcceptance(context.Background(), work, v, roundTripFunc(func(*http.Request) (*http.Response, error) { return resp(200, body), nil }), &r)
	if e == nil || r.Phase != "first_install" || !r.FirstDownloadObserved || r.ObservedArchiveSHA256 != v.Asset.SHA256 || r.InstalledTreeSHA256 != "" || r.RepeatNoCacheHTTP {
		t.Fatal(r, e)
	}
	rows, e := os.ReadDir(filepath.Join(work, "store", "versions"))
	if e != nil || len(rows) != 0 {
		t.Fatal(rows, e)
	}
}

func TestNativePackageAcceptanceRepeatTransportDeniesBeforeDelegate(t *testing.T) {
	called := false
	p := &packageHTTPProbe{deny: true, base: roundTripFunc(func(*http.Request) (*http.Response, error) {
		called = true
		return nil, errors.New("unexpected delegate")
	})}
	q, e := http.NewRequest("GET", "https://fixture.invalid/release", nil)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = p.RoundTrip(q); !errors.Is(e, errAcceptanceRepeatHTTP) || called || p.attempts.Load() != 1 {
		t.Fatal(e, called, p.attempts.Load())
	}
}
