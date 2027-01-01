package kernels

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"testing"
	"time"
)

var errVersionPair = errors.New("two distinct eligible versions required")
var errVersionPairSpace = errors.New("insufficient measured disposable free space")
var versionPairBeta = regexp.MustCompile(`-beta\.[0-9]+$`)

// Preserve the exact catalog handles, prefer two distinct stable releases,
// and fill the shortage only with explicitly approved publisher-labeled beta.
// Return current/newer first, then older, in original publication order even
// when the one remaining stable candidate was published before the beta.
func selectVersionPair(rows []Version, id KernelID, allowBeta bool) (pair [2]Version, indices [2]int, stable int, err error) {
	if len(rows) < 2 || len(rows) > 10 {
		return pair, indices, 0, errVersionPair
	}
	tags := map[string]bool{}
	for i, v := range rows {
		if v.Kernel != id || !validTag(id, v.Tag) || !shaDigest.MatchString("sha256:"+v.Asset.SHA256) ||
			v.Asset.Size <= 0 || v.Asset.Size > maxAssetBytes || v.PublishedAt.IsZero() || tags[v.Tag] ||
			(i > 0 && v.PublishedAt.After(rows[i-1].PublishedAt)) {
			return pair, indices, stable, errVersionPair
		}
		tags[v.Tag] = true
		if !v.Prerelease {
			stable++
		}
	}
	selected := []int{}
	add := func(i int) {
		if len(selected) == 2 {
			return
		}
		for _, k := range selected {
			if rows[k].Asset.SHA256 == rows[i].Asset.SHA256 {
				return
			}
		}
		selected = append(selected, i)
	}
	for i, v := range rows {
		if !v.Prerelease {
			add(i)
		}
	}
	if allowBeta && len(selected) < 2 {
		for i, v := range rows {
			if v.Prerelease && versionPairBeta.MatchString(v.Tag) {
				add(i)
			}
		}
	}
	if len(selected) != 2 {
		return pair, indices, stable, errVersionPair
	}
	sort.Ints(selected)
	// Equal publication timestamps are possible; catalog order still has a
	// deterministic asset-ID tiebreak. Never imply a semantic version order.
	for i, k := range selected {
		pair[i] = rows[k]
		indices[i] = k
	}
	return pair, indices, stable, nil
}

type pairPackageEvidence struct {
	Tag                    string    `json:"tag"`
	Prerelease             bool      `json:"prerelease"`
	CatalogIndex           int       `json:"catalogIndex"`
	PublishedAt            time.Time `json:"publishedAt"`
	ArchiveBytes           int64     `json:"archiveBytes"`
	ArchiveSHA256          string    `json:"archiveSHA256"`
	ObservedArchiveSHA256  string    `json:"observedArchiveSHA256,omitempty"`
	TreeSHA256             string    `json:"treeSHA256,omitempty"`
	VerifiedPayloadBytes   int64     `json:"verifiedPayloadBytes,omitempty"`
	AvailableBeforeInstall uint64    `json:"availableBeforeInstall"`
	RequiredBeforeInstall  uint64    `json:"requiredBeforeInstall"`
	Verified               bool      `json:"verified"`
}
type versionPairReport struct {
	Schema                       string              `json:"schema"`
	Status                       string              `json:"status"`
	Phase                        string              `json:"phase"`
	FailureCode                  string              `json:"failureCode,omitempty"`
	Platform                     Platform            `json:"platform"`
	Kernel                       KernelID            `json:"kernel"`
	CatalogEligible              int                 `json:"catalogEligible"`
	CatalogStable                int                 `json:"catalogStable"`
	AllowTestBeta                bool                `json:"allowTestBeta"`
	Current                      pairPackageEvidence `json:"current"`
	Older                        pairPackageEvidence `json:"older"`
	InitialOlderPin              bool                `json:"initialOlderPin"`
	SwitchedCurrentPin           bool                `json:"switchedCurrentPin"`
	SwitchReopened               bool                `json:"switchReopened"`
	RolledBackOlderPin           bool                `json:"rolledBackOlderPin"`
	RollbackReopened             bool                `json:"rollbackReopened"`
	IndependentPeerUnchanged     bool                `json:"independentPeerUnchanged"`
	ExactTwoGenerationInventory  bool                `json:"exactTwoGenerationInventory"`
	NoAdditionalHTTPAfterInstall bool                `json:"noAdditionalHTTPAfterInstall"`
	BrowserExecuted              bool                `json:"browserExecuted"`
	UserDataOpened               bool                `json:"userDataOpened"`
}

func pairEvidence(v Version, index int) pairPackageEvidence {
	return pairPackageEvidence{Tag: v.Tag, Prerelease: v.Prerelease, CatalogIndex: index, PublishedAt: v.PublishedAt, ArchiveBytes: v.Asset.Size, ArchiveSHA256: v.Asset.SHA256}
}

// Each install reserves the production maximum expanded payload, both the
// compressed cache and its independent parser snapshot, plus two GiB spare.
// Reobserve the actual target filesystem after the older install: its retained
// bytes are already reflected in the newer-stage available-space reading.
func requiredPairSpace(v Version) uint64 { return uint64(maxExpanded + 2*v.Asset.Size + (2 << 30)) }

type pairSpaceCheck func(string) (uint64, error)

func verifyPairArchive(ctx context.Context, cacheDir string, a Asset) (string, error) {
	root, err := os.OpenRoot(cacheDir)
	if err != nil {
		return "", err
	}
	defer root.Close()
	name := a.SHA256 + ".archive"
	before, err := root.Lstat(name)
	if err != nil {
		return "", err
	}
	f, err := root.Open(name)
	if err != nil {
		return "", err
	}
	defer f.Close()
	held, err := f.Stat()
	if err != nil || !archiveInfoMatches(before, held, a.Size) || !held.Mode().IsRegular() {
		return "", ErrIntegrity
	}
	h := sha256.New()
	n, err := io.Copy(h, contextReader{ctx, io.LimitReader(f, a.Size+1)})
	if err != nil {
		return "", err
	}
	digest := hex.EncodeToString(h.Sum(nil))
	after, err := f.Stat()
	if err != nil || !archiveInfoMatches(held, after, a.Size) || n != a.Size || digest != a.SHA256 {
		return "", ErrIntegrity
	}
	if err = archiveNamedAs(root, name, f, a.Size); err != nil {
		return "", err
	}
	return digest, ctx.Err()
}
func verifyPairInventory(ctx context.Context, s *Store, versions [2]Version, receipts [2]Installed) error {
	rows, err := s.InstalledVersionsContext(ctx)
	if err != nil {
		return err
	}
	if len(rows) != 2 {
		return errAcceptanceReceipt
	}
	found := map[InstallRef]bool{}
	for _, row := range rows {
		seen := false
		for i, m := range receipts {
			if row.Ref == m.Ref && !found[m.Ref] && packageReceiptMatches(versions[i], row) && samePackageReceipt(m, row) {
				found[m.Ref] = true
				seen = true
				break
			}
		}
		if !seen {
			return errAcceptanceReceipt
		}
	}
	for i, m := range receipts {
		if err = verifyAcceptanceReceipt(ctx, s, versions[i], m); err != nil {
			return err
		}
	}
	return nil
}
func exactPairPin(s *Store, id string, wanted InstallRef, previous *InstallRef) error {
	p, err := s.ReadPin(id)
	if err != nil {
		return err
	}
	if p.Current != wanted || (p.Previous == nil) != (previous == nil) || (previous != nil && *previous != *p.Previous) {
		return errAcceptanceReceipt
	}
	return nil
}
func runVersionPair(ctx context.Context, work string, versions [2]Version, space pairSpaceCheck, transport http.RoundTripper, r *versionPairReport) error {
	if entries, err := os.ReadDir(work); err != nil || len(entries) != 0 {
		return errAcceptanceFreshRoot
	}
	cacheDir, storeDir := filepath.Join(work, "cache"), filepath.Join(work, "store")
	cache, err := NewCache(cacheDir)
	if err != nil {
		return err
	}
	probe := attachAcceptanceTransport(cache, transport, false)
	defer probe.CloseIdleConnections()
	store, err := NewStore(storeDir, cache)
	if err != nil {
		return err
	}
	const primary = "synthetic-version-pair-primary"
	const peer = "synthetic-version-pair-peer"
	evidence := []*pairPackageEvidence{&r.Current, &r.Older}
	var receipts [2]Installed
	for _, i := range []int{1, 0} {
		r.Phase = []string{"current_space", "older_space"}[i]
		ev, v := evidence[i], versions[i]
		ev.RequiredBeforeInstall = requiredPairSpace(v)
		ev.AvailableBeforeInstall, err = space(work)
		if err != nil {
			return errors.Join(errVersionPairSpace, err)
		}
		if ev.AvailableBeforeInstall < ev.RequiredBeforeInstall {
			return errVersionPairSpace
		}
		r.Phase = []string{"current_install", "older_install"}[i]
		before := probe.attempts.Load()
		m, e := store.Install(ctx, v, nil)
		if e != nil {
			return e
		}
		if probe.attempts.Load() <= before {
			return errAcceptanceProgress
		}
		r.Phase = []string{"current_verify", "older_verify"}[i]
		ev.ObservedArchiveSHA256, e = verifyPairArchive(ctx, cacheDir, v.Asset)
		if e != nil {
			return e
		}
		if !packageReceiptMatches(v, m) {
			return errAcceptanceReceipt
		}
		if e = verifyAcceptanceReceipt(ctx, store, v, m); e != nil {
			return e
		}
		ev.TreeSHA256 = m.TreeSHA256
		ev.VerifiedPayloadBytes = m.VerifiedPayloadBytes
		ev.Verified = true
		receipts[i] = m
		if i == 1 {
			r.Phase = "initial_older_pin"
			if _, e = store.SetPin(ctx, primary, m.Ref); e != nil {
				return e
			}
			if _, e = store.SetPin(ctx, peer, m.Ref); e != nil {
				return e
			}
			if e = errors.Join(exactPairPin(store, primary, m.Ref, nil), exactPairPin(store, peer, m.Ref, nil)); e != nil {
				return e
			}
			r.InitialOlderPin = true
		}
	}
	r.Phase = "inventory_two_versions"
	if err = verifyPairInventory(ctx, store, versions, receipts); err != nil {
		return err
	}
	older, current := receipts[1].Ref, receipts[0].Ref
	afterInstallHTTP := probe.attempts.Load()
	r.Phase = "switch_current"
	if _, err = store.SetPin(ctx, primary, current); err != nil {
		return err
	}
	if err = errors.Join(exactPairPin(store, primary, current, &older), exactPairPin(store, peer, older, nil)); err != nil {
		return err
	}
	r.SwitchedCurrentPin = true
	// No network or additional archive fetch is needed for either pin or
	// restart. Reopen both store and cache, refusing any cache HTTP attempt.
	cache2, err := NewCache(cacheDir)
	if err != nil {
		return err
	}
	deny := attachAcceptanceTransport(cache2, transport, true)
	defer deny.CloseIdleConnections()
	store2, err := NewStore(storeDir, cache2)
	if err != nil {
		return err
	}
	r.Phase = "switch_reopened"
	if err = errors.Join(exactPairPin(store2, primary, current, &older), exactPairPin(store2, peer, older, nil)); err != nil {
		return err
	}
	if err = verifyPairInventory(ctx, store2, versions, receipts); err != nil {
		return err
	}
	r.SwitchReopened = true
	r.Phase = "rollback_older"
	if _, err = store2.Rollback(ctx, primary); err != nil {
		return err
	}
	if err = errors.Join(exactPairPin(store2, primary, older, &current), exactPairPin(store2, peer, older, nil)); err != nil {
		return err
	}
	r.RolledBackOlderPin = true
	r.Phase = "rollback_reopened"
	store3, err := NewStore(storeDir, cache2)
	if err != nil {
		return err
	}
	if err = errors.Join(exactPairPin(store3, primary, older, &current), exactPairPin(store3, peer, older, nil)); err != nil {
		return err
	}
	r.RollbackReopened = true
	r.IndependentPeerUnchanged = true
	if err = verifyPairInventory(ctx, store3, versions, receipts); err != nil {
		return err
	}
	for i, v := range versions {
		digest, e := verifyPairArchive(ctx, cacheDir, v.Asset)
		if e != nil || digest != evidence[i].ObservedArchiveSHA256 {
			return errors.Join(errAcceptanceReceipt, e)
		}
	}
	r.ExactTwoGenerationInventory = true
	r.NoAdditionalHTTPAfterInstall = probe.attempts.Load() == afterInstallHTTP && deny.attempts.Load() == 0
	if !r.NoAdditionalHTTPAfterInstall {
		return errAcceptanceRepeatHTTP
	}
	if err = ctx.Err(); err != nil {
		return err
	}
	r.Phase = "complete"
	return nil
}

func TestNativeOfficialVersionPair(t *testing.T) {
	if os.Getenv("OPENBROWSER_NATIVE_VERSION_PAIR") != "1" {
		t.Skip("opt-in native official two-version install/pin integrity test")
	}
	p := HostPlatform()
	r := versionPairReport{Schema: "ob-native-version-pair-v1", Status: "failed", Phase: "configuration", Platform: p}
	t.Cleanup(func() {
		if !t.Failed() && r.Phase == "complete" {
			r.Status = "passed"
		} else if r.FailureCode == "" {
			r.FailureCode = "test_or_cleanup_failed"
			if r.Phase == "complete" {
				r.Phase = "cleanup"
			}
		}
		raw, _ := json.Marshal(r)
		t.Logf("native-version-pair-report %s", raw)
	})
	fail := func(e error) {
		r.FailureCode = nativePackageFailureCode(e)
		if errors.Is(e, errVersionPair) {
			r.FailureCode = "two_distinct_eligible_versions_unavailable"
		}
		if errors.Is(e, errVersionPairSpace) {
			r.FailureCode = "insufficient_measured_disposable_space"
		}
		t.Fatalf("version pair failed: %s: %s", r.Phase, r.FailureCode)
	}
	id := KernelID(os.Getenv("OPENBROWSER_NATIVE_VERSION_PAIR_CHANNEL"))
	r.Kernel = id
	if id != Camoucat && id != FingerprintChromium || p.Arch != "amd64" || (p.OS != "linux" && p.OS != "windows") ||
		p.OS != os.Getenv("OPENBROWSER_NATIVE_VERSION_PAIR_OS") {
		t.Fatal("expected isolated native Linux/Windows amd64 channel")
	}
	allow := os.Getenv("OPENBROWSER_NATIVE_VERSION_PAIR_ALLOW_BETA")
	if allow != "0" && allow != "1" {
		t.Fatal("explicit beta policy required")
	}
	r.AllowTestBeta = allow == "1"
	ctx, cancel := context.WithTimeout(context.Background(), 70*time.Minute)
	defer cancel()
	c := NewCatalog()
	defer c.client.CloseIdleConnections()
	r.Phase = "official_catalog"
	rows, err := c.List(ctx, id, p)
	if err != nil {
		fail(err)
	}
	r.CatalogEligible = len(rows)
	pair, indices, stable, err := selectVersionPair(rows, id, r.AllowTestBeta)
	r.CatalogStable = stable
	if err != nil {
		fail(err)
	}
	r.Current = pairEvidence(pair[0], indices[0])
	r.Older = pairEvidence(pair[1], indices[1])
	r.Phase = "fresh_work_root"
	if err = runVersionPair(ctx, t.TempDir(), pair, versionPairFreeBytes, nil, &r); err != nil {
		fail(err)
	}
}

func TestVersionPairStablePreferenceAndDistinct(t *testing.T) {
	mk := func(tag string, beta bool, digest byte, age int) Version {
		return Version{Kernel: Camoucat, Tag: tag, Prerelease: beta, PublishedAt: time.Unix(int64(100-age), 0), Asset: Asset{SHA256: hex.EncodeToString(makeRepeatedByte(digest, 32)), Size: 1}}
	}
	beta := mk("v159.0-beta.54", true, 1, 1)
	current := mk("v158.0", false, 2, 2)
	older := mk("v157.0", false, 3, 3)
	p, idx, n, e := selectVersionPair([]Version{beta, current, older}, Camoucat, true)
	if e != nil || n != 2 || p[0].Tag != current.Tag || p[1].Tag != older.Tag || idx != [2]int{1, 2} {
		t.Fatal(p, idx, n, e)
	}
	duplicate := mk("v156.0", false, 2, 3)
	if _, _, _, e = selectVersionPair([]Version{beta, current, duplicate}, Camoucat, false); !errors.Is(e, errVersionPair) {
		t.Fatal(e)
	}
	p, idx, _, e = selectVersionPair([]Version{beta, current, duplicate}, Camoucat, true)
	if e != nil || p[0].Tag != beta.Tag || p[1].Tag != current.Tag || idx != [2]int{0, 1} {
		t.Fatal(p, idx, e)
	}
	rc := mk("v159.0-rc.1", true, 4, 1)
	if _, _, _, e = selectVersionPair([]Version{rc, current}, Camoucat, true); !errors.Is(e, errVersionPair) {
		t.Fatal(e)
	}
	if _, _, _, e = selectVersionPair([]Version{older, current}, Camoucat, true); !errors.Is(e, errVersionPair) {
		t.Fatal(e)
	}
}
func makeRepeatedByte(b byte, n int) []byte {
	out := make([]byte, n)
	for i := range out {
		out[i] = b
	}
	return out
}

func TestVersionPairSyntheticSwitchRollbackAndSpace(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	blob, err := os.ReadFile(exe)
	if err != nil {
		t.Fatal(err)
	}
	entry := "bin/camoucat-bin"
	if runtime.GOOS == "windows" {
		entry += ".exe"
	} else if runtime.GOOS == "darwin" {
		entry = "Camoucat.app/Contents/MacOS/camoucat-bin"
	}
	bodies := map[string][]byte{}
	makeVersion := func(tag, note string) Version {
		body := zipBytes(t, zipEntry{entry, blob, 0755}, zipEntry{"release-info", []byte(note), 0644})
		v, url := nativePackage(t, tag, body)
		bodies[url] = body
		return v
	}
	pair := [2]Version{makeVersion("v159.0", "current"), makeVersion("v158.0", "older")}
	r := versionPairReport{Current: pairEvidence(pair[0], 0), Older: pairEvidence(pair[1], 1)}
	calls := 0
	transport := roundTripFunc(func(q *http.Request) (*http.Response, error) {
		calls++
		body, ok := bodies[q.URL.String()]
		if !ok {
			return nil, errAcceptanceReceipt
		}
		return resp(200, body), nil
	})
	if err = runVersionPair(context.Background(), t.TempDir(), pair, func(string) (uint64, error) { return 0, nil }, transport, &r); !errors.Is(err, errVersionPairSpace) || calls != 0 || r.Older.Verified {
		t.Fatal(r, err, calls)
	}
	r = versionPairReport{Current: pairEvidence(pair[0], 0), Older: pairEvidence(pair[1], 1)}
	if err = runVersionPair(context.Background(), t.TempDir(), pair, func(string) (uint64, error) { return 64 << 30, nil }, transport, &r); err != nil {
		t.Fatal(r.Phase, err)
	}
	if r.Phase != "complete" || calls != 2 || !r.Older.Verified || !r.Current.Verified || !r.InitialOlderPin || !r.SwitchedCurrentPin ||
		!r.SwitchReopened || !r.RolledBackOlderPin || !r.RollbackReopened || !r.IndependentPeerUnchanged ||
		!r.ExactTwoGenerationInventory || !r.NoAdditionalHTTPAfterInstall || r.BrowserExecuted || r.UserDataOpened {
		t.Fatal(r, calls)
	}
}
