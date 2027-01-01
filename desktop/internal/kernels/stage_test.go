package kernels

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
)

func stageFixture(t *testing.T, v Version, good []byte) *Store {
	t.Helper()
	c := newTestCache(t, func(*http.Request) (*http.Response, error) {
		t.Fatal("stage fixture must not use transport")
		return nil, errors.New("unexpected transport")
	})
	if err := os.WriteFile(filepath.Join(c.dir, v.Asset.SHA256+".archive"), good, 0600); err != nil {
		t.Fatal(err)
	}
	s, err := NewStore(filepath.Join(t.TempDir(), "store"), c)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

// Windows may independently prevent a directory rename while it is opened.
// A real sharing/access denial is a valid stronger outcome for this test;
// no arbitrary errors are treated as proof of safety.
func renameStageFixture(t *testing.T, from, to string) bool {
	t.Helper()
	err := os.Rename(from, to)
	if err == nil {
		return true
	}
	if runtime.GOOS == "windows" && (errors.Is(err, os.ErrPermission) || errors.Is(err, syscall.Errno(32))) {
		t.Logf("native Windows sharing rules prevented substitution: %v", err)
		return false
	}
	t.Fatal(err)
	return false
}
func writeSubstitute(t *testing.T, dir string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Join(dir, "unrelated"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "unrelated", "keep"), []byte("preserve unrelated data"), 0600); err != nil {
		t.Fatal(err)
	}
}
func assertSubstitutePreserved(t *testing.T, dir string) {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(dir, "unrelated", "keep"))
	if err != nil || string(raw) != "preserve unrelated data" {
		t.Fatalf("substitute was modified or removed: %q %v", raw, err)
	}
}

func TestInstallDetectsStoreOrVersionsSwapBeforeStaging(t *testing.T) {
	v, good, _ := pinnedFixturePackage(t)
	for _, component := range []string{"root", "versions"} {
		t.Run(component, func(t *testing.T) {
			s := stageFixture(t, v, good)
			path := s.dir
			if component == "versions" {
				path = filepath.Join(path, "versions")
			}
			detached := path + ".detached"
			swapped, attempted := false, false
			result, err := s.Install(context.Background(), v, func(n, total int64) {
				if attempted || n != total {
					return
				}
				attempted = true
				swapped = renameStageFixture(t, path, detached)
				if swapped {
					writeSubstitute(t, path)
				}
			})
			if !attempted {
				t.Fatal("did not exercise verified cache callback")
			}
			if !swapped {
				if err != nil || result.Ref.SHA256 != v.Asset.SHA256 {
					t.Fatalf("OS blocked swap but ordinary install failed: %v", err)
				}
				assertNoStaging(t, s, &result.Ref)
				return
			}
			if !errors.Is(err, errStageOwnership) || result != (Installed{}) {
				t.Fatalf("detached root was used: %+v %v", result, err)
			}
			assertSubstitutePreserved(t, path)
			if _, err := os.Stat(filepath.Join(path, "versions")); component == "root" && !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("substituted root was populated: %v", err)
			}
			if component == "root" {
				detached = filepath.Join(detached, "versions")
			}
			entries, err := os.ReadDir(detached)
			if err != nil || len(entries) != 0 {
				t.Fatalf("staged into previously detached directory: %v %v", entries, err)
			}
		})
	}
}

func TestInstallStageOrPayloadSwapNeverCleansSubstitutedTree(t *testing.T) {
	v, good, _ := pinnedFixturePackage(t)
	for _, part := range []string{"stage", "payload"} {
		t.Run(part, func(t *testing.T) {
			s := stageFixture(t, v, good)
			var replaced, old string
			swapped := false
			s.beforePublish = func(stageName string) error {
				replaced = filepath.Join(s.dir, "versions", stageName)
				if part == "payload" {
					replaced = filepath.Join(replaced, "payload")
				}
				old = replaced + ".detached"
				swapped = renameStageFixture(t, replaced, old)
				if !swapped {
					return nil
				}
				writeSubstitute(t, replaced)
				return nil // the ordinary identity gate must refuse before rename
			}
			m, err := s.Install(context.Background(), v, nil)
			if !swapped {
				if err != nil {
					t.Fatalf("OS blocked substitution but install failed: %v", err)
				}
				assertNoStaging(t, s, &m.Ref)
				return
			}
			if !errors.Is(err, errStageOwnership) || m != (Installed{}) {
				t.Fatalf("replaced stage accepted: %+v %v", m, err)
			}
			assertSubstitutePreserved(t, replaced)
			if part == "stage" {
				old = filepath.Join(old, "payload")
			}
			raw, err := os.ReadFile(filepath.Join(old, "release-info"))
			if err != nil || string(raw) != "trusted" {
				t.Fatalf("detached original was touched: %q %v", raw, err)
			}
			name, _ := refName(InstallRef{v.Kernel, v.Asset.SHA256})
			if _, err := os.Stat(filepath.Join(s.dir, "versions", name)); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("substituted stage was published: %v", err)
			}
		})
	}
}

func TestInstallPostRenameSubstitutionIsUnknownNotDurabilityReceipt(t *testing.T) {
	v, good, _ := pinnedFixturePackage(t)
	s := stageFixture(t, v, good)
	name, _ := refName(InstallRef{v.Kernel, v.Asset.SHA256})
	var replaced, old string
	swapped := false
	s.commitSync = func(parent string) error {
		replaced = filepath.Join(parent, name)
		old = replaced + ".detached"
		swapped = renameStageFixture(t, replaced, old)
		if !swapped {
			return nil
		}
		writeSubstitute(t, replaced)
		return nil
	}
	result, err := s.Install(context.Background(), v, nil)
	if !swapped {
		if err != nil {
			t.Fatalf("OS blocked destination substitution but install failed: %v", err)
		}
		assertNoStaging(t, s, &result.Ref)
		return
	}
	if result != (Installed{}) || !errors.Is(err, ErrInstallPublicationUnconfirmed) || errors.Is(err, ErrDurabilityUncertain) {
		t.Fatalf("made a false published-generation receipt: %+v %v", result, err)
	}
	assertSubstitutePreserved(t, replaced)
	if raw, err := os.ReadFile(filepath.Join(old, "payload", "release-info")); err != nil || string(raw) != "trusted" {
		t.Fatalf("actual detached publication was touched: %q %v", raw, err)
	}
}

func TestInstallPinnedManifestTamperFailsBeforeRename(t *testing.T) {
	v, good, _ := pinnedFixturePackage(t)
	s := stageFixture(t, v, good)
	s.beforePublish = func(stage string) error {
		name := filepath.Join(s.dir, "versions", stage, "install.json")
		raw, err := os.ReadFile(name)
		if err != nil {
			return err
		}
		// Same inode and equal size; exact manifest content, not just directory
		// identity, must remain the receipt the installer actually authored.
		modified := strings.Replace(string(raw), v.Asset.SHA256, strings.Repeat("0", 64), 1)
		if modified == string(raw) || len(modified) != len(raw) {
			t.Fatal("fixture mutation incorrect")
		}
		return os.WriteFile(name, []byte(modified), 0600)
	}
	if m, err := s.Install(context.Background(), v, nil); m != (Installed{}) || !errors.Is(err, errStageOwnership) {
		t.Fatalf("changed manifest was published: %+v %v", m, err)
	}
	assertNoStaging(t, s, nil)
}

func TestInstallCleanupOnlyOwnedStageAndDoesNotTraverseSymlink(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires Windows developer mode or privilege")
	}
	v, good, _ := pinnedFixturePackage(t)
	s := stageFixture(t, v, good)
	outside := t.TempDir()
	writeSubstitute(t, outside)
	canceled := errors.New("fixture publication canceled")
	s.beforePublish = func(stage string) error {
		path := filepath.Join(s.dir, "versions", stage, "payload", "outside")
		// Deliberate malformed local staging link, not something the verified
		// extractor permits. Cleanup must remove the link itself, never target.
		if err := os.Symlink(outside, path); err != nil {
			return err
		}
		return canceled
	}
	if _, err := s.Install(context.Background(), v, nil); !errors.Is(err, canceled) {
		t.Fatal(err)
	}
	assertSubstitutePreserved(t, outside)
	assertNoStaging(t, s, nil)
}
