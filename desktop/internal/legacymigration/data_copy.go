package legacymigration

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
)

const (
	maxDataCopyFiles = 50000
	maxDataCopyBytes = int64(8) << 30
	dataManifestName = "migration-data-manifest.json"
)

var (
	// ErrFamilyMismatch prevents mixing Chromium and Firefox user-data directories.
	ErrFamilyMismatch = errors.New("browser data directory does not match requested family")
	// ErrUnsafeDataEntry marks a symlink or special file inside a browser data directory.
	ErrUnsafeDataEntry = errors.New("browser data directory contains an unsupported link or special entry")
	// ErrDataCopyLimit indicates the directory exceeds the file or byte migration limit.
	ErrDataCopyLimit = errors.New("browser data directory exceeds migration limit")
)

// DataCopyManifest records the SHA-256 of every file copied from a stopped
// legacy browser profile directory into an isolated destination directory.
type DataCopyManifest struct {
	Schema     int               `json:"schema"`
	Family     string            `json:"family"`
	FileCount  int               `json:"fileCount"`
	TotalBytes int64             `json:"totalBytes"`
	Files      map[string]string `json:"files"`
	Skipped    []string          `json:"skipped,omitempty"`
}

func isChromiumLockEntry(rel string) bool {
	if strings.ContainsRune(rel, '/') {
		return false
	}
	switch rel {
	case "SingletonLock", "SingletonCookie", "SingletonSocket":
		return true
	}
	return false
}

func detectDataFamily(root *os.Root) string {
	chromiumHit := false
	for _, marker := range []string{"Local State", "Default/Preferences", "Default/Cookies", "Default/Network/Cookies"} {
		if fi, err := root.Lstat(filepath.FromSlash(marker)); err == nil && fi.Mode().IsRegular() {
			chromiumHit = true
			break
		}
	}
	firefoxHit := false
	for _, marker := range []string{"prefs.js", "cookies.sqlite", "places.sqlite", "compatibility.ini"} {
		if fi, err := root.Lstat(filepath.FromSlash(marker)); err == nil && fi.Mode().IsRegular() {
			firefoxHit = true
			break
		}
	}
	switch {
	case chromiumHit && firefoxHit:
		return "ambiguous"
	case chromiumHit:
		return "chromium"
	case firefoxHit:
		return "firefox"
	default:
		return "unknown"
	}
}

// canonicalForOverlap resolves the deepest existing ancestor of p through
// EvalSymlinks (expanding Windows 8.3 short names and symlinks) and reattaches
// the not-yet-created suffix so overlap checks compare canonical paths.
func canonicalForOverlap(p string) string {
	cur := filepath.Clean(p)
	var tail []string
	for {
		if resolved, err := filepath.EvalSymlinks(cur); err == nil {
			for i := len(tail) - 1; i >= 0; i-- {
				resolved = filepath.Join(resolved, tail[i])
			}
			return filepath.Clean(resolved)
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return filepath.Clean(p)
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
	}
}

func pathsOverlap(a, b string) bool {
	ca, cb := canonicalForOverlap(a), canonicalForOverlap(b)
	if runtime.GOOS == "windows" {
		ca, cb = strings.ToLower(ca), strings.ToLower(cb)
	}
	relAB, errAB := filepath.Rel(ca, cb)
	relBA, errBA := filepath.Rel(cb, ca)
	return (errAB == nil && relAB != ".." && !strings.HasPrefix(relAB, ".."+string(filepath.Separator))) ||
		(errBA == nil && relBA != ".." && !strings.HasPrefix(relBA, ".."+string(filepath.Separator)))
}

// StageBrowserDataDir copies a stopped legacy browser user-data directory
// into a fresh, non-overlapping destination directory while preserving cookies,
// LocalStorage, IndexedDB, and extension state verbatim. It never modifies,
// moves, or deletes the source, refuses mixed Chromium/Firefox signatures,
// skips top-level Chromium Singleton* lock symlinks, rejects all other symlinks
// and special files, and verifies every copied file's SHA-256 before writing
// migration-data-manifest.json.
func StageBrowserDataDir(ctx context.Context, sourceDir, destDir, family string, confirmOffline bool) (DataCopyManifest, error) {
	if !confirmOffline {
		return DataCopyManifest{}, ErrOfflineRequired
	}
	if family != "chromium" && family != "firefox" {
		return DataCopyManifest{}, ErrFamilyMismatch
	}
	if !filepath.IsAbs(sourceDir) || !filepath.IsAbs(destDir) {
		return DataCopyManifest{}, ErrDestination
	}
	srcCanon, err := filepath.EvalSymlinks(sourceDir)
	if err != nil {
		return DataCopyManifest{}, err
	}
	dstClean := filepath.Clean(destDir)
	if pathsOverlap(srcCanon, dstClean) {
		return DataCopyManifest{}, ErrDestination
	}
	if _, err := os.Lstat(dstClean); err == nil {
		return DataCopyManifest{}, ErrDestinationExists
	} else if !errors.Is(err, os.ErrNotExist) {
		return DataCopyManifest{}, err
	}
	srcRoot, err := os.OpenRoot(srcCanon)
	if err != nil {
		return DataCopyManifest{}, err
	}
	defer srcRoot.Close()
	if detected := detectDataFamily(srcRoot); detected != "unknown" && detected != family {
		return DataCopyManifest{}, fmt.Errorf("%w: detected=%s want=%s", ErrFamilyMismatch, detected, family)
	}

	parent := filepath.Dir(dstClean)
	stageDir, err := os.MkdirTemp(parent, ".ob-data-stage-*")
	if err != nil {
		return DataCopyManifest{}, err
	}
	if pathsOverlap(srcCanon, stageDir) {
		_ = os.RemoveAll(stageDir)
		return DataCopyManifest{}, ErrDestination
	}
	if err := os.Chmod(stageDir, 0o700); err != nil {
		_ = os.RemoveAll(stageDir)
		return DataCopyManifest{}, err
	}
	committed := false
	defer func() {
		if !committed {
			_ = os.RemoveAll(stageDir)
		}
	}()
	dstRoot, err := os.OpenRoot(stageDir)
	if err != nil {
		return DataCopyManifest{}, err
	}

	manifest := DataCopyManifest{
		Schema: 1,
		Family: family,
		Files:  map[string]string{},
	}
	walkErr := filepath.WalkDir(srcCanon, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		relOS, err := filepath.Rel(srcCanon, p)
		if err != nil {
			return err
		}
		if relOS == "." {
			return nil
		}
		rel := filepath.ToSlash(relOS)
		if family == "chromium" && isChromiumLockEntry(rel) {
			manifest.Skipped = append(manifest.Skipped, rel)
			return nil
		}
		mode := d.Type()
		if mode&os.ModeSymlink != 0 {
			return fmt.Errorf("%w: %s", ErrUnsafeDataEntry, rel)
		}
		if mode.IsDir() {
			return dstRoot.MkdirAll(relOS, 0o700)
		}
		if !mode.IsRegular() {
			return fmt.Errorf("%w: %s", ErrUnsafeDataEntry, rel)
		}
		manifest.FileCount++
		if manifest.FileCount > maxDataCopyFiles {
			return ErrDataCopyLimit
		}
		if err := dstRoot.MkdirAll(filepath.Dir(relOS), 0o700); err != nil {
			return err
		}
		in, err := srcRoot.Open(relOS)
		if err != nil {
			return err
		}
		out, err := dstRoot.OpenFile(relOS, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if err != nil {
			_ = in.Close()
			return err
		}
		h := sha256.New()
		n, copyErr := io.Copy(io.MultiWriter(out, h), io.LimitReader(in, maxDataCopyBytes-manifest.TotalBytes+1))
		syncErr := out.Sync()
		closeOut := out.Close()
		closeIn := in.Close()
		if copyErr != nil || syncErr != nil || closeOut != nil || closeIn != nil {
			return errors.Join(copyErr, syncErr, closeOut, closeIn)
		}
		if manifest.TotalBytes+n > maxDataCopyBytes {
			return ErrDataCopyLimit
		}
		manifest.TotalBytes += n
		srcHash := hex.EncodeToString(h.Sum(nil))
		// Re-read the written file to confirm byte integrity on the destination.
		ver, err := dstRoot.Open(relOS)
		if err != nil {
			return err
		}
		vh := sha256.New()
		vn, verr := io.Copy(vh, ver)
		vclose := ver.Close()
		if verr != nil || vclose != nil || vn != n || hex.EncodeToString(vh.Sum(nil)) != srcHash {
			return fmt.Errorf("copied file integrity check failed: %s", rel)
		}
		manifest.Files[rel] = srcHash
		return nil
	})
	if walkErr != nil {
		_ = dstRoot.Close()
		return DataCopyManifest{}, walkErr
	}
	sort.Strings(manifest.Skipped)
	body, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		_ = dstRoot.Close()
		return DataCopyManifest{}, err
	}
	mf, err := dstRoot.OpenFile(dataManifestName, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		_ = dstRoot.Close()
		return DataCopyManifest{}, err
	}
	_, werr := mf.Write(body)
	err = errors.Join(werr, mf.Sync(), mf.Close(), dstRoot.Close())
	if err != nil {
		return DataCopyManifest{}, err
	}
	if err := os.Rename(stageDir, dstClean); err != nil {
		return DataCopyManifest{}, err
	}
	committed = true
	return manifest, nil
}
