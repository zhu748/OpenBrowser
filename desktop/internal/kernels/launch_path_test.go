package kernels

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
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

const assemblyTestTag = "158.0.8127.107"

func putAssemblyFixture(t *testing.T, root, rel, body string) {
	t.Helper()
	file := filepath.Join(root, filepath.FromSlash(rel))
	if e := os.MkdirAll(filepath.Dir(file), 0700); e != nil {
		t.Fatal(e)
	}
	if e := os.WriteFile(file, []byte(body), 0600); e != nil {
		t.Fatal(e)
	}
}
func manifestFixture(tag, member string) string {
	return fmt.Sprintf(`<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0"><assemblyIdentity name="%s" version="%s" type="win32"/><file name="%s"/></assembly>`, tag, tag, member)
}
func TestRecognizeActualPortableAssemblyLayouts(t *testing.T) {
	for _, nested := range []bool{false, true} {
		t.Run(fmt.Sprintf("nested=%v", nested), func(t *testing.T) {
			dir := t.TempDir()
			app := "vendor"
			// Model the complete real ZIP app directory without executing an executable.
			putAssemblyFixture(t, dir, app+"/chrome.exe", "sample")
			prefix := app + "/"
			if nested {
				prefix += assemblyTestTag + "/"
			}
			putAssemblyFixture(t, dir, prefix+assemblyTestTag+".manifest", manifestFixture(assemblyTestTag, "chrome_elf.dll"))
			putAssemblyFixture(t, dir, prefix+"chrome_elf.dll", "sample")
			r, e := os.OpenRoot(dir)
			if e != nil {
				t.Fatal(e)
			}
			defer r.Close()
			layout, e := discoverVersionAssembly(context.Background(), r, app+"/chrome.exe", assemblyTestTag)
			if e != nil || !layout.Recognized || len(layout.Paths) != 5 {
				t.Fatal(layout, e)
			}
			manifest, dll, probes := 0, 0, 0
			for _, p := range layout.Paths {
				switch p.Role {
				case "assembly_manifest":
					if p.Hypothetical {
						t.Fatal(p)
					}
					manifest++
				case "assembly_member":
					if p.Hypothetical || !strings.HasSuffix(p.Rel, "chrome_elf.dll") {
						t.Fatal(p)
					}
					dll++
				case "neutral_assembly_probe":
					if !p.Hypothetical {
						t.Fatal(p)
					}
					probes++
				}
			}
			if manifest != 1 || dll != 1 || probes != 3 {
				t.Fatal(layout)
			}
		})
	}
}
func TestAssemblyUnknownLayoutsNotCertified(t *testing.T) {
	for _, tc := range []struct {
		name, xml string
		members   bool
	}{
		{"missing", "", false},
		{"bad-xml", "<broken", false},
		{"wrong-tag", manifestFixture("150.0.7871.186", "chrome_elf.dll"), true},
		{"traversal", manifestFixture(assemblyTestTag, "../chrome_elf.dll"), true},
		{"absolute", manifestFixture(assemblyTestTag, "C:/external.dll"), true},
		{"member-missing", manifestFixture(assemblyTestTag, "chrome_elf.dll"), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			putAssemblyFixture(t, dir, "chrome.exe", "test")
			if tc.xml != "" {
				putAssemblyFixture(t, dir, assemblyTestTag+".manifest", tc.xml)
			}
			if tc.members {
				putAssemblyFixture(t, dir, "chrome_elf.dll", "test")
			}
			r, e := os.OpenRoot(dir)
			if e != nil {
				t.Fatal(e)
			}
			defer r.Close()
			layout, e := discoverVersionAssembly(context.Background(), r, "chrome.exe", assemblyTestTag)
			if e != nil || layout.Recognized || layout.Diagnostic == "" {
				t.Fatal(layout, e)
			}
			for _, p := range layout.Paths {
				if p.Hypothetical {
					t.Fatal("unknown layout labeled covered", p)
				}
			}
		})
	}
}
func TestLegacyUnitsCountUTF16AndNUL(t *testing.T) {
	cases := []struct {
		p string
		n int
	}{{`C:\a`, 5}, {`C:\😀`, 6}, {`\\?\C:\a`, 5}, {`\\?\UNC\host\share\a`, 15}, {`\\host\share\a`, 15}}
	for _, v := range cases {
		if got := legacyUnits(v.p); got != v.n {
			t.Errorf("%q: %d want %d", v.p, got, v.n)
		}
	}
}
func TestBudgetUsesRealManifestAndHypotheticalProbeSeparately(t *testing.T) {
	layout := assemblyLayout{Recognized: true, Paths: []assemblyPath{
		{"assembly_manifest", assemblyTestTag + ".manifest", false},
		{"assembly_member", "chrome_elf.dll", false},
		{"neutral_assembly_probe", assemblyTestTag + "/" + assemblyTestTag + ".manifest", true},
	}}
	mkExe := func(n int) string { return `C:\` + strings.Repeat("a", n-3-len(`\chrome.exe`)) + `\chrome.exe` }
	for _, tt := range []struct {
		exeLen        int
		actual, probe bool
	}{{201, false, false}, {235, false, true}, {247, true, true}} {
		exe := mkExe(tt.exeLen)
		d, e := evaluateWindowsBudget(exe, layout, func(rel string) (string, error) { return windowsJoin(windowsParent(exe), rel), nil })
		if d.ActualPathOverBudget != tt.actual || d.ProbeOverBudget != tt.probe {
			t.Fatal(tt, d, e)
		}
		if tt.actual || tt.probe {
			var typed *LaunchPathError
			if !errors.Is(e, ErrLaunchPathTooLong) || !errors.As(e, &typed) || d.RequiredReduction <= 0 || !strings.Contains(e.Error(), "Existing installation preserved") {
				t.Fatal(tt, d, e)
			}
			if tt.actual && strings.Contains(e.Error(), "possible assembly probe") {
				t.Fatal("actual overrun hidden", e)
			}
		} else if e != nil || d.Assessment != "within_legacy_budget" {
			t.Fatal(tt, d, e)
		}
	}
}
func TestBudgetBoundaryAndCanonicalExpansion(t *testing.T) {
	// Exactly 259 UTF-16 characters plus NUL is the allowed budget. An
	// additional surrogate pair or extension must not fit.
	exe := `C:\` + strings.Repeat("x", 259-3-len(`\chrome.exe`)) + `\chrome.exe`
	d, e := evaluateWindowsBudget(exe, assemblyLayout{}, nil)
	if e != nil || d.Assessment != "unknown_layout" || d.Entries[0].UnitsWithNUL != LegacyWinPathLimit {
		t.Fatal(d, e)
	}
	d, e = evaluateWindowsBudget(strings.Replace(exe, "x", "😀", 1), assemblyLayout{}, nil)
	if !errors.Is(e, ErrLaunchPathTooLong) || d.RequiredReduction != 1 {
		t.Fatal(d, e)
	}
	exe = `C:\short\chrome.exe`
	l := assemblyLayout{Recognized: true, Paths: []assemblyPath{{"assembly_manifest", "a.manifest", false}}}
	d, e = evaluateWindowsBudget(exe, l, func(string) (string, error) { return `C:\` + strings.Repeat("z", 300) + `\a.manifest`, nil })
	if !errors.Is(e, ErrLaunchPathTooLong) || !d.ActualPathOverBudget {
		t.Fatal(d, e)
	}
}
func TestNonWindowsOrOtherKernelNotApplicable(t *testing.T) {
	s := &Store{}
	for _, m := range []Installed{{Ref: InstallRef{Kernel: FingerprintChromium}, Platform: Platform{"linux", "amd64"}}, {Ref: InstallRef{Kernel: Camoucat}, Platform: Platform{"windows", "amd64"}}} {
		d, e := s.checkInstalledLaunchPath(context.Background(), m)
		if e != nil || d.Assessment != "not_applicable" {
			t.Fatal(d, e)
		}
	}
}

// This opt-in static regression uses precisely the official Windows archive
// from the native failure/success evidence; no downloaded program is run.
// The digest and complete portable extraction must both match before analysis.
func TestLiveVerifiedWindowsChromiumAssembly(t *testing.T) {
	archive := os.Getenv("OPENBROWSER_WINDOWS_ASSEMBLY_ZIP")
	if archive == "" {
		t.Skip("set OPENBROWSER_WINDOWS_ASSEMBLY_ZIP to the verified official test archive")
	}
	const archiveDigest = "c075b5a28cb07cf1729bd3d85768c8839b839b4202d70e50a030ac41b367056f"
	const archiveSize = 219185550
	f, e := os.Open(archive)
	if e != nil {
		t.Fatal(e)
	}
	h := sha256.New()
	n, e := io.Copy(h, io.LimitReader(f, archiveSize+1))
	closeErr := f.Close()
	if e != nil || closeErr != nil || n != archiveSize || hex.EncodeToString(h.Sum(nil)) != archiveDigest {
		t.Fatal("not the exact verified archive", e, closeErr, n)
	}
	root, e := os.OpenRoot(t.TempDir())
	if e != nil {
		t.Fatal(e)
	}
	defer root.Close()
	ctx := context.Background()
	if e = extractZIP(ctx, archive, root); e != nil {
		t.Fatal(e)
	}
	exe, e := discover(ctx, root, FingerprintChromium, Platform{"windows", "amd64"})
	if e != nil || exe != "ungoogled-chromium_158.0.8127.107-1.1_windows_x64/chrome.exe" {
		t.Fatal(exe, e)
	}
	layout, e := discoverVersionAssembly(ctx, root, exe, assemblyTestTag)
	if e != nil || !layout.Recognized {
		t.Fatal(layout, e)
	}
	for _, length := range []int{247, 201} {
		absolute := `C:\` + strings.Repeat("x", length-3-len(`\chrome.exe`)) + `\chrome.exe`
		d, e := evaluateWindowsBudget(absolute, layout, func(rel string) (string, error) { return windowsJoin(windowsParent(absolute), rel), nil })
		if (length == 247 && !errors.Is(e, ErrLaunchPathTooLong)) || (length == 201 && e != nil) {
			t.Fatal(length, d, e)
		}
		t.Logf("official %s/%s logical executable chars=%d, assessment %s, reduction=%d, actual=%v probe=%v", assemblyTestTag, exe, length, d.Assessment, d.RequiredReduction, d.ActualPathOverBudget, d.ProbeOverBudget)
		for _, p := range d.Entries {
			t.Logf("%s %s units=%d hypothetical=%v", p.Role, p.RelativePath, p.UnitsWithNUL, p.Hypothetical)
		}
	}
}

func TestNativeWindowsCheckedExecutablePathGate(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("native Windows path verification")
	}
	exe, e := os.Executable()
	if e != nil {
		t.Fatal(e)
	}
	binary, e := os.ReadFile(exe)
	if e != nil {
		t.Fatal(e)
	}
	body := zipBytes(t, zipEntry{"vendor/chrome.exe", binary, 0755}, zipEntry{"vendor/" + assemblyTestTag + ".manifest", []byte(manifestFixture(assemblyTestTag, "chrome_elf.dll")), 0644}, zipEntry{"vendor/chrome_elf.dll", []byte("synthetic resource"), 0644})
	id := FingerprintChromium
	repo, _ := repository(id)
	name := "ungoogled-chromium_" + assemblyTestTag + "-1.1_windows_x64.zip"
	r := sample(id, assemblyTestTag, name, 1)
	r.Assets[0].Size = int64(len(body))
	r.Assets[0].Digest = fmt.Sprintf("sha256:%x", sha256.Sum256(body))
	v, ok := selectVersion(id, repo, HostPlatform(), r)
	if !ok {
		t.Skip("fixture is for Windows amd64")
	}
	c := newTestCache(t, func(*http.Request) (*http.Response, error) { return resp(200, body), nil })
	dir := filepath.Join(t.TempDir(), strings.Repeat("d", 130))
	store, e := NewStore(dir, c)
	if e != nil {
		t.Fatal(e)
	}
	m, e := store.Install(context.Background(), v, nil)
	if e != nil {
		t.Fatal(e)
	}
	d, e := store.CheckLaunchPath(context.Background(), m.Ref)
	var pathErr *LaunchPathError
	if !errors.As(e, &pathErr) || !d.ActualPathOverBudget {
		t.Fatal(d, e)
	}
	if path, e := store.CheckedExecutable(context.Background(), m.Ref); path != "" || !errors.Is(e, ErrLaunchPathTooLong) {
		t.Fatal(path, e)
	}
	// Launch-path refusal is deliberately independent of the immutable generation's
	// integrity, and does not delete, rewrite, or mark it corrupt.
	verified, e := store.Verify(context.Background(), m.Ref)
	if e != nil || verified.Ref != m.Ref || verified.Integrity != "verified" {
		t.Fatal(verified, e)
	}
}

func TestOverBudgetPathCanonicalizationFailureRemainsTyped(t *testing.T) {
	exe := `C:\` + strings.Repeat("x", 248) + `\chrome.exe`
	l := assemblyLayout{Recognized: true, Paths: []assemblyPath{{"assembly_manifest", assemblyTestTag + ".manifest", false}}}
	d, e := evaluateWindowsBudget(exe, l, func(string) (string, error) { return "", errors.New("native canonicalization unavailable") })
	if !errors.Is(e, ErrLaunchPathTooLong) || !d.ActualPathOverBudget || d.Diagnostic == "" {
		t.Fatal(d, e)
	}
	if _, e = evaluateWindowsBudget(exe, l, func(string) (string, error) { return "", context.Canceled }); !errors.Is(e, context.Canceled) {
		t.Fatal("cancellation masked", e)
	}
}
