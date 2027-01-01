//go:build linux && amd64

package integration_test

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

// This exact already-reviewed native Linux artifact is the sole test target.
// Do not select a replacement tag, family, architecture, or changed digest.
const (
	sharedTag           = "v159.0-beta.54"
	sharedAssetName     = "camoucat-159.0-beta.54-lin.x86_64.zip"
	sharedAssetURL      = "https://github.com/daijro/camoucat/releases/download/v159.0-beta.54/camoucat-159.0-beta.54-lin.x86_64.zip"
	sharedArchiveSHA    = "120c0be0073fb6918fd4af8b0c643cc43454146e39546c59b9b2ae41881e4336"
	sharedTreeSHA       = "714a52225b64f06c3728dca4e7ca0ce5fcfe737cb531b58f3f4852d1f2b2ef22"
	sharedAssetBytes    = int64(1736981392)
	sharedExecutable    = "camoucat-bin"
	sharedPrepSchema    = "ob-shared-generation-prep-v1"
	sharedReadySchema   = "ob-shared-generation-ready-v1"
	sharedRuntimeSchema = "ob-shared-generation-runtime-v1"
	sharedReadyFile     = "shared-prepared.json"
	sharedPrepFile      = "shared-prep.json"
	sharedRuntimeFile   = "shared-runtime.json"
)

var sharedRef = kernels.InstallRef{Kernel: kernels.Camoucat, SHA256: sharedArchiveSHA}
var sharedPlatform = kernels.Platform{OS: "linux", Arch: "amd64"}
var errSharedArtifact = errors.New("exact pinned Camoucat generation unconfirmed")
var errSharedWorkspace = errors.New("dedicated disposable shared-generation workspace unconfirmed")

type sharedTarget struct {
	Kernel             string `json:"kernel"`
	Tag                string `json:"tag"`
	OS                 string `json:"os"`
	Arch               string `json:"arch"`
	AssetName          string `json:"assetName"`
	AssetBytes         int64  `json:"assetBytes"`
	ArchiveSHA256      string `json:"archiveSha256"`
	TreeSHA256         string `json:"treeSha256"`
	TestOnlyPrerelease bool   `json:"testOnlyPrerelease"`
}

var exactSharedTarget = sharedTarget{string(kernels.Camoucat), sharedTag, "linux", "amd64", sharedAssetName, sharedAssetBytes, sharedArchiveSHA, sharedTreeSHA, true}

type sharedIdentity struct {
	Commit       string       `json:"commit"`
	BinarySHA256 string       `json:"testBinarySha256"`
	Target       sharedTarget `json:"target"`
}
type sharedDiagnostic struct {
	Label           string                     `json:"profile"`
	Codes           []processes.DiagnosticCode `json:"codes"`
	StderrBytes     uint64                     `json:"stderrBytes"`
	Signal          int                        `json:"signal"`
	Truncated       bool                       `json:"truncated"`
	DrainIncomplete bool                       `json:"drainIncomplete"`
}
type sharedReport struct {
	Schema                 string             `json:"schema"`
	Status                 string             `json:"status"`
	Identity               sharedIdentity     `json:"identity"`
	Phases                 []sharedPhase      `json:"phases"`
	ProfilesMaximum        int                `json:"profilesMaximum,omitempty"`
	RuntimeNetworkIsolated bool               `json:"runtimeNetworkIsolated,omitempty"`
	FailurePhase           string             `json:"failurePhase,omitempty"`
	FailureCode            string             `json:"failureCode,omitempty"`
	Diagnostics            []sharedDiagnostic `json:"diagnostics,omitempty"`
}
type sharedReadyReceipt struct {
	Schema   string         `json:"schema"`
	Status   string         `json:"status"`
	Identity sharedIdentity `json:"identity"`
}

func matchesSharedVersion(v kernels.Version) bool {
	return v.Kernel == kernels.Camoucat && v.Tag == sharedTag && v.Prerelease && v.Asset.Name == sharedAssetName &&
		v.Asset.URL == sharedAssetURL && v.Asset.Size == sharedAssetBytes && v.Asset.SHA256 == sharedArchiveSHA && v.Asset.Format == "zip"
}
func matchesSharedInstalled(m kernels.Installed) bool {
	return m.Ref == sharedRef && m.Tag == sharedTag && m.Platform == sharedPlatform && m.AssetName == sharedAssetName &&
		m.TreeSHA256 == sharedTreeSHA && m.Executable == sharedExecutable && m.Integrity == "verified" && m.PrereleaseKnown && m.Prerelease
}

// sharedReleaseSelectionError preserves fail-closed artifact semantics while
// separating a fixed reason from raw release metadata. Never emit a version row.
type sharedReleaseSelectionError struct{ code string }

func (e sharedReleaseSelectionError) Error() string { return errSharedArtifact.Error() }
func (e sharedReleaseSelectionError) Unwrap() error { return errSharedArtifact }

func selectSharedVersion(versions []kernels.Version) (kernels.Version, error) {
	// Count first: duplicate exact tag observations are ambiguous regardless of
	// which of their distinct attributes might mismatch. No fallback is valid.
	var selected kernels.Version
	count := 0
	for _, v := range versions {
		if v.Tag == sharedTag {
			count++
			selected = v
		}
	}
	reject := func(code string) (kernels.Version, error) {
		return kernels.Version{}, sharedReleaseSelectionError{code}
	}
	if count == 0 {
		return reject("exact_tag_not_in_selected_catalog")
	}
	if count != 1 {
		return reject("exact_tag_ambiguous")
	}
	switch {
	case selected.Kernel != kernels.Camoucat || !selected.Prerelease:
		return reject("exact_release_identity_mismatch")
	case selected.Asset.Name != sharedAssetName || selected.Asset.Format != "zip":
		return reject("exact_asset_name_or_format_mismatch")
	case selected.Asset.URL != sharedAssetURL:
		return reject("exact_asset_url_mismatch")
	case selected.Asset.Size != sharedAssetBytes:
		return reject("exact_asset_size_mismatch")
	case selected.Asset.SHA256 != sharedArchiveSHA:
		return reject("exact_asset_sha256_mismatch")
	}
	if !matchesSharedVersion(selected) {
		return reject("exact_asset_unclassified_mismatch")
	}
	return selected, nil
}

func observeSharedReleaseSelection(versions []kernels.Version, observation kernels.CatalogObservation, catalogErr error) (kernels.Version, string, error) {
	if catalogErr != nil {
		return kernels.Version{}, kernels.CatalogFailureCode(catalogErr), catalogErr
	}
	if observation.Pages < 1 || observation.Pages > 30 || observation.ReleaseRows < 0 || observation.ReleaseRows > observation.Pages*100 || observation.EligibleRows < 0 || observation.EligibleRows > observation.ReleaseRows || len(versions) > 10 || len(versions) > observation.EligibleRows || (len(versions) == 0 && observation.EligibleRows != 0) {
		return kernels.Version{}, "catalog_observation_unconfirmed", errSharedArtifact
	}
	if len(versions) == 0 {
		if observation.ReleaseRows == 0 {
			return kernels.Version{}, "catalog_empty_release_pages", errSharedArtifact
		}
		return kernels.Version{}, "catalog_no_eligible_versions", errSharedArtifact
	}
	selected, err := selectSharedVersion(versions)
	var selection sharedReleaseSelectionError
	if errors.As(err, &selection) {
		return kernels.Version{}, selection.code, err
	}
	if err != nil {
		return kernels.Version{}, "exact_asset_unclassified_mismatch", err
	}
	return selected, "", nil
}

func outsideSharedIPC(path string) bool {
	for _, base := range []string{"/tmp", "/run", "/var/run"} {
		if path == base || sharedPathWithin(base, path) {
			return false
		}
	}
	return true
}

func sharedWorkspace() (string, string, error) {
	root, report := os.Getenv("OPENBROWSER_SHARED_GEN_ROOT"), os.Getenv("OPENBROWSER_SHARED_GEN_REPORT")
	if !filepath.IsAbs(root) || !filepath.IsAbs(report) || filepath.Clean(root) != root || filepath.Clean(report) != report ||
		filepath.Base(root) != "prepared" || filepath.Base(report) != "reports" || filepath.Dir(root) != filepath.Dir(report) ||
		!strings.HasPrefix(filepath.Base(filepath.Dir(root)), "ob-shared-generation-") || !outsideSharedIPC(root) || !outsideSharedIPC(report) ||
		!privateSharedDir(filepath.Dir(root)) || !privateSharedDir(report) {
		return "", "", errSharedWorkspace
	}
	return root, report, nil
}

func sharedBinaryIdentity() (sharedIdentity, error) {
	commit := os.Getenv("OPENBROWSER_SHARED_GEN_COMMIT")
	if !sharedHex40.MatchString(commit) {
		return sharedIdentity{}, errSharedArtifact
	}
	exe, err := os.Executable()
	if err != nil {
		return sharedIdentity{}, errSharedArtifact
	}
	f, err := os.Open(exe)
	if err != nil {
		return sharedIdentity{}, errSharedArtifact
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil || !fi.Mode().IsRegular() || fi.Size() <= 0 || fi.Size() > 256<<20 {
		return sharedIdentity{}, errSharedArtifact
	}
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(f, fi.Size()+1))
	if err != nil || n != fi.Size() {
		return sharedIdentity{}, errSharedArtifact
	}
	sha := hex.EncodeToString(h.Sum(nil))
	return sharedIdentity{commit, sha, exactSharedTarget}, nil
}

// Only controlled metadata is written. No arbitrary error strings, paths,
// process IDs, stderr lines or browser-generated filenames are serialized.
func writeSharedJSON(path, name string, value any, initial bool) error {
	if !privateSharedDir(path) || filepath.Base(name) != name {
		return errSharedWorkspace
	}
	root, err := os.OpenRoot(path)
	if err != nil {
		return err
	}
	defer root.Close()
	if initial {
		if _, err := root.Lstat(name); !errors.Is(err, os.ErrNotExist) {
			return errSharedWorkspace
		}
	}
	tmp := "." + name + "-" + rand.Text()
	f, err := root.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer root.Remove(tmp)
	err = json.NewEncoder(f).Encode(value)
	if err == nil {
		err = f.Sync()
	}
	err = errors.Join(err, f.Close())
	if err != nil {
		return err
	}
	if err = root.Rename(tmp, name); err != nil {
		return err
	}
	dir, err := root.Open(".")
	if err != nil {
		return err
	}
	return errors.Join(dir.Sync(), dir.Close())
}

func readSharedReady(root string, want sharedIdentity) error {
	if !privateSharedDir(root) {
		return errSharedWorkspace
	}
	dir, err := os.OpenRoot(root)
	if err != nil {
		return errSharedArtifact
	}
	defer dir.Close()
	info, err := dir.Lstat(sharedReadyFile)
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > 8192 {
		return errSharedArtifact
	}
	f, err := dir.Open(sharedReadyFile)
	if err != nil {
		return errSharedArtifact
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil || !os.SameFile(info, opened) || opened.Size() != info.Size() {
		return errSharedArtifact
	}
	raw, err := io.ReadAll(io.LimitReader(f, 8193))
	if err != nil || int64(len(raw)) != info.Size() {
		return errSharedArtifact
	}
	var r sharedReadyReceipt
	decoder := json.NewDecoder(strings.NewReader(string(raw)))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&r); err != nil {
		return errSharedArtifact
	}
	var extra any
	if err := decoder.Decode(&extra); !errors.Is(err, io.EOF) || r.Schema != sharedReadySchema || r.Status != "verified" || r.Identity != want {
		return errSharedArtifact
	}
	visible, err := dir.Lstat(sharedReadyFile)
	if err != nil || !os.SameFile(visible, opened) || visible.Size() != opened.Size() {
		return errSharedArtifact
	}
	return nil
}

func sharedReportPhase(report *sharedReport, name string, action func() error) error {
	start := time.Now()
	err := action()
	report.Phases = append(report.Phases, sharedPhase{name, err == nil, time.Since(start).Milliseconds()})
	if err != nil && report.FailurePhase == "" {
		report.FailurePhase = name
	}
	return err
}

// TestPrepareSharedGeneration is connected preparation only. It never starts
// a browser. It is deliberately separate from the isolated runtime test.
func TestPrepareSharedGeneration(t *testing.T) {
	if os.Getenv("OPENBROWSER_SHARED_GEN_PREPARE") != "1" {
		t.Skip("opt-in exact shared-generation preparation")
	}
	if os.Getenv("OPENBROWSER_SHARED_GEN_RUNTIME") != "" || os.Getenv("OPENBROWSER_SHARED_GEN_ALLOW_PINNED_BETA") != "1" ||
		os.Getuid() == 0 || os.Getuid() != os.Geteuid() || kernels.HostPlatform() != sharedPlatform {
		t.Fatal("shared generation preparation prerequisites not satisfied")
	}
	root, reportDir, err := sharedWorkspace()
	if err != nil {
		t.Fatal("disposable preparation/report directory prerequisites not satisfied")
	}
	identity, err := sharedBinaryIdentity()
	if err != nil {
		t.Fatal("exact test binary identity could not be verified")
	}
	report := sharedReport{Schema: sharedPrepSchema, Status: "incomplete", Identity: identity, Phases: []sharedPhase{}}
	if err := writeSharedJSON(reportDir, sharedPrepFile, report, true); err != nil {
		t.Fatal("could not create sanitized preparation report")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Minute)
	defer cancel()
	defer func() {
		if err := writeSharedJSON(reportDir, sharedPrepFile, report, false); err != nil {
			t.Error("sanitized preparation report update failed")
		}
	}()
	run := func(name string, fn func() error) {
		if err := sharedReportPhase(&report, name, fn); err != nil {
			if report.FailureCode != "" {
				t.Fatalf("shared generation preparation incomplete: %s (%s)", name, report.FailureCode)
			}
			t.Fatalf("shared generation preparation incomplete: %s", name)
		}
		if err := writeSharedJSON(reportDir, sharedPrepFile, report, false); err != nil {
			t.Fatal("sanitized preparation report update failed")
		}
	}
	run("disposable_storage_and_capacity", func() error {
		if err := sharedDiskAtLeast(filepath.Dir(root), sharedPrepDiskMinimum); err != nil {
			return err
		}
		// Exclusively reserve a fresh directory. Never adopt/delete existing
		// user data or silently reuse another store.
		if err := os.Mkdir(root, 0700); err != nil {
			return err
		}
		if !privateSharedDir(root) {
			return errSharedWorkspace
		}
		return nil
	})
	var selected kernels.Version
	run("exact_official_release_selected", func() error {
		versions, observation, err := kernels.NewCatalog().ListWithObservation(ctx, kernels.Camoucat, sharedPlatform)
		selected, report.FailureCode, err = observeSharedReleaseSelection(versions, observation, err)
		return err
	})
	var store *kernels.Store
	run("verified_immutable_install", func() error {
		cache, err := kernels.NewCache(filepath.Join(root, "cache"))
		if err != nil {
			return err
		}
		store, err = kernels.NewStore(filepath.Join(root, "kernels"), cache)
		if err != nil {
			return err
		}
		m, err := store.Install(ctx, selected, nil)
		if err != nil || !matchesSharedInstalled(m) {
			return errSharedArtifact
		}
		return nil
	})
	run("exact_tree_reverified", func() error {
		m, err := store.Verify(ctx, sharedRef)
		if err != nil || !matchesSharedInstalled(m) {
			return errSharedArtifact
		}
		if _, err := store.CheckedExecutable(ctx, sharedRef); err != nil {
			return errSharedArtifact
		}
		return nil
	})
	run("prepared_receipt_written", func() error {
		ready := sharedReadyReceipt{sharedReadySchema, "verified", identity}
		return writeSharedJSON(root, sharedReadyFile, ready, true)
	})
	report.Status = "verified"
	t.Log("exact official Camoucat Linux amd64 archive and installed tree verified; no browser execution")
}

type sharedNativeSession struct {
	prepared        string
	identity        sharedIdentity
	kernels         *kernels.Store
	profiles        *profiledb.Store
	manager         *processes.Supervisor
	rows            [2]profiledb.Profile
	dirs            [2]string
	infos           [2]os.FileInfo
	exe             string
	profileDataRoot string
}

func (s *sharedNativeSession) Guard(ctx context.Context) error { return guardSharedIsolation(ctx) }

func (s *sharedNativeSession) Prepare(ctx context.Context) error { return s.prepareProfiles(ctx, 2) }

// Only fixed native abnormal-exit and tabs tests use the single-profile variant.
func (s *sharedNativeSession) prepareProfiles(ctx context.Context, count int) error {
	if count != 1 && count != 2 {
		return errSharedWorkspace
	}
	if err := s.Guard(ctx); err != nil {
		return err
	}
	if err := readSharedReady(s.prepared, s.identity); err != nil {
		return err
	}
	runtimeRoot := os.Getenv("OB_SHARED_PRIVATE_RUNTIME")
	if err := sharedDiskAtLeast(runtimeRoot, sharedRuntimeDiskMinimum); err != nil {
		return err
	}
	storeDir := filepath.Join(s.prepared, "kernels")
	for _, p := range []string{storeDir, filepath.Join(storeDir, "versions"), filepath.Join(storeDir, "pins"), filepath.Join(storeDir, "locks")} {
		if !privateSharedDir(p) {
			return errSharedWorkspace
		}
	}
	entries, err := os.ReadDir(filepath.Join(storeDir, "versions"))
	if err != nil || len(entries) != 1 || entries[0].Name() != string(kernels.Camoucat)+"-"+sharedArchiveSHA || !entries[0].IsDir() {
		return errSharedArtifact
	}
	// The isolated command never opens the connected catalog or fetches
	// an archive. A fresh unused cache exists solely for the Store API.
	cache, err := kernels.NewCache(filepath.Join(runtimeRoot, "unused-cache"))
	if err != nil {
		return err
	}
	s.kernels, err = kernels.NewStore(storeDir, cache)
	if err != nil {
		return err
	}
	m, err := s.kernels.Verify(ctx, sharedRef)
	if err != nil || !matchesSharedInstalled(m) {
		return errSharedArtifact
	}
	s.exe, err = s.kernels.CheckedExecutable(ctx, sharedRef)
	if err != nil {
		return errSharedArtifact
	}
	if err = s.Guard(ctx); err != nil {
		return err
	}
	s.profiles, err = profiledb.Open(filepath.Join(runtimeRoot, "profiles"))
	if err != nil {
		return err
	}
	s.profileDataRoot = s.profiles.DataRoot()
	if !privateSharedDir(s.profileDataRoot) || sharedPathWithin(storeDir, s.profileDataRoot) || sharedPathWithin(s.profileDataRoot, storeDir) || storeDir == s.profileDataRoot {
		return errSharedWorkspace
	}
	for i, label := range []string{"Synthetic profile A", "Synthetic profile B"}[:count] {
		row, err := s.profiles.CreateProfile(profiledb.ProfileDraft{Name: label, Family: profiledb.Firefox, Version: sharedTag, KernelDigest: sharedArchiveSHA})
		if err != nil {
			return err
		}
		s.rows[i] = row
		dir, err := s.profiles.PrepareDataDir(row.ID, row.Revision)
		if err != nil || filepath.Dir(dir) != s.profileDataRoot || filepath.Base(dir) != row.DataDirID || !privateSharedDir(dir) {
			return errSharedWorkspace
		}
		info, err := os.Lstat(dir)
		if err != nil {
			return err
		}
		empty, err := os.ReadDir(dir)
		if err != nil || len(empty) != 0 {
			return errSharedWorkspace
		}
		s.dirs[i], s.infos[i] = dir, info
	}
	if count == 2 && (s.rows[0].ID == s.rows[1].ID || s.rows[0].DataDirID == s.rows[1].DataDirID || s.dirs[0] == s.dirs[1] ||
		os.SameFile(s.infos[0], s.infos[1]) || s.rows[0].Pin() != s.rows[1].Pin()) {
		return errSharedWorkspace
	}
	if count == 1 {
		rows, e := s.profiles.ListProfiles()
		if e != nil || len(rows) != 1 || rows[0] != s.rows[0] || s.infos[1] != nil {
			return errSharedWorkspace
		}
	}
	s.manager, err = processes.NewWithStartupDiagnostics(filepath.Join(storeDir, "versions"), s.profileDataRoot)
	return err
}

func (s *sharedNativeSession) verifyProfile(label sharedLabel) error {
	if label != sharedA && label != sharedB || s.profiles == nil || s.infos[label] == nil {
		return errSharedWorkspace
	}
	expected := s.rows[label]
	actual, err := s.profiles.GetProfile(expected.ID)
	if err != nil || actual != expected || actual.Family != profiledb.Firefox || actual.Version != sharedTag || actual.KernelDigest != sharedArchiveSHA {
		return errSharedArtifact
	}
	dir, err := s.profiles.PrepareDataDir(actual.ID, actual.Revision)
	if err != nil || dir != s.dirs[label] || filepath.Dir(dir) != s.profileDataRoot || filepath.Base(dir) != actual.DataDirID || !privateSharedDir(dir) {
		return errSharedWorkspace
	}
	now, err := os.Lstat(dir)
	if err != nil || !os.SameFile(now, s.infos[label]) {
		return errSharedWorkspace
	}
	return nil
}

func (s *sharedNativeSession) Start(ctx context.Context, label sharedLabel) (processes.Status, error) {
	if err := s.Guard(ctx); err != nil {
		return processes.Status{}, err
	}
	if err := s.verifyProfile(label); err != nil {
		return processes.Status{}, err
	}
	exe, err := s.kernels.CheckedExecutable(ctx, sharedRef)
	if err != nil || exe != s.exe {
		return processes.Status{}, errSharedArtifact
	}
	if err := s.Guard(ctx); err != nil {
		return processes.Status{}, err
	}
	start, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	return s.manager.Start(start, processes.LaunchSpec{ProfileID: s.rows[label].ID, Family: processes.Firefox, Executable: exe, DataDir: s.dirs[label]})
}
func (s *sharedNativeSession) Status(label sharedLabel) (processes.Status, bool) {
	if s.manager == nil || label != sharedA && label != sharedB {
		return processes.Status{}, false
	}
	return s.manager.Status(s.rows[label].ID)
}
func (s *sharedNativeSession) Stop(ctx context.Context, label sharedLabel) error {
	if s.manager == nil || label != sharedA && label != sharedB {
		return errSharedLifecycle
	}
	return s.manager.Stop(ctx, s.rows[label].ID)
}
func (s *sharedNativeSession) ActiveLease(label sharedLabel) error {
	if err := s.verifyProfile(label); err != nil {
		return err
	}
	if !errors.Is(processes.CheckManagedProfileRecovery(s.profileDataRoot, s.dirs[label]), processes.ErrRecoveryRequired) {
		return errSharedLifecycle
	}
	l, err := processes.AcquireStoppedDataLease(s.profileDataRoot, s.dirs[label])
	if l != nil {
		_ = l.Close()
		return errSharedLifecycle
	}
	if !errors.Is(err, processes.ErrBusy) {
		return errSharedLifecycle
	}
	return nil
}
func (s *sharedNativeSession) stoppedLease(label sharedLabel) (*processes.StoppedDataLease, error) {
	if err := s.verifyProfile(label); err != nil {
		return nil, err
	}
	if err := processes.CheckManagedProfileRecovery(s.profileDataRoot, s.dirs[label]); err != nil {
		return nil, err
	}
	l, err := processes.AcquireStoppedDataLease(s.profileDataRoot, s.dirs[label])
	if err != nil {
		return nil, err
	}
	if err := l.Validate(); err != nil {
		return nil, errors.Join(err, l.Close())
	}
	info, err := l.Root().Stat(".")
	if err != nil || !os.SameFile(info, s.infos[label]) {
		return nil, errors.Join(errSharedWorkspace, l.Close())
	}
	return l, nil
}
func (s *sharedNativeSession) StoppedLease(label sharedLabel) error {
	l, err := s.stoppedLease(label)
	if err != nil {
		return err
	}
	return l.Close()
}
func (s *sharedNativeSession) HasBrowserEntries(label sharedLabel) error {
	if err := s.verifyProfile(label); err != nil {
		return err
	}
	root, err := os.OpenRoot(s.dirs[label])
	if err != nil {
		return err
	}
	defer root.Close()
	actual, err := root.Stat(".")
	if err != nil || !os.SameFile(actual, s.infos[label]) {
		return errSharedWorkspace
	}
	f, err := root.Open(".")
	if err != nil {
		return err
	}
	defer f.Close()
	// Only a bounded top-level existence observation, never read browser
	// file contents, individual filenames are not recorded or logged.
	names, err := f.Readdirnames(256)
	if err != nil && !errors.Is(err, io.EOF) {
		return err
	}
	for _, name := range names {
		if name != ".openbrowser-supervisor.lock" && name != ".openbrowser-supervisor.pending" {
			return nil
		}
	}
	return errSharedLifecycle
}
func (s *sharedNativeSession) VerifyFinal(ctx context.Context) error {
	a, err := s.stoppedLease(sharedA)
	if err != nil {
		return err
	}
	b, err := s.stoppedLease(sharedB)
	if err != nil {
		return errors.Join(err, a.Close())
	}
	fail := func(err error) error { return errors.Join(err, a.Close(), b.Close()) }
	// Both browser data directories remain locked while verifying the exact
	// persisted pins and the shared immutable installed generation.
	if err := s.verifyProfile(sharedA); err != nil {
		return fail(err)
	}
	if err := s.verifyProfile(sharedB); err != nil {
		return fail(err)
	}
	m, err := s.kernels.Verify(ctx, sharedRef)
	if err != nil || !matchesSharedInstalled(m) {
		return fail(errSharedArtifact)
	}
	if err := a.Validate(); err != nil {
		return fail(err)
	}
	if err := b.Validate(); err != nil {
		return fail(err)
	}
	rows, err := s.profiles.ListProfiles()
	if err != nil || len(rows) != 2 {
		return fail(errSharedWorkspace)
	}
	found := map[string]bool{}
	for _, row := range rows {
		if row == s.rows[0] || row == s.rows[1] {
			found[row.ID] = true
		} else {
			return fail(errSharedWorkspace)
		}
	}
	if len(found) != 2 {
		return fail(errSharedWorkspace)
	}
	return fail(nil)
}
func (s *sharedNativeSession) Shutdown(ctx context.Context) error {
	if s.manager == nil {
		return nil
	}
	if err := s.manager.Shutdown(ctx); err != nil {
		return err
	}
	for _, st := range s.manager.List() {
		if st.CleanupUnconfirmed || st.State == processes.Running || st.State == processes.Stopping {
			return errSharedLifecycle
		}
	}
	return nil
}
func (s *sharedNativeSession) Close() error {
	if s.profiles == nil {
		return nil
	}
	return s.profiles.Close()
}
func (s *sharedNativeSession) diagnostics() []sharedDiagnostic {
	var out []sharedDiagnostic
	for _, label := range []sharedLabel{sharedA, sharedB} {
		if st, ok := s.Status(label); ok {
			name := "A"
			if label == sharedB {
				name = "B"
			}
			d := st.StartupDiagnostics
			out = append(out, sharedDiagnostic{name, d.Codes(), d.StderrBytes, d.Signal, d.Truncated, d.DrainIncomplete})
		}
	}
	return out
}

// TestLiveSharedGeneration never fetches or resolves a release. It accepts
// only the exact previously prepared artifact inside a verified private
// Linux namespace; ordinary connected invocations refuse before Start.
func TestLiveSharedGeneration(t *testing.T) {
	if os.Getenv("OPENBROWSER_SHARED_GEN_RUNTIME") != "1" {
		t.Skip("opt-in isolated shared-generation lifecycle")
	}
	if os.Getenv("OPENBROWSER_SHARED_GEN_PREPARE") != "" || os.Getenv("OPENBROWSER_SHARED_GEN_ALLOW_PINNED_BETA") != "1" ||
		kernels.HostPlatform() != sharedPlatform {
		t.Fatal("shared generation runtime prerequisites not satisfied")
	}
	root, reportDir, err := sharedWorkspace()
	if err != nil {
		t.Fatal("disposable runtime/report directory prerequisites not satisfied")
	}
	identity, err := sharedBinaryIdentity()
	if err != nil {
		t.Fatal("exact runtime test binary identity could not be verified")
	}
	report := sharedReport{Schema: sharedRuntimeSchema, Status: "incomplete", Identity: identity, Phases: []sharedPhase{}, ProfilesMaximum: 2}
	if err := writeSharedJSON(reportDir, sharedRuntimeFile, report, true); err != nil {
		t.Fatal("could not create sanitized runtime report")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Minute)
	defer cancel()
	session := &sharedNativeSession{prepared: root, identity: identity}
	record := func(p sharedPhase) error {
		report.Phases = append(report.Phases, p)
		if !p.Passed && report.FailurePhase == "" {
			report.FailurePhase = p.Name
		}
		return writeSharedJSON(reportDir, sharedRuntimeFile, report, false)
	}
	err = runSharedLifecycle(ctx, session, sharedNativeTiming, record)
	report.Diagnostics = session.diagnostics()
	if err == nil && completeSharedPhases(report.Phases) {
		report.Status = "succeeded"
		report.RuntimeNetworkIsolated = true
	}
	if err := writeSharedJSON(reportDir, sharedRuntimeFile, report, false); err != nil {
		t.Fatal("sanitized runtime report update failed")
	}
	if report.Status != "succeeded" {
		t.Fatalf("isolated shared-generation lifecycle incomplete at %s; see sanitized report", report.FailurePhase)
	}
	t.Log("two synthetic managed processes shared the exact verified Camoucat generation, independent stop/restart/cleanup and unchanged tree/pins confirmed; no browser content assertions")
}
