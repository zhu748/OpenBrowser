package legacymigration

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestStageBrowserDataDirPreservesFilesAndIsolatesFamilies(t *testing.T) {
	base := t.TempDir()
	chromSrc := filepath.Join(base, "chrom-src")
	if err := os.MkdirAll(filepath.Join(chromSrc, "Default", "Network"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(chromSrc, "Local State"), []byte(`{"browser":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(chromSrc, "Default", "Network", "Cookies"), []byte("sqlite-cookie-bytes"), 0o600); err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" {
		if err := os.Symlink("old-host-99999", filepath.Join(chromSrc, "SingletonLock")); err != nil {
			t.Fatal(err)
		}
	}
	chromDst := filepath.Join(base, "chrom-dst")
	if _, err := StageBrowserDataDir(context.Background(), chromSrc, chromDst, "chromium", false); !errors.Is(err, ErrOfflineRequired) {
		t.Fatalf("must require offline confirmation, got %v", err)
	}
	if _, err := StageBrowserDataDir(context.Background(), chromSrc, chromDst, "firefox", true); !errors.Is(err, ErrFamilyMismatch) {
		t.Fatalf("must refuse mixing chromium data into firefox, got %v", err)
	}
	if _, err := StageBrowserDataDir(context.Background(), chromSrc, filepath.Join(chromSrc, "nested"), "chromium", true); !errors.Is(err, ErrDestination) {
		t.Fatalf("must refuse overlapping destination, got %v", err)
	}
	m, err := StageBrowserDataDir(context.Background(), chromSrc, chromDst, "chromium", true)
	if err != nil {
		t.Fatal(err)
	}
	if m.Family != "chromium" || m.FileCount != 2 || len(m.Files["Default/Network/Cookies"]) != 64 {
		t.Fatalf("unexpected manifest: %+v", m)
	}
	if runtime.GOOS != "windows" && (len(m.Skipped) != 1 || m.Skipped[0] != "SingletonLock") {
		t.Fatalf("expected SingletonLock skipped, got %+v", m.Skipped)
	}
	got, err := os.ReadFile(filepath.Join(chromDst, "Default", "Network", "Cookies"))
	if err != nil || string(got) != "sqlite-cookie-bytes" {
		t.Fatalf("cookie file mismatch: %v %q", err, got)
	}
	if _, err := StageBrowserDataDir(context.Background(), chromSrc, chromDst, "chromium", true); !errors.Is(err, ErrDestinationExists) {
		t.Fatalf("must refuse overwriting existing destination, got %v", err)
	}

	// Non-lock symlinks are refused without leaving a destination directory.
	if runtime.GOOS != "windows" {
		badSrc := filepath.Join(base, "bad-src")
		if err := os.MkdirAll(badSrc, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink("/etc/hosts", filepath.Join(badSrc, "escape")); err != nil {
			t.Fatal(err)
		}
		badDst := filepath.Join(base, "bad-dst")
		if _, err := StageBrowserDataDir(context.Background(), badSrc, badDst, "chromium", true); !errors.Is(err, ErrUnsafeDataEntry) {
			t.Fatalf("unsafe symlink accepted: %v", err)
		}
		if _, err := os.Lstat(badDst); !errors.Is(err, os.ErrNotExist) {
			t.Fatal("failed copy left destination behind")
		}
	}

	// Firefox directory copies cleanly and refuses chromium family.
	ffSrc := filepath.Join(base, "ff-src")
	if err := os.MkdirAll(ffSrc, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ffSrc, "cookies.sqlite"), []byte("ff-cookies"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := StageBrowserDataDir(context.Background(), ffSrc, filepath.Join(base, "ff-bad"), "chromium", true); !errors.Is(err, ErrFamilyMismatch) {
		t.Fatalf("firefox data accepted as chromium: %v", err)
	}
	ffDst := filepath.Join(base, "ff-dst")
	if fm, err := StageBrowserDataDir(context.Background(), ffSrc, ffDst, "firefox", true); err != nil || fm.FileCount != 1 {
		t.Fatalf("firefox copy failed: %+v %v", fm, err)
	}
}
