package processes

import (
	"errors"
	"fmt"
	"os"
	"sort"
	"strconv"
	"strings"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernelcfg"
)

// Managed preferences file written into a Firefox profile before launch.
const kernelPrefsFile = "user.js"

// validateKernelEnv admits only the environment names a kernel launch plan may
// set. It is defence in depth; the plan is produced by kernelcfg, never by the
// renderer.
func validateKernelEnv(env []string) error {
	for _, e := range env {
		name, _, ok := strings.Cut(e, "=")
		if !ok || !kernelcfg.AllowedEnv(name) {
			return fmt.Errorf("%w: environment %q", ErrInvalidLaunch, name)
		}
	}
	return nil
}

// ErrInvalidLaunch marks a launch specification the supervisor refuses.
var ErrInvalidLaunch = errors.New("invalid launch specification")

// validPrefLiteral admits only a quoted string, an integer or a boolean so a
// preference value can never terminate the user_pref call early.
func validPrefLiteral(v string) bool {
	if v == "true" || v == "false" {
		return true
	}
	if n, err := strconv.Atoi(v); err == nil && strconv.Itoa(n) == v {
		return true
	}
	if len(v) >= 2 && v[0] == '"' && v[len(v)-1] == '"' {
		un, err := strconv.Unquote(v)
		return err == nil && !strings.ContainsAny(un, "\r\n") && strconv.Quote(un) == v
	}
	return false
}

// renderKernelPrefs produces the user.js body. Keys are sorted and values are
// already typed literals, so the same preferences always produce the same
// bytes.
func renderKernelPrefs(prefs []kernelcfg.Pref) string {
	sorted := append([]kernelcfg.Pref(nil), prefs...)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i].Name < sorted[j].Name })
	var b strings.Builder
	b.WriteString("// Written by OpenBrowser before launch. Managed preferences; do not edit.\n")
	for _, p := range sorted {
		fmt.Fprintf(&b, "user_pref(%q, %s);\n", p.Name, p.Value)
	}
	return b.String()
}

// writeKernelPrefs atomically replaces user.js inside the owned data directory
// root. It runs while the supervisor holds the profile lease, so no browser
// can be reading the directory.
func writeKernelPrefs(root *os.Root, prefs []kernelcfg.Pref, reset bool) error {
	if len(prefs) == 0 && !reset {
		return nil
	}
	if len(prefs) == 0 {
		if err := root.Remove(kernelPrefsFile); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		return nil
	}
	body := renderKernelPrefs(prefs)
	tmp := kernelPrefsFile + ".openbrowser-tmp"
	if err := root.Remove(tmp); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	f, err := root.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	_, werr := f.WriteString(body)
	if werr == nil {
		werr = f.Sync()
	}
	if cerr := f.Close(); werr == nil {
		werr = cerr
	}
	if werr != nil {
		_ = root.Remove(tmp)
		return werr
	}
	if err := root.Rename(tmp, kernelPrefsFile); err != nil {
		_ = root.Remove(tmp)
		return err
	}
	return nil
}

// kernelEnv merges the plan's environment onto the inherited one.
func kernelEnv(extra []string) []string {
	if len(extra) == 0 {
		return nil
	}
	return append(os.Environ(), extra...)
}
