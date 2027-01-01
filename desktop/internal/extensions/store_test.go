package extensions

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
)

const fixtureManifest = `{"manifest_version":3,"name":"Fixture extension","version":"1.2.3","description":"Disposable inventory fixture","permissions":["storage","tabs"],"optional_permissions":["cookies"],"host_permissions":["https://example.invalid/*"],"optional_host_permissions":["https://optional.invalid/*"],"content_scripts":[{"matches":["https://example.invalid/*"],"js":["script.js"]}]}`
const inertScript = "// Synthetic inert bytes. Never executed.\n"

type zipItem struct {
	name    string
	content []byte
	mode    os.FileMode
}

func setup(t *testing.T) (*Store, string, string) {
	t.Helper()
	root := t.TempDir()
	inventory := filepath.Join(root, "inventory")
	s, err := New(inventory)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := s.Close(); err != nil {
			t.Errorf("close inventory: %v", err)
		}
	})
	src := filepath.Join(root, "selected")
	if err := os.Mkdir(src, 0700); err != nil {
		t.Fatal(err)
	}
	return s, inventory, src
}
func put(t *testing.T, root, name string, b []byte) {
	t.Helper()
	p := filepath.Join(root, filepath.FromSlash(name))
	if err := os.MkdirAll(filepath.Dir(p), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, b, 0600); err != nil {
		t.Fatal(err)
	}
}
func fixtureDir(t *testing.T, root string) {
	t.Helper()
	put(t, root, "manifest.json", []byte(fixtureManifest))
	put(t, root, "script.js", []byte(inertScript))
	put(t, root, "assets/data.txt", []byte("asset"))
	if err := os.Mkdir(filepath.Join(root, "empty"), 0700); err != nil {
		t.Fatal(err)
	}
}
func fixtureZIP(t *testing.T, file string, items []zipItem) {
	t.Helper()
	f, err := os.Create(file)
	if err != nil {
		t.Fatal(err)
	}
	z := zip.NewWriter(f)
	for _, item := range items {
		header := zip.FileHeader{Name: item.name, Method: zip.Deflate}
		if item.mode != 0 {
			header.SetMode(item.mode)
		}
		w, err := z.CreateHeader(&header)
		if err != nil {
			t.Fatal(err)
		}
		if len(item.content) > 0 {
			if _, err := w.Write(item.content); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := errors.Join(z.Close(), f.Close()); err != nil {
		t.Fatal(err)
	}
}
func cleanInventory(t *testing.T, s *Store, path string) {
	t.Helper()
	rows, err := s.List(t.Context())
	if err != nil || len(rows) != 0 {
		t.Fatalf("unexpected inventory change: %+v, %v", rows, err)
	}
	staging, err := os.ReadDir(filepath.Join(path, "staging"))
	if err != nil || len(staging) != 0 {
		t.Fatalf("staging leaked: %v %v", staging, err)
	}
}
func TestDirectoryImportExplicitAndContentDeduplicatedAgainstArchive(t *testing.T) {
	s, inventory, src := setup(t)
	fixtureDir(t, src)
	before, err := os.ReadFile(filepath.Join(src, "manifest.json"))
	if err != nil {
		t.Fatal(err)
	}
	c, err := s.PrepareImport(t.Context(), src)
	if err != nil {
		t.Fatal(err)
	}
	if rows, err := s.List(t.Context()); err != nil || len(rows) != 0 {
		t.Fatalf("candidate published without confirmation: %+v %v", rows, err)
	}
	record := c.Record()
	if record.Name != "Fixture extension" || record.Version != "1.2.3" || record.ManifestVersion != 3 || record.Source != Directory || record.FileCount != 3 || !record.ImportedAt.IsZero() || !validDigest(record.ID) {
		t.Fatalf("candidate: %+v", record)
	}
	if !reflect.DeepEqual(record.DeclaredPermissions.Permissions, []string{"storage", "tabs"}) || !reflect.DeepEqual(record.DeclaredPermissions.ContentScriptMatches, []string{"https://example.invalid/*"}) {
		t.Fatalf("missing declaration metadata: %+v", record.DeclaredPermissions)
	}
	// Metadata values are independent copies, not renderer-editable inputs.
	record.DeclaredPermissions.Permissions[0] = "modified"
	committed, err := s.CommitImport(t.Context(), c)
	if err != nil {
		t.Fatal(err)
	}
	if committed.Duplicate || committed.Record.ImportedAt.IsZero() || committed.Record.DeclaredPermissions.Permissions[0] != "storage" {
		t.Fatalf("commit: %+v", committed)
	}
	if _, err := s.CommitImport(t.Context(), c); !errors.Is(err, ErrInvalidCandidate) {
		t.Fatalf("candidate reused: %v", err)
	}
	if got, err := os.ReadFile(filepath.Join(src, "manifest.json")); err != nil || !bytes.Equal(got, before) {
		t.Fatal("source changed")
	}
	dataPath := filepath.Join(inventory, "packages", committed.Record.ID, "content", "script.js")
	if got, err := os.ReadFile(dataPath); err != nil || string(got) != inertScript {
		t.Fatalf("inert copy: %q %v", got, err)
	}
	if runtime.GOOS != "windows" {
		info, err := os.Stat(dataPath)
		if err != nil || info.Mode().Perm() != 0600 {
			t.Fatalf("staged script not private inert data: %v %v", info, err)
		}
	}
	encoded, err := json.Marshal(committed.Record)
	if err != nil || strings.Contains(string(encoded), src) || strings.Contains(string(encoded), inventory) {
		t.Fatalf("inventory exposes source path: %v", err)
	}
	archive := filepath.Join(filepath.Dir(src), "same.xpi")
	fixtureZIP(t, archive, []zipItem{
		{"script.js", []byte(inertScript), 0},
		{"assets/data.txt", []byte("asset"), 0},
		{"empty/", nil, os.ModeDir | 0700},
		{"manifest.json", []byte(fixtureManifest), 0},
	})
	original, err := os.ReadFile(archive)
	if err != nil {
		t.Fatal(err)
	}
	dup, err := s.PrepareImport(t.Context(), archive)
	if err != nil {
		t.Fatal(err)
	}
	if dup.Record().ID != committed.Record.ID || dup.Record().Source != XPI {
		t.Fatalf("content hash differs for archive: %+v", dup.Record())
	}
	res, err := s.CommitImport(t.Context(), dup)
	if err != nil || !res.Duplicate || res.Record.ID != committed.Record.ID {
		t.Fatalf("dedupe: %+v %v", res, err)
	}
	if after, err := os.ReadFile(archive); err != nil || !bytes.Equal(original, after) {
		t.Fatal("archive changed")
	}
	// Readability after reopening; list does not grant or install.
	reopened, err := New(inventory)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	rows, err := reopened.List(t.Context())
	if err != nil || len(rows) != 1 || rows[0].ID != committed.Record.ID {
		t.Fatalf("persisted inventory: %+v %v", rows, err)
	}
}

func TestSingleUseCandidateCrossStoreCancelAndClose(t *testing.T) {
	s, inventory, src := setup(t)
	fixtureDir(t, src)
	c, err := s.PrepareImport(t.Context(), src)
	if err != nil {
		t.Fatal(err)
	}
	other, err := New(inventory)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	if _, err := other.CommitImport(t.Context(), c); !errors.Is(err, ErrInvalidCandidate) {
		t.Fatalf("cross-store grant accepted: %v", err)
	}
	if err := s.CancelImport(c); err != nil {
		t.Fatal(err)
	}
	if err := s.CancelImport(c); !errors.Is(err, ErrInvalidCandidate) {
		t.Fatalf("candidate canceled twice: %v", err)
	}
	cleanInventory(t, s, inventory)
	c, err = s.PrepareImport(t.Context(), src)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := s.CommitImport(t.Context(), c); !errors.Is(err, ErrClosed) {
		t.Fatalf("closed store accepted commit: %v", err)
	}
	cleanInventory(t, other, inventory)
}

func TestUnsupportedAndInvalidManifestAreNotImported(t *testing.T) {
	s, inventory, src := setup(t)
	cases := []string{
		`{"manifest_version":1,"name":"x","version":"1"}`,
		`{"manifest_version":3,"name":[],"version":"1"}`,
		`{"manifest_version":3,"name":"x","version":"01"}`,
		`{"manifest_version":3,"name":"x","version":"65536"}`,
		`{"manifest_version":3,"name":"x","version":"0.0"}`,
		`{"manifest_version":3,"name":"x","version":"1","permissions":"tabs"}`,
		`{"manifest_version":3,"name":"x","name":"hidden","version":"1"}`,
		`{"manifest_version":3,"name":"x","version":"1"} {"second":true}`,
		`{"manifest_version":3,"name":"x\u0000","version":"1"}`,
		`{"manifest_version":3,"name":"x","version":"1","content_scripts":[{}]}`,
		`{"manifest_version":3,"name":"x","version":"1","host_permissions":[null]}`,
	}
	for i, manifest := range cases {
		t.Run(fmt.Sprint(i), func(t *testing.T) {
			put(t, src, "manifest.json", []byte(manifest))
			if c, err := s.PrepareImport(t.Context(), src); c != nil || !errors.Is(err, ErrInvalidManifest) {
				t.Fatalf("bad manifest accepted: %v %v", c, err)
			}
			cleanInventory(t, s, inventory)
		})
	}
	crx := filepath.Join(filepath.Dir(src), "not-supported.crx")
	fixtureZIP(t, crx, []zipItem{{"manifest.json", []byte(fixtureManifest), 0}})
	if c, err := s.PrepareImport(t.Context(), crx); c != nil || !errors.Is(err, ErrUnsupportedFormat) {
		t.Fatalf("CRX accepted: %v %v", c, err)
	}
	pkg := filepath.Join(filepath.Dir(src), "prefixed.zip")
	original, err := os.ReadFile(crx)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(pkg, append([]byte("Cr24"), original...), 0600); err != nil {
		t.Fatal(err)
	}
	if c, err := s.PrepareImport(t.Context(), pkg); c != nil || !errors.Is(err, ErrUnsupportedFormat) {
		t.Fatalf("CRX/SFX-prefixed ZIP accepted: %v %v", c, err)
	}
	cleanInventory(t, s, inventory)
}

func TestHostileZipPathsCollisionsAndCentralDirectory(t *testing.T) {
	s, inventory, src := setup(t)
	cases := [][]zipItem{
		{{"../outside", []byte("bad"), 0}},
		{{"/absolute", []byte("bad"), 0}},
		{{"dir\\evil", []byte("bad"), 0}},
		{{"C:/drive", []byte("bad"), 0}},
		{{"asset:ads", []byte("bad"), 0}},
		{{"dir/../escape", []byte("bad"), 0}},
		{{"NUL.txt", []byte("bad"), 0}},
		{{"dir/file.", []byte("bad"), 0}},
		{{"A/file", []byte("bad"), 0}, {"a/other", []byte("bad"), 0}},
		{{"café/file", []byte("bad"), 0}, {"cafe\u0301/other", []byte("bad"), 0}},
		{{"dir/child", []byte("bad"), 0}, {"dir", []byte("bad"), 0}},
		{{"dup", []byte("a"), 0}, {"dup", []byte("b"), 0}},
		{{"symlink", []byte("../outside"), os.ModeSymlink | 0777}},
		{{"folder", nil, os.ModeDir | 0700}},
	}
	for i, entries := range cases {
		t.Run(fmt.Sprint(i), func(t *testing.T) {
			p := filepath.Join(filepath.Dir(src), fmt.Sprintf("bad-%d.zip", i))
			fixtureZIP(t, p, append([]zipItem{{"manifest.json", []byte(fixtureManifest), 0}}, entries...))
			if c, err := s.PrepareImport(t.Context(), p); c != nil || err == nil {
				t.Fatalf("unsafe archive accepted: %v %v", c, err)
			}
			cleanInventory(t, s, inventory)
		})
	}
	p := filepath.Join(filepath.Dir(src), "bad-count.zip")
	fixtureZIP(t, p, []zipItem{{"manifest.json", []byte(fixtureManifest), 0}, {"file", []byte("data"), 0}})
	raw, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	// Lie about number of central directory entries.
	binary.LittleEndian.PutUint16(raw[len(raw)-14:len(raw)-12], 1)
	binary.LittleEndian.PutUint16(raw[len(raw)-12:len(raw)-10], 1)
	if err := os.WriteFile(p, raw, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := s.PrepareImport(t.Context(), p); err == nil {
		t.Fatal("central directory count lie accepted")
	}
	cleanInventory(t, s, inventory)
	if _, err := os.Stat(filepath.Join(filepath.Dir(src), "outside")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("archive escaped staging root: %v", err)
	}
}

func TestDirectoryLinksLimitsCancellationAndOverlap(t *testing.T) {
	s, inventory, src := setup(t)
	fixtureDir(t, src)
	outside := filepath.Join(filepath.Dir(src), "outside")
	put(t, filepath.Dir(src), "outside", []byte("untouched"))
	link := filepath.Join(src, "link")
	if err := os.Symlink(outside, link); err == nil {
		if c, err := s.PrepareImport(t.Context(), src); c != nil || err == nil {
			t.Fatalf("symlink accepted: %v %v", c, err)
		}
		if err := os.Remove(link); err != nil {
			t.Fatal(err)
		}
		cleanInventory(t, s, inventory)
	}
	if err := os.Link(outside, link); err == nil {
		if c, err := s.PrepareImport(t.Context(), src); c != nil || err == nil {
			t.Fatalf("hardlink accepted: %v %v", c, err)
		}
		if err := os.Remove(link); err != nil {
			t.Fatal(err)
		}
		cleanInventory(t, s, inventory)
	}
	big := filepath.Join(src, "oversize")
	f, err := os.Create(big)
	if err != nil {
		t.Fatal(err)
	}
	if err := errors.Join(f.Truncate(maxFileBytes+1), f.Close()); err != nil {
		t.Fatal(err)
	}
	if c, err := s.PrepareImport(t.Context(), src); c != nil || !errors.Is(err, ErrPackageLimit) {
		t.Fatalf("oversize accepted: %v %v", c, err)
	}
	if err := os.Remove(big); err != nil {
		t.Fatal(err)
	}
	cleanInventory(t, s, inventory)
	if c, err := s.PrepareImport(t.Context(), filepath.Dir(inventory)); c != nil || !errors.Is(err, ErrUnsafePackage) {
		t.Fatalf("recursive inventory import accepted: %v %v", c, err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if c, err := s.PrepareImport(ctx, src); c != nil || !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled import accepted: %v %v", c, err)
	}
	if got, err := os.ReadFile(outside); err != nil || string(got) != "untouched" {
		t.Fatal("original external file changed")
	}
	cleanInventory(t, s, inventory)
}
func TestTamperedStageAndDuplicatePayloadFailClosed(t *testing.T) {
	s, inventory, src := setup(t)
	fixtureDir(t, src)
	c, err := s.PrepareImport(t.Context(), src)
	if err != nil {
		t.Fatal(err)
	}
	put(t, filepath.Join(inventory, c.stage, "content"), "script.js", []byte("edited stage"))
	if _, err := s.CommitImport(t.Context(), c); !errors.Is(err, ErrInvalidCandidate) {
		t.Fatalf("changed stage committed: %v", err)
	}
	cleanInventory(t, s, inventory)
	c, err = s.PrepareImport(t.Context(), src)
	if err != nil {
		t.Fatal(err)
	}
	r, err := s.CommitImport(t.Context(), c)
	if err != nil {
		t.Fatal(err)
	}
	payload := filepath.Join(inventory, "packages", r.Record.ID, "content")
	put(t, payload, "script.js", []byte("tampered copy"))
	dup, err := s.PrepareImport(t.Context(), src)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.CommitImport(t.Context(), dup); !errors.Is(err, ErrStoreCorrupt) {
		t.Fatalf("corrupt existing digest accepted: %v", err)
	}
	if b, err := os.ReadFile(filepath.Join(payload, "script.js")); err != nil || string(b) != "tampered copy" {
		t.Fatal("overwrote existing inventory data")
	}
}
func TestDefaultLocaleSummaryAndUnresolvedLabel(t *testing.T) {
	s, _, src := setup(t)
	put(t, src, "manifest.json", []byte(`{"manifest_version":2,"name":"__MSG_title__","description":"__MSG_missing__","version":"2.3","default_locale":"zh_CN"}`))
	put(t, src, "_locales/zh_CN/messages.json", []byte(`{"title":{"message":"本地扩展"}}`))
	c, err := s.PrepareImport(t.Context(), src)
	if err != nil {
		t.Fatal(err)
	}
	r := c.Record()
	if r.Name != "本地扩展" || r.Description != "__MSG_missing__" || !r.LocalizationUnresolved {
		t.Fatalf("localization evidence: %+v", r)
	}
	if err := s.CancelImport(c); err != nil {
		t.Fatal(err)
	}
}

func TestConcurrentStoresCommitOneDigestWithoutOverwriting(t *testing.T) {
	s, inventory, src := setup(t)
	fixtureDir(t, src)
	other, err := New(inventory)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	if rows, err := other.List(t.Context()); err != nil || len(rows) != 0 {
		t.Fatal("empty list failed")
	}
	if _, err := os.Lstat(filepath.Join(inventory, ".inventory.lock")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("read-only list created a mutation lock")
	}
	a, err := s.PrepareImport(t.Context(), src)
	if err != nil {
		t.Fatal(err)
	}
	b, err := other.PrepareImport(t.Context(), src)
	if err != nil {
		t.Fatal(err)
	}
	type outcome struct {
		r   CommitResult
		err error
	}
	out := make(chan outcome, 2)
	go func() { r, err := s.CommitImport(t.Context(), a); out <- outcome{r, err} }()
	go func() { r, err := other.CommitImport(t.Context(), b); out <- outcome{r, err} }()
	x, y := <-out, <-out
	if x.err != nil || y.err != nil || x.r.Duplicate == y.r.Duplicate || x.r.Record.ID != y.r.Record.ID {
		t.Fatalf("cross-store commit: %+v %+v", x, y)
	}
	rows, err := s.List(t.Context())
	if err != nil || len(rows) != 1 {
		t.Fatalf("concurrent inventory: %+v %v", rows, err)
	}
}

func TestArchiveSizeAndChecksumNeverPublishPartialTree(t *testing.T) {
	s, inventory, src := setup(t)
	archive := filepath.Join(filepath.Dir(src), "broken.zip")
	fixtureZIP(t, archive, []zipItem{{"manifest.json", []byte(fixtureManifest), 0}, {"file", []byte("data"), 0}})
	raw, err := os.ReadFile(archive)
	if err != nil {
		t.Fatal(err)
	}
	eocd := raw[len(raw)-22:]
	off := int(binary.LittleEndian.Uint32(eocd[16:20]))
	// A deceptive advertised size is rejected before inflating the entry.
	large := append([]byte(nil), raw...)
	binary.LittleEndian.PutUint32(large[off+24:off+28], uint32(maxFileBytes+1))
	if err := os.WriteFile(archive, large, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := s.PrepareImport(t.Context(), archive); !errors.Is(err, ErrPackageLimit) {
		t.Fatalf("oversize advertised entry not refused: %v", err)
	}
	cleanInventory(t, s, inventory)
	badCRC := append([]byte(nil), raw...)
	binary.LittleEndian.PutUint32(badCRC[off+16:off+20], binary.LittleEndian.Uint32(badCRC[off+16:off+20])^1)
	if err := os.WriteFile(archive, badCRC, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := s.PrepareImport(t.Context(), archive); err == nil {
		t.Fatal("checksum-corrupt package accepted")
	}
	cleanInventory(t, s, inventory)
}

func TestPublishedCommitGuardClosePreservesReceipt(t *testing.T) {
	s, inventory, src := setup(t)
	fixtureDir(t, src)
	c, err := s.PrepareImport(t.Context(), src)
	if err != nil {
		t.Fatal(err)
	}
	s.closeCommitGuard = func(f *os.File) error { return errors.Join(f.Close(), errors.New("synthetic close uncertainty")) }
	result, err := s.CommitImport(t.Context(), c)
	if !errors.Is(err, ErrCommitDurability) || result.Duplicate || result.Record.ID != c.Record().ID || result.Record.ImportedAt.IsZero() {
		t.Fatal("published receipt lost after guard close", err)
	}
	rows, err := s.List(t.Context())
	if err != nil || len(rows) != 1 || rows[0].ID != result.Record.ID {
		t.Fatal("published record not visible", err)
	}
	if _, err = s.CommitImport(t.Context(), c); !errors.Is(err, ErrInvalidCandidate) {
		t.Fatal("candidate became reusable", err)
	}
	c, err = s.PrepareImport(t.Context(), src)
	if err != nil {
		t.Fatal(err)
	}
	// Tamper only with the synthetic staging fixture before publishing; a
	// subsequent guard close failure must not claim this attempt published.
	put(t, filepath.Join(inventory, c.stage, "content"), "script.js", []byte("changed synthetic inert bytes"))
	result, err = s.CommitImport(t.Context(), c)
	if err == nil || errors.Is(err, ErrCommitDurability) || result.Record.ID != "" {
		t.Fatal("unpublished attempt reported as published", err)
	}
	rows, err = s.List(t.Context())
	if err != nil || len(rows) != 1 {
		t.Fatal("unpublished attempt altered inventory", err)
	}
}
