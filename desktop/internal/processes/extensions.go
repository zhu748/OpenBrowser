package processes

import (
	"context"
	"errors"
	"path/filepath"
	"sort"
	"time"
	"unicode/utf8"
)

// Extension reconciliation for Chromium-family kernels through the public
// DevTools commands Extensions.getExtensions / loadUnpacked / uninstall.
// The kernel is the only party that installs anything; the supervisor
// passes directories the trusted backend verified inside the managed
// extension store and never a renderer-supplied path.

const maxExtensionFailures = 8

type cdpExtension struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Version string `json:"version"`
	Path    string `json:"path"`
	Enabled bool   `json:"enabled"`
}

// validateExtensionDirs checks that every launch directory lies inside the
// managed extension root. Resolve runs again in the watchdog with the same
// spec, so both sides agree without re-reading the store.
func validateExtensionDirs(root string, dirs []string) error {
	if len(dirs) == 0 {
		return nil
	}
	if root == "" || !filepath.IsAbs(root) {
		return errors.New("extension root missing")
	}
	seen := map[string]bool{}
	for _, d := range dirs {
		if !filepath.IsAbs(d) || !within(root, d) || filepath.Base(d) == "" || seen[d] {
			return errors.New("extension directory outside the managed store")
		}
		seen[d] = true
	}
	return nil
}

// reconcileExtensions brings the running profile's extensions in line with
// the assignment: managed packages that are no longer assigned are
// uninstalled, assigned ones are loaded or enabled. Results are published
// on the status; nothing is reported as loaded that the kernel did not list.
func (s *Supervisor) reconcileExtensions(r *run, root string, assigned []string) {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	loaded, failures := s.extensionSync(ctx, r.status.ProfileID, root, assigned)
	s.mu.Lock()
	if s.active[r.status.ProfileID] == r && r.status.State == Running {
		r.status.ExtensionsLoaded = loaded
		r.status.ExtensionFailures = failures
		st := r.status
		s.mu.Unlock()
		s.emit(st)
		return
	}
	s.mu.Unlock()
}

func (s *Supervisor) extensionSync(ctx context.Context, profileID, root string, assigned []string) (int, []string) {
	var failures []string
	fail := func(dir, msg string) {
		if len(failures) < maxExtensionFailures {
			failures = append(failures, extensionLabel(dir)+": "+truncate(msg, 160))
		}
	}
	c, err := s.devToolsClient(profileID)
	if err != nil {
		return 0, []string{"automation endpoint: " + err.Error()}
	}
	want := map[string]bool{}
	for _, d := range assigned {
		want[filepath.Clean(d)] = true
	}
	var list struct {
		Extensions []cdpExtension `json:"extensions"`
	}
	if err := c.call(ctx, "Extensions.getExtensions", map[string]any{}, &list); err != nil {
		return 0, []string{"list: " + truncate(err.Error(), 160)}
	}
	present := map[string]cdpExtension{}
	// Deterministic order for uninstall and load operations.
	sort.Slice(list.Extensions, func(i, j int) bool { return list.Extensions[i].Path < list.Extensions[j].Path })
	for _, e := range list.Extensions {
		p := filepath.Clean(e.Path)
		if within(root, p) && !want[p] {
			if err := c.call(ctx, "Extensions.uninstall", map[string]any{"id": e.ID}, nil); err != nil {
				fail(p, "uninstall: "+err.Error())
				continue
			}
			continue
		}
		if want[p] {
			present[p] = e
		}
	}
	loaded := 0
	dirs := append([]string{}, assigned...)
	sort.Strings(dirs)
	for _, dir := range dirs {
		p := filepath.Clean(dir)
		if e, ok := present[p]; ok {
			if e.Enabled {
				loaded++
				continue
			}
			if err := c.call(ctx, "Extensions.uninstall", map[string]any{"id": e.ID}, nil); err != nil {
				fail(p, "uninstall disabled: "+err.Error())
				continue
			}
		}
		var res struct {
			ID string `json:"id"`
		}
		if err := c.call(ctx, "Extensions.loadUnpacked", map[string]any{"path": p}, &res); err != nil {
			fail(p, "load: "+err.Error())
			continue
		}
		if res.ID == "" {
			fail(p, "load returned no id")
			continue
		}
		loaded++
	}
	return loaded, failures
}

// extensionLabel names a package directory by its store id (the parent of
// the content directory) so no absolute path reaches the status.
func extensionLabel(dir string) string {
	id := filepath.Base(filepath.Dir(filepath.Clean(dir)))
	if len(id) == 64 {
		return id[:12]
	}
	return "extension"
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	i := n
	for i > 0 && !utf8.RuneStart(s[i]) {
		i--
	}
	return s[:i] + "…"
}
