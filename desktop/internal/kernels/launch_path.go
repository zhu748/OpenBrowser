package kernels

import (
	"context"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
	"unicode/utf16"
)

// LegacyWinPathLimit is Microsoft's MAX_PATH budget in UTF-16 code units,
// including the terminating NUL. It is a deliberately conservative launch
// budget, not a claim that all Windows APIs have the same limit.
const LegacyWinPathLimit = 260

var ErrLaunchPathTooLong = errors.New("Windows Chromium private-assembly path exceeds the conservative legacy path budget")

type LaunchPathEntry struct {
	Role string `json:"role"`
	// RelativePath is relative to the executable's directory; no private absolute
	// application-data path is exposed through the diagnostics.
	RelativePath string `json:"relativePath"`
	UnitsWithNUL int    `json:"unitsWithNul"`
	// Hypothetical is a documented neutral probe, not a file present on disk.
	Hypothetical bool `json:"hypothetical"`
}
type LaunchPathDiagnostics struct {
	// Assessment: not_applicable, unknown_layout, within_legacy_budget, or
	// path_budget_exceeded. "Within" is a heuristic, never a native launch proof.
	Assessment           string            `json:"assessment"`
	Limit                int               `json:"limit"`
	Entries              []LaunchPathEntry `json:"entries"`
	RequiredReduction    int               `json:"requiredReduction"`
	ActualPathOverBudget bool              `json:"actualPathOverBudget"`
	ProbeOverBudget      bool              `json:"probeOverBudget"`
	Diagnostic           string            `json:"diagnostic,omitempty"`
}
type LaunchPathError struct{ Diagnostics LaunchPathDiagnostics }

func (e *LaunchPathError) Unwrap() error { return ErrLaunchPathTooLong }
func (e *LaunchPathError) Error() string {
	d := e.Diagnostics
	var max LaunchPathEntry
	for _, v := range d.Entries {
		if v.UnitsWithNUL <= d.Limit {
			continue
		}
		if d.ActualPathOverBudget && v.Hypothetical {
			continue
		}
		if v.UnitsWithNUL > max.UnitsWithNUL {
			max = v
		}
	}
	kind := "present package path"
	if max.Hypothetical {
		kind = "possible assembly probe"
	}
	return fmt.Sprintf("Windows Chromium %s %q uses %d UTF-16 path units including NUL (legacy budget %d); choose a shorter private per-user kernel root by at least %d units and explicitly reinstall the verified release there. Existing installation preserved. %v", kind, max.RelativePath, max.UnitsWithNUL, d.Limit, d.RequiredReduction, ErrLaunchPathTooLong)
}

// CheckLaunchPath verifies the exact installed generation before performing
// read-only Windows path-budget diagnostics. Like CheckedExecutable it must
// not be handed arbitrary path strings by the renderer.
func (s *Store) CheckLaunchPath(ctx context.Context, ref InstallRef) (LaunchPathDiagnostics, error) {
	m, e := s.Verify(ctx, ref)
	if e != nil {
		return LaunchPathDiagnostics{}, e
	}
	return s.checkInstalledLaunchPath(ctx, m)
}

type privateAssemblyIdentity struct {
	Name    string `xml:"name,attr"`
	Version string `xml:"version,attr"`
	Type    string `xml:"type,attr"`
}
type privateAssemblyFile struct {
	Name string `xml:"name,attr"`
}
type privateAssemblyManifest struct {
	XMLName  xml.Name                  `xml:"assembly"`
	Identity []privateAssemblyIdentity `xml:"assemblyIdentity"`
	Files    []privateAssemblyFile     `xml:"file"`
}
type assemblyPath struct {
	Role, Rel    string
	Hypothetical bool
}
type assemblyLayout struct {
	Recognized bool
	Diagnostic string
	Paths      []assemblyPath
}

const maxAssemblyManifest = 64 << 10
const assemblyNamespace = "urn:schemas-microsoft-com:asm.v1"

func readAssemblyManifest(root *os.Root, name string) (privateAssemblyManifest, error) {
	var m privateAssemblyManifest
	fi, e := root.Lstat(filepath.FromSlash(name))
	if e != nil {
		return m, e
	}
	if !fi.Mode().IsRegular() || fi.Size() > maxAssemblyManifest {
		return m, errors.New("assembly manifest has unsupported type or size")
	}
	f, e := root.Open(filepath.FromSlash(name))
	if e != nil {
		return m, e
	}
	defer f.Close()
	before, e := f.Stat()
	if e != nil || !os.SameFile(fi, before) || !before.Mode().IsRegular() {
		return m, errors.New("assembly manifest changed")
	}
	b, e := io.ReadAll(io.LimitReader(f, maxAssemblyManifest+1))
	if e != nil {
		return m, e
	}
	if len(b) > maxAssemblyManifest {
		return m, errors.New("assembly manifest too large")
	}
	if e = xml.Unmarshal(b, &m); e != nil {
		return m, e
	}
	return m, nil
}

// discoverVersionAssembly recognizes the actual portable Chromium layout
// (direct or version-named directory) described by the upstream version
// assembly. It never assumes a missing manifest or guesses a different tag.
func discoverVersionAssembly(ctx context.Context, payload *os.Root, exeRel, tag string) (assemblyLayout, error) {
	var out assemblyLayout
	if !portablePath(exeRel) || !chromiumTag.MatchString(tag) {
		out.Diagnostic = "unsupported executable or assembly identity"
		return out, nil
	}
	dir := path.Dir(exeRel)
	probeRel := []string{tag + ".dll", tag + ".manifest", path.Join(tag, tag+".dll"), path.Join(tag, tag+".manifest")}
	// Verify actual files first, including the potential competing version DLL.
	// An actual adjacent manifest takes precedence in the language-neutral
	// search order. Hypothetical variants are counted only for a known layout.
	var manifest string
	knownPaths := map[string]bool{}
	for _, rel := range probeRel {
		if e := ctx.Err(); e != nil {
			return out, e
		}
		fi, e := payload.Lstat(filepath.FromSlash(path.Join(dir, rel)))
		if errors.Is(e, os.ErrNotExist) {
			continue
		}
		if e != nil {
			return out, e
		}
		if !fi.Mode().IsRegular() {
			out.Diagnostic = "unrecognized private assembly entry type"
			return out, nil
		}
		role := "assembly_named_dll"
		if strings.HasSuffix(rel, ".manifest") {
			role = "assembly_manifest"
		}
		out.Paths = append(out.Paths, assemblyPath{role, rel, false})
		knownPaths[strings.ToLower(rel)] = true
		if manifest == "" {
			if strings.HasSuffix(rel, ".dll") {
				out.Diagnostic = "version-named DLL layout not covered by Chromium manifest preflight"
				return out, nil
			}
			manifest = rel
		}
	}
	if manifest == "" {
		out.Diagnostic = "version assembly manifest is absent; path checks do not certify this package layout"
		return out, nil
	}
	m, e := readAssemblyManifest(payload, path.Join(dir, manifest))
	if e != nil {
		out.Diagnostic = "version assembly manifest could not be interpreted; path checks do not certify this layout"
		return out, nil
	}
	if m.XMLName.Space != assemblyNamespace || len(m.Identity) != 1 || m.Identity[0] != (privateAssemblyIdentity{Name: tag, Version: tag, Type: "win32"}) || len(m.Files) == 0 || len(m.Files) > 128 {
		out.Diagnostic = "version assembly identity or file list did not match the known Chromium layout"
		return out, nil
	}
	memberSeen := map[string]bool{}
	elfFound := false
	for _, file := range m.Files {
		relName := strings.ReplaceAll(file.Name, "\\", "/")
		if !portablePath(relName) || memberSeen[strings.ToLower(relName)] {
			out.Diagnostic = "unsupported assembly member path"
			return out, nil
		}
		memberSeen[strings.ToLower(relName)] = true
		rel := path.Join(path.Dir(manifest), relName)
		fi, e := payload.Lstat(filepath.FromSlash(path.Join(dir, rel)))
		if errors.Is(e, os.ErrNotExist) {
			out.Diagnostic = "a declared private assembly member is absent"
			return out, nil
		}
		if e != nil {
			return out, e
		}
		if !fi.Mode().IsRegular() {
			out.Diagnostic = "a declared private assembly member is not a regular file"
			return out, nil
		}
		if strings.EqualFold(relName, "chrome_elf.dll") {
			elfFound = true
		}
		if !knownPaths[strings.ToLower(rel)] {
			out.Paths = append(out.Paths, assemblyPath{"assembly_member", rel, false})
			knownPaths[strings.ToLower(rel)] = true
		}
	}
	if !elfFound {
		out.Diagnostic = "known chrome_elf.dll dependency was not declared"
		return out, nil
	}
	for _, rel := range probeRel {
		if !knownPaths[strings.ToLower(rel)] {
			out.Paths = append(out.Paths, assemblyPath{"neutral_assembly_probe", rel, true})
		}
	}
	out.Recognized = true
	return out, nil
}

// legacyUnits intentionally counts the ordinary Win32 spelling even when
// the platform exposes a long-path prefix. Such a prefix and registry
// long-path opt-in do not prove that the vendor's SxS loader will accept it.
func legacyUnits(p string) int {
	p = strings.ReplaceAll(p, "/", "\\")
	if strings.HasPrefix(strings.ToUpper(p), `\\?\UNC\`) {
		p = `\\` + p[len(`\\?\UNC\`):]
	} else if strings.HasPrefix(p, `\\?\`) && len(p) >= 7 && p[5] == ':' && p[6] == '\\' {
		p = p[4:]
	}
	return len(utf16.Encode([]rune(p))) + 1
}
func windowsJoin(dir, rel string) string {
	return strings.TrimRight(dir, "\\/") + "\\" + strings.ReplaceAll(rel, "/", "\\")
}
func windowsParent(p string) string {
	if i := strings.LastIndexAny(p, "\\/"); i >= 0 {
		return p[:i]
	}
	return ""
}
func evaluateWindowsBudget(exe string, layout assemblyLayout, resolve func(string) (string, error)) (LaunchPathDiagnostics, error) {
	d := LaunchPathDiagnostics{Assessment: "unknown_layout", Limit: LegacyWinPathLimit, Diagnostic: layout.Diagnostic}
	if layout.Recognized {
		d.Assessment = "within_legacy_budget"
	}
	extExe := strings.ReplaceAll(exe, "\\", "/")
	d.Entries = append(d.Entries, LaunchPathEntry{Role: "executable", RelativePath: path.Base(extExe), UnitsWithNUL: legacyUnits(exe)})
	dir := windowsParent(exe)
	if dir == "" {
		return d, errors.New("cannot resolve absolute Windows browser directory")
	}
	for _, p := range layout.Paths {
		absolute := windowsJoin(dir, p.Rel)
		units := legacyUnits(absolute)
		if !p.Hypothetical {
			resolved, e := resolve(p.Rel)
			if e != nil {
				// An already-proven ordinary-path overrun remains a meaningful
				// diagnostic even if Windows cannot canonicalize that very path.
				// Never allow a shorter unresolved path or swallow cancellation.
				if units <= d.Limit || errors.Is(e, context.Canceled) || errors.Is(e, context.DeadlineExceeded) {
					return d, e
				}
				d.Diagnostic = "At least one over-budget present path could not be canonicalized."
			} else if n := legacyUnits(resolved); n > units {
				units = n
			}
		}
		d.Entries = append(d.Entries, LaunchPathEntry{Role: p.Role, RelativePath: p.Rel, UnitsWithNUL: units, Hypothetical: p.Hypothetical})
	}
	for _, v := range d.Entries {
		excess := v.UnitsWithNUL - d.Limit
		if excess <= 0 {
			continue
		}
		if v.Hypothetical {
			d.ProbeOverBudget = true
		} else {
			d.ActualPathOverBudget = true
		}
		if excess > d.RequiredReduction {
			d.RequiredReduction = excess
		}
	}
	if d.RequiredReduction > 0 {
		d.Assessment = "path_budget_exceeded"
		return d, &LaunchPathError{Diagnostics: d}
	}
	return d, nil
}

func (s *Store) checkInstalledLaunchPath(ctx context.Context, m Installed) (LaunchPathDiagnostics, error) {
	if e := ctx.Err(); e != nil {
		return LaunchPathDiagnostics{}, e
	}
	if m.Platform.OS != "windows" || m.Ref.Kernel != FingerprintChromium {
		return LaunchPathDiagnostics{Assessment: "not_applicable"}, nil
	}
	name, e := refName(m.Ref)
	if e != nil {
		return LaunchPathDiagnostics{}, e
	}
	payloadDir := filepath.Join(s.dir, "versions", name, "payload")
	payload, e := os.OpenRoot(payloadDir)
	if e != nil {
		return LaunchPathDiagnostics{}, e
	}
	defer payload.Close()
	layout, e := discoverVersionAssembly(ctx, payload, m.Executable, m.Tag)
	if e != nil {
		return LaunchPathDiagnostics{}, e
	}
	// Use the same canonical executable spelling as native process admission.
	spelledExe := filepath.Join(payloadDir, filepath.FromSlash(m.Executable))
	exe, e := filepath.EvalSymlinks(spelledExe)
	if e != nil {
		if err := ctx.Err(); err != nil {
			return LaunchPathDiagnostics{}, err
		}
		if legacyUnits(spelledExe) > LegacyWinPathLimit {
			layout.Diagnostic = "The over-budget executable path could not be canonicalized."
			return evaluateWindowsBudget(spelledExe, layout, func(rel string) (string, error) { return windowsJoin(windowsParent(spelledExe), rel), nil })
		}
		return LaunchPathDiagnostics{}, e
	}
	resolve := func(rel string) (string, error) {
		if e := ctx.Err(); e != nil {
			return "", e
		}
		return filepath.EvalSymlinks(filepath.Join(filepath.Dir(exe), filepath.FromSlash(rel)))
	}
	return evaluateWindowsBudget(exe, layout, resolve)
}
