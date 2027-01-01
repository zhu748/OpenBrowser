package kernels

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

type zipEntry struct {
	name    string
	content []byte
	mode    os.FileMode
}

func zipBytes(t *testing.T, entries ...zipEntry) []byte {
	t.Helper()
	var b bytes.Buffer
	w := zip.NewWriter(&b)
	for _, v := range entries {
		h := zip.FileHeader{Name: v.name, Method: zip.Store}
		h.SetMode(v.mode)
		f, e := w.CreateHeader(&h)
		if e != nil {
			t.Fatal(e)
		}
		if _, e = f.Write(v.content); e != nil {
			t.Fatal(e)
		}
	}
	if e := w.Close(); e != nil {
		t.Fatal(e)
	}
	return b.Bytes()
}
func testZipExtract(t *testing.T, b []byte) (string, error) {
	t.Helper()
	dir := t.TempDir()
	p := filepath.Join(dir, "a.zip")
	if e := os.WriteFile(p, b, 0600); e != nil {
		t.Fatal(e)
	}
	out := filepath.Join(dir, "payload")
	if e := os.Mkdir(out, 0700); e != nil {
		t.Fatal(e)
	}
	r, e := os.OpenRoot(out)
	if e != nil {
		t.Fatal(e)
	}
	defer r.Close()
	return out, extractZIP(context.Background(), p, r)
}
func TestExtractorRejectsInvalidArchive(t *testing.T) {
	for _, name := range []string{"../../x", "/root", "a/../../x", "C:test", "C:/abs", "UNC\\a", "NUL.txt", "g./x", "a/../b", "a\x00b", "a.", "a ", "foo\\..\\x"} {
		if _, e := testZipExtract(t, zipBytes(t, zipEntry{name, []byte("x"), 0644})); e == nil {
			t.Fatalf("unsafe entry %q accepted", name)
		}
	}
	for _, set := range [][]zipEntry{
		{{"browser", []byte("x"), 0644}, {"Browser", []byte("y"), 0644}},
		{{"folder/browser", nil, 0644}, {"Folder/test", nil, 0644}},
		{{"x", nil, 0644}, {"x", nil, 0644}},
		{{"link", []byte("/tmp/escaped"), os.ModeSymlink | 0777}},
		{{"a/link", []byte("../../escaped"), os.ModeSymlink | 0777}},
		{{"recursive", []byte("recursive"), os.ModeSymlink | 0777}},
	} {
		if _, e := testZipExtract(t, zipBytes(t, set...)); e == nil {
			t.Fatal("unsafe archive accepted", set)
		}
	}
}
func TestExtractorSafeInternalSymlink(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("creating symlinks requires Windows developer mode or privilege")
	}
	out, e := testZipExtract(t, zipBytes(t, zipEntry{"bin/link", []byte("../lib/target"), os.ModeSymlink | 0777}, zipEntry{"lib/target", []byte("valid"), 0644}))
	if e != nil {
		t.Fatal(e)
	}
	b, e := os.ReadFile(filepath.Join(out, "bin", "link"))
	if e != nil || string(b) != "valid" {
		t.Fatal(e)
	}
}
func TestTarHardlinksAndLimit(t *testing.T) {
	var b bytes.Buffer
	w := tar.NewWriter(&b)
	for _, h := range []*tar.Header{{Name: "folder/reg", Mode: 0644, Typeflag: tar.TypeReg, Size: 3}, {Name: "folder/copy", Mode: 0644, Typeflag: tar.TypeLink, Linkname: "folder/reg"}} {
		if e := w.WriteHeader(h); e != nil {
			t.Fatal(e)
		}
		if h.Size > 0 {
			_, _ = io.WriteString(w, "abc")
		}
	}
	if e := w.Close(); e != nil {
		t.Fatal(e)
	}
	r, e := os.OpenRoot(t.TempDir())
	if e != nil {
		t.Fatal(e)
	}
	defer r.Close()
	if e = extractTAR(context.Background(), &b, r); e != nil {
		t.Fatal(e)
	}
	raw, e := r.ReadFile("folder/copy")
	if e != nil || string(raw) != "abc" {
		t.Fatal(e)
	}
	tree := newTree(context.Background(), r)
	tree.total = maxExpanded - 1
	if e = tree.file("oversized", 2, 0644, strings.NewReader("12")); e == nil {
		t.Fatal("accepted oversized total")
	}
}
func nativePackage(t *testing.T, tag string, body []byte) (Version, string) {
	t.Helper()
	p := HostPlatform()
	platform := map[string]string{"windows": "win", "linux": "lin", "darwin": "mac"}[p.OS]
	arch := map[string]string{"arm64": "arm64", "amd64": "x86_64", "386": "i686"}[p.Arch]
	if platform == "" || arch == "" {
		t.Skip("unsupported published test platform")
	}
	name := "camoucat-" + tag[1:] + "-" + platform + "." + arch + ".zip"
	id := Camoucat
	repo, _ := repository(id)
	r := sample(id, tag, name, 12)
	r.Assets[0].Digest = fmt.Sprintf("sha256:%x", sha256.Sum256(body))
	r.Assets[0].Size = int64(len(body))
	v, ok := selectVersion(id, repo, p, r)
	if !ok {
		t.Fatal(name)
	}
	return v, r.Assets[0].URL
}
func TestStoreInstallPinRollbackIsolation(t *testing.T) {
	exe, e := os.Executable()
	if e != nil {
		t.Fatal(e)
	}
	binary, e := os.ReadFile(exe)
	if e != nil {
		t.Fatal(e)
	}
	entry := "bin/camoucat-bin"
	switch runtime.GOOS {
	case "darwin":
		entry = "Camoucat.app/Contents/MacOS/camoucat-bin"
	case "windows":
		entry += ".exe"
	}
	bodies := map[string][]byte{}
	mk := func(tag, note string) (Version, []byte) {
		body := zipBytes(t, zipEntry{entry, binary, 0755}, zipEntry{"release-info", []byte(note), 0644})
		v, u := nativePackage(t, tag, body)
		bodies[u] = body
		return v, body
	}
	a, aBody := mk("v159.0-beta.52", "a")
	b, _ := mk("v159.0-beta.54", "b")
	badBody := zipBytes(t, zipEntry{entry, []byte("not a native executable"), 0755})
	bad, u := nativePackage(t, "v159.0-beta.55", badBody)
	bodies[u] = badBody
	calls := 0
	cache := newTestCache(t, func(r *http.Request) (*http.Response, error) { calls++; return resp(200, bodies[r.URL.String()]), nil })
	s, e := NewStore(t.TempDir(), cache)
	if e != nil {
		t.Fatal(e)
	}
	ctx := context.Background()
	// Final directory-sync failure occurs AFTER publication, never return an empty receipt.
	s.commitSync = func(string) error { return errors.New("simulated directory sync failure") }
	published, publishErr := s.Install(ctx, a, nil)
	if !errors.Is(publishErr, ErrDurabilityUncertain) || published.Ref.SHA256 != a.Asset.SHA256 {
		t.Fatal(published, publishErr)
	}
	confirmed, publishErr := s.Verify(ctx, published.Ref)
	if publishErr != nil || confirmed.Ref != published.Ref {
		t.Fatal(confirmed, publishErr)
	}
	s.commitSync = syncDir
	a1, e := s.Install(ctx, a, nil)
	if e != nil {
		t.Fatal(e)
	}
	a2, e := s.Install(ctx, a, nil)
	if e != nil || a1 != a2 || calls != 1 {
		t.Fatal(e, a1, a2, calls)
	}
	sameBytes, _ := nativePackage(t, "v159.0-beta.53", aBody)
	if _, e = s.Install(ctx, sameBytes, nil); e == nil {
		t.Fatal("accepted different release identity for already installed identical bytes")
	}
	if _, e = s.SetPin(ctx, "isolated/first", a1.Ref); e != nil {
		t.Fatal(e)
	}
	if _, e = s.SetPin(ctx, "second", a1.Ref); e != nil {
		t.Fatal(e)
	}
	b1, e := s.Install(ctx, b, nil)
	if e != nil {
		t.Fatal(e)
	}
	s.commitSync = func(string) error { return errors.New("simulated pin parent sync failure") }
	moved, ambiguousErr := s.SetPin(ctx, "isolated/first", b1.Ref)
	if !errors.Is(ambiguousErr, ErrDurabilityUncertain) || moved.Current != b1.Ref {
		t.Fatal(moved, ambiguousErr)
	}
	s.commitSync = syncDir
	if _, e = s.Install(ctx, bad, nil); e == nil {
		t.Fatal("unexpected success with malformed executable")
	}
	if vs, e := s.InstalledVersions(); e != nil || len(vs) != 2 {
		t.Fatal(e, vs)
	}
	if p, e := s.ReadPin("second"); e != nil || p.Current != a1.Ref {
		t.Fatal(e, p)
	}
	if p, e := s.ReadPin("isolated/first"); e != nil || p.Current != b1.Ref {
		t.Fatal(e, p)
	}
	if p, e := s.Rollback(ctx, "isolated/first"); e != nil || p.Current != a1.Ref || p.Previous == nil || *p.Previous != b1.Ref {
		t.Fatal(e, p)
	}
	untouched, e := s.Executable(b1.Ref)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = os.Stat(untouched); e != nil {
		t.Fatal("rollback deleted prior executable", e)
	}
	// Tampering with an auxiliary file (not the executable) must prevent reuse.
	genName, _ := refName(b1.Ref)
	side := filepath.Join(s.dir, "versions", genName, "payload", "release-info")
	if e = os.WriteFile(side, []byte("z"), 0644); e != nil {
		t.Fatal(e)
	}
	inventory, e := s.InstalledVersionsContext(ctx)
	if e != nil || len(inventory) != 2 {
		t.Fatal(e, inventory)
	}
	statuses := map[InstallRef]string{}
	for _, item := range inventory {
		statuses[item.Ref] = item.Integrity
		if item.Ref == a1.Ref && (item.VerifiedPayloadBytes == nil || *item.VerifiedPayloadBytes != int64(len(binary)+1)) {
			t.Fatalf("verified logical payload size %v; want %d", item.VerifiedPayloadBytes, len(binary)+1)
		}
		if item.Ref == b1.Ref && item.VerifiedPayloadBytes != nil {
			t.Fatal("corrupt data exposed a verified byte count")
		}
		if item.Integrity == "corrupt" && item.Diagnostic == "" {
			t.Fatal(item)
		}
	}
	if statuses[a1.Ref] != "verified" || statuses[b1.Ref] != "corrupt" {
		t.Fatal(statuses)
	}
	stopped, stop := context.WithCancel(ctx)
	stop()
	if _, e = s.InstalledVersionsContext(stopped); !errors.Is(e, context.Canceled) {
		t.Fatal(e)
	}
	if _, e = s.Verify(ctx, b1.Ref); !errors.Is(e, ErrIntegrity) {
		t.Fatal("corrupt side file accepted", e)
	}
	if _, e = s.Install(ctx, b, nil); !errors.Is(e, ErrIntegrity) {
		t.Fatal("returned cached success on corrupt generation", e)
	}
	if _, e = s.SetPin(ctx, "second", b1.Ref); !errors.Is(e, ErrIntegrity) {
		t.Fatal("pinned corrupt generation", e)
	}
	if _, e := s.ReadPin("unconfigured"); !errors.Is(e, os.ErrNotExist) {
		t.Fatal(e)
	}
	if _, e := s.Rollback(ctx, "unconfigured"); e == nil {
		t.Fatal("rolled back a new profile")
	}
}
func TestExistingUnsafeRootsRejected(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("mode bits do not describe ACL")
	}
	d := t.TempDir()
	if e := os.Chmod(d, 0777); e != nil {
		t.Fatal(e)
	}
	if _, e := NewCache(d); e == nil {
		t.Fatal("accepted unsafe cache root")
	}
	if _, e := NewStore(d, &Cache{}); e == nil {
		t.Fatal("accepted unsafe store root")
	}
}

func TestOldManifestPublicationChannelIsUnknown(t *testing.T) {
	exe, e := os.Executable()
	if e != nil {
		t.Fatal(e)
	}
	binary, e := os.ReadFile(exe)
	if e != nil {
		t.Fatal(e)
	}
	entry := "camoucat-bin"
	if runtime.GOOS == "windows" {
		entry += ".exe"
	} else if runtime.GOOS == "darwin" {
		entry = "Camoucat.app/Contents/MacOS/" + entry
	}
	body := zipBytes(t, zipEntry{entry, binary, 0755})
	v, _ := nativePackage(t, "v159.0", body)
	cache := newTestCache(t, func(*http.Request) (*http.Response, error) { return resp(200, body), nil })
	s, e := NewStore(t.TempDir(), cache)
	if e != nil {
		t.Fatal(e)
	}
	ctx := context.Background()
	modified := v
	modified.Prerelease = true
	if _, e = s.Install(ctx, modified, nil); e == nil {
		t.Fatal("mutated catalog channel accepted")
	}
	m, e := s.Install(ctx, v, nil)
	if e != nil || m.Prerelease || !m.PrereleaseKnown {
		t.Fatal(m, e)
	}
	gen, _ := refName(m.Ref)
	manifest := filepath.Join(s.dir, "versions", gen, "install.json")
	raw, e := os.ReadFile(manifest)
	if e != nil {
		t.Fatal(e)
	}
	var old map[string]json.RawMessage
	if e = json.Unmarshal(raw, &old); e != nil {
		t.Fatal(e)
	}
	delete(old, "prerelease")
	delete(old, "prereleaseKnown")
	raw, e = json.Marshal(old)
	if e != nil {
		t.Fatal(e)
	}
	if e = os.WriteFile(manifest, raw, 0600); e != nil {
		t.Fatal(e)
	}
	historical, e := s.Verify(ctx, m.Ref)
	if e != nil || historical.PrereleaseKnown || historical.Prerelease {
		t.Fatal("numeric historical tag was falsely certified stable", historical, e)
	}
}
