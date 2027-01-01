package kernels

import (
	"bytes"
	"context"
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

func TestCompletePriorPartialFlushBeforePublication(t *testing.T) {
	body := []byte("complete prior transfer")
	v := downloadVersion(body)
	c := newTestCache(t, func(*http.Request) (*http.Response, error) {
		t.Fatal("full-sized partial must not be downloaded again")
		return nil, errors.New("unexpected transport")
	})
	part := filepath.Join(c.dir, v.Asset.SHA256+".part")
	final := filepath.Join(c.dir, v.Asset.SHA256+".archive")
	if err := os.WriteFile(part, body, 0600); err != nil {
		t.Fatal(err)
	}
	failure := errors.New("synthetic disk flush/quota failure")
	calls := 0
	c.syncArchive = func(f *os.File) error {
		calls++
		opened := make([]byte, len(body))
		if _, err := f.ReadAt(opened, 0); err != nil || !bytes.Equal(opened, body) {
			t.Fatalf("flush must target the exact verified descriptor: %v", err)
		}
		if _, err := os.Stat(final); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("published before the file flush: %v", err)
		}
		if calls == 1 {
			return failure
		}
		return f.Sync()
	}
	if _, err := c.Fetch(context.Background(), v, nil); !errors.Is(err, failure) {
		t.Fatalf("skipped the required flush: %v", err)
	}
	if _, err := os.Stat(final); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("failed flush published an archive: %v", err)
	}
	if got, err := os.ReadFile(part); err != nil || !bytes.Equal(got, body) {
		t.Fatalf("failed flush should preserve complete retryable partial: %v", err)
	}
	if got, err := c.Fetch(context.Background(), v, nil); err != nil || got != final || calls != 2 {
		t.Fatalf("retry failed: %q %v, flushes=%d", got, err, calls)
	}
	if _, err := os.Stat(part); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("partial remained after publication: %v", err)
	}
}

func TestCachePartReplacementBeforeRenameIsNotPublished(t *testing.T) {
	body := []byte("right")
	v := downloadVersion(body)
	c := newTestCache(t, func(*http.Request) (*http.Response, error) { return resp(200, body), nil })
	part := filepath.Join(c.dir, v.Asset.SHA256+".part")
	final := filepath.Join(c.dir, v.Asset.SHA256+".archive")
	c.syncArchive = func(f *os.File) error {
		if err := f.Sync(); err != nil {
			return err
		}
		// Even though this descriptor remains open, the cache pathname now
		// names a different same-length file. Never publish it as this digest.
		if err := os.Rename(part, part+".retired"); err != nil {
			return err
		}
		return os.WriteFile(part, []byte("wrong"), 0600)
	}
	if _, err := c.Fetch(context.Background(), v, nil); !errors.Is(err, ErrIntegrity) {
		t.Fatalf("replaced .part was not detected: %v", err)
	}
	if _, err := os.Stat(final); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unverified .part published: %v", err)
	}
	// An explicit retry discards the wrong complete partial. A later retry
	// downloads afresh and verifies the correct bytes; no hidden retry loop.
	c.syncArchive = (*os.File).Sync
	if _, err := c.Fetch(context.Background(), v, nil); !errors.Is(err, ErrIntegrity) {
		t.Fatalf("corrupt complete partial accepted: %v", err)
	}
	if got, err := c.Fetch(context.Background(), v, nil); err != nil || got != final {
		t.Fatalf("verified retry failed: %s %v", got, err)
	}
}

func pinnedFixturePackage(t *testing.T) (Version, []byte, []byte) {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	// Existing harmless Go test executable only provides a real native binary
	// descriptor to the store; nothing in these fixtures is ever launched.
	binary, err := os.ReadFile(exe)
	if err != nil {
		t.Fatal(err)
	}
	entry := "bin/camoucat-bin"
	switch runtime.GOOS {
	case "windows":
		entry += ".exe"
	case "darwin":
		entry = "Camoucat.app/Contents/MacOS/camoucat-bin"
	}
	good := zipBytes(t, zipEntry{entry, binary, 0755}, zipEntry{"release-info", []byte("trusted"), 0644})
	wrong := zipBytes(t, zipEntry{entry, binary, 0755}, zipEntry{"release-info", []byte("changed"), 0644})
	if len(good) != len(wrong) || bytes.Equal(good, wrong) {
		t.Fatal("fixture must be two different valid ZIPs of identical length")
	}
	v, _ := nativePackage(t, "v159.0-beta.54", good)
	return v, good, wrong
}

func assertNoStaging(t *testing.T, s *Store, expected *InstallRef) {
	t.Helper()
	entries, err := os.ReadDir(filepath.Join(s.dir, "versions"))
	if err != nil {
		t.Fatal(err)
	}
	if expected == nil {
		if len(entries) != 0 {
			t.Fatalf("failed install left a generation or staging directory: %v", entries)
		}
		return
	}
	name, err := refName(*expected)
	if err != nil || len(entries) != 1 || entries[0].Name() != name {
		t.Fatalf("unexpected published entries: %v (%v)", entries, err)
	}
	published := filepath.Join(s.dir, "versions", name)
	children, err := os.ReadDir(published)
	if err != nil || len(children) != 2 || children[0].Name() != "install.json" || children[1].Name() != "payload" {
		t.Fatalf("unexpected scratch or payload entries at generation root: %v, %v", children, err)
	}
	raw, err := os.ReadFile(filepath.Join(published, "payload", "release-info"))
	if err != nil || string(raw) != "trusted" {
		t.Fatalf("published content not from the verified source: %q %v", raw, err)
	}
}

func TestInstalledArchiveBytesPinnedAgainstCacheReplacement(t *testing.T) {
	v, good, wrong := pinnedFixturePackage(t)
	for _, seed := range []bool{true, false} {
		t.Run(fmt.Sprintf("cache-hit-%t", seed), func(t *testing.T) {
			calls := 0
			c := newTestCache(t, func(*http.Request) (*http.Response, error) { calls++; return resp(200, good), nil })
			final := filepath.Join(c.dir, v.Asset.SHA256+".archive")
			if seed {
				if err := os.WriteFile(final, good, 0600); err != nil {
					t.Fatal(err)
				}
			}
			s, err := NewStore(t.TempDir(), c)
			if err != nil {
				t.Fatal(err)
			}
			replaced := false
			installed, err := s.Install(context.Background(), v, func(n, total int64) {
				if replaced || n != total {
					return
				}
				if _, err := os.Stat(final); errors.Is(err, os.ErrNotExist) {
					return // A download notification before cache publication.
				} else if err != nil {
					t.Fatal(err)
				}
				if err := os.Rename(final, final+".retired"); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(final, wrong, 0600); err != nil {
					t.Fatal(err)
				}
				replaced = true
			})
			// We may safely finish using the already verified pinned source even
			// though the cache *name* now points at a different valid archive.
			if err != nil || !replaced {
				t.Fatalf("install did not consume the exact verified descriptor: %v (replacement=%t)", err, replaced)
			}
			wantCalls := 1
			if seed {
				wantCalls = 0
			}
			if calls != wantCalls || installed.Ref.SHA256 != v.Asset.SHA256 {
				t.Fatal(calls, installed.Ref)
			}
			assertNoStaging(t, s, &installed.Ref)
			if _, err := s.Verify(context.Background(), installed.Ref); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestInstalledArchiveFailsClosedWhenPinnedCacheBytesChange(t *testing.T) {
	v, good, wrong := pinnedFixturePackage(t)
	calls := 0
	c := newTestCache(t, func(*http.Request) (*http.Response, error) { calls++; return resp(200, good), nil })
	final := filepath.Join(c.dir, v.Asset.SHA256+".archive")
	if err := os.WriteFile(final, good, 0600); err != nil {
		t.Fatal(err)
	}
	s, err := NewStore(t.TempDir(), c)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Install(context.Background(), v, func(n, total int64) {
		// A same-inode, equal-length write after cache verification. We
		// must hash exactly the copied bytes, not trust descriptor identity.
		if n == total {
			if err := os.WriteFile(final, wrong, 0600); err != nil {
				t.Fatal(err)
			}
		}
	}); !errors.Is(err, ErrIntegrity) {
		t.Fatalf("changed source content accepted: %v", err)
	}
	if calls != 0 {
		t.Fatal("unexpected automatic transport request")
	}
	assertNoStaging(t, s, nil)
	// A new explicit invocation observes the corrupt cache, fetches the
	// official fixture again, and safely installs a matching generation.
	installed, err := s.Install(context.Background(), v, nil)
	if err != nil || calls != 1 {
		t.Fatalf("explicit retry failed: %v (downloads=%d)", err, calls)
	}
	assertNoStaging(t, s, &installed.Ref)
}

type cancelAfterArchiveReads struct {
	context.Context
	cancel context.CancelFunc
	calls  int
}

func (c *cancelAfterArchiveReads) Err() error {
	c.calls++
	if c.calls >= 3 {
		c.cancel()
	}
	return c.Context.Err()
}

func TestArchiveSnapshotCancellationAndPostExtractionVerification(t *testing.T) {
	body := bytes.Repeat([]byte("scratch fixture"), 10000)
	v := downloadVersion(body)
	sourceName := filepath.Join(t.TempDir(), "source")
	if err := os.WriteFile(sourceName, body, 0600); err != nil {
		t.Fatal(err)
	}
	source, err := os.OpenFile(sourceName, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer source.Close()
	stageName := t.TempDir()
	stage, err := os.OpenRoot(stageName)
	if err != nil {
		t.Fatal(err)
	}
	defer stage.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	canceled := &cancelAfterArchiveReads{Context: ctx, cancel: cancel}
	if snap, err := snapshotArchive(canceled, stage, source, v.Asset); !errors.Is(err, context.Canceled) || snap != nil {
		t.Fatalf("copy ignored mid-stream cancellation: %v", err)
	}
	if entries, err := os.ReadDir(stageName); err != nil || len(entries) != 0 {
		t.Fatalf("canceled snapshot left temporary bytes: %v (%v)", entries, err)
	}
	ctx = context.Background()
	snap, err := snapshotArchive(ctx, stage, source, v.Asset)
	if err != nil {
		t.Fatal(err)
	}
	// The snapshot stays correct after mutating the original cache object.
	if _, err := source.WriteAt([]byte("other"), 0); err != nil {
		t.Fatal(err)
	}
	if err := verifyArchiveFile(ctx, snap, v.Asset); err != nil {
		t.Fatal("descriptor was not a private snapshot", err)
	}
	data, err := io.ReadAll(io.NewSectionReader(snap, 0, v.Asset.Size))
	if err != nil || !bytes.Equal(data, body) {
		t.Fatal("copied bytes were not independent", err)
	}
	// A deliberate test-only mutation of the otherwise private snapshot
	// demonstrates that the same post-extraction hash detects corruption.
	if _, err := snap.WriteAt([]byte("other"), 0); err != nil {
		t.Fatal(err)
	}
	if err := verifyArchiveFile(ctx, snap, v.Asset); !errors.Is(err, ErrIntegrity) {
		t.Fatalf("post-extraction verification accepted altered scratch: %v", err)
	}
	if err := snap.Close(); err != nil {
		t.Fatal(err)
	}
	if entries, err := os.ReadDir(stageName); err != nil || len(entries) != 0 {
		t.Fatalf("closed snapshot left temporary bytes: %v (%v)", entries, err)
	}
}

func TestArchiveSnapshotRejectsOutOfBoundSizeAndDoesNotOverwrite(t *testing.T) {
	sourceName := filepath.Join(t.TempDir(), "source")
	body := []byte("snapshot")
	if err := os.WriteFile(sourceName, body, 0600); err != nil {
		t.Fatal(err)
	}
	source, err := os.Open(sourceName)
	if err != nil {
		t.Fatal(err)
	}
	defer source.Close()
	stage, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer stage.Close()
	a := downloadVersion(body).Asset
	bad := a
	bad.Size = maxAssetBytes + 1
	if _, err := snapshotArchive(context.Background(), stage, source, bad); !errors.Is(err, ErrIntegrity) {
		t.Fatalf("scratch allocation exceeded declared hard limit: %v", err)
	}
	if err := stage.WriteFile(archiveSnapshotName, []byte("preexisting"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := snapshotArchive(context.Background(), stage, source, a); !errors.Is(err, os.ErrExist) {
		t.Fatalf("scratch overwrote a preexisting entry: %v", err)
	}
	got, err := stage.ReadFile(archiveSnapshotName)
	if err != nil || strings.TrimSpace(string(got)) != "preexisting" {
		t.Fatalf("preexisting scratch entry was modified: %q %v", got, err)
	}
}
