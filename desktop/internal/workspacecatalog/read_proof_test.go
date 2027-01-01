package workspacecatalog

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestWorkspaceStreamingProofExactDigestWithoutRetainedBody(t *testing.T) {
	dir := privateFixture(t)
	c := mustOpen(t, dir)
	if _, e := c.SetTagsContext(context.Background(), idA, 0, []string{"proof"}); e != nil {
		t.Fatal(e)
	}
	body, retained, e := c.disk.readProof(stateName, true)
	if e != nil {
		t.Fatal(e)
	}
	defer retained.release()
	none, streamed, e := c.disk.readProof(stateName, false)
	if e != nil {
		t.Fatal(e)
	}
	defer streamed.release()
	if none != nil || !bytes.Equal(body, fixtureBytes(t, dir)) || !streamed.matches(retained) || !streamed.matches(c.disk.proof) || streamed.digest != sha256.Sum256(body) {
		t.Fatal("streaming proof differs from retained exact bytes")
	}
	if none, e = c.checkedState(false); e != nil || none != nil {
		t.Fatal("proof-only state retained body", e)
	}
	if again, e := c.state(); e != nil || !bytes.Equal(again, body) {
		t.Fatal("transaction bytes not retained exactly", e)
	}
}

func TestWorkspaceStreamingReadRefusesLiveStateAndLayoutChanges(t *testing.T) {
	for _, change := range []string{"same-size-timestamp", "same-bytes-new-identity", "sidecar", "hardlink", "lock-identity", "root-identity", "mode"} {
		t.Run(change, func(t *testing.T) {
			dir := privateFixture(t)
			c := mustOpen(t, dir)
			if _, e := c.SetTagsContext(context.Background(), idA, 0, []string{"retained"}); e != nil {
				t.Fatal(e)
			}
			path := filepath.Join(dir, stateName)
			body := fixtureBytes(t, dir)
			switch change {
			case "same-size-timestamp":
				before, e := c.disk.proof.file.Stat()
				if e != nil {
					t.Fatal(e)
				}
				f, e := c.disk.root.OpenFile(stateName, os.O_WRONLY, 0)
				if e != nil {
					t.Fatal(e)
				}
				_, e = f.WriteAt([]byte{body[len(body)-1] ^ 1}, int64(len(body)-1))
				closeErr := f.Close()
				if e != nil || closeErr != nil {
					t.Fatal(e, closeErr)
				}
				if e = os.Chtimes(path, before.ModTime(), before.ModTime()); e != nil {
					t.Fatal(e)
				}
				after, e := c.disk.proof.file.Stat()
				if e != nil || !os.SameFile(before, after) || before.Size() != after.Size() || !before.ModTime().Equal(after.ModTime()) {
					t.Fatal("fixture did not hold identity, size and mtime constant", e)
				}
			case "same-bytes-new-identity":
				displaced := filepath.Join(filepath.Dir(dir), "original")
				if e := c.disk.root.Rename(stateName, "displaced"); e != nil {
					t.Fatal(e)
				}
				if e := os.Rename(filepath.Join(dir, "displaced"), displaced); e != nil {
					t.Fatal(e)
				}
				if e := os.WriteFile(path, body, 0600); e != nil {
					t.Fatal(e)
				}
			case "sidecar":
				if e := os.WriteFile(filepath.Join(dir, stateName+"-wal"), []byte("unknown synthetic"), 0600); e != nil {
					t.Fatal(e)
				}
			case "hardlink":
				if e := os.Link(path, filepath.Join(filepath.Dir(dir), "alias")); e != nil {
					t.Fatal(e)
				}
			case "lock-identity":
				if e := c.disk.root.Rename(lockName, "old-lock"); e != nil {
					t.Fatal(e)
				}
				if e := os.Rename(filepath.Join(dir, "old-lock"), filepath.Join(filepath.Dir(dir), "old-lock")); e != nil {
					t.Fatal(e)
				}
				if e := os.WriteFile(filepath.Join(dir, lockName), nil, 0600); e != nil {
					t.Fatal(e)
				}
			case "root-identity":
				// Some Windows configurations deny renaming a directory
				// whose private data and lock handles remain open. This
				// is an OS refusal, not an application rejection of a
				// replacement that did not occur. Verify both cases.
				beforeRoot, e := c.disk.root.Stat(".")
				if e != nil {
					t.Fatal(e)
				}
				beforeState, e := c.disk.proof.file.Stat()
				if e != nil {
					t.Fatal(e)
				}
				beforeLock, e := c.disk.lock.Stat()
				if e != nil {
					t.Fatal(e)
				}
				displaced := dir + "-old"
				if _, e := os.Lstat(displaced); !errors.Is(e, os.ErrNotExist) {
					t.Fatal("unexpected existing displacement target", e)
				}
				if e := os.Rename(dir, displaced); e != nil {
					if !expectedOpenWorkspaceRenameDenied(e, dir, displaced) {
						t.Fatal("unexpected native rename error", e)
					}
					assertBlockedWorkspaceRenamePreservesState(t, c, dir, displaced, body, beforeRoot, beforeState, beforeLock)
					t.Log("Windows native ERROR_ACCESS_DENIED blocked root replacement; original root/state/lock identities and bytes retained, original row read successfully")
					return
				}
				// Actually create a plausible replacement with the same
				// exact file bytes and layout, not just a missing file.
				// The prior opened directory remains displaced.
				if e := os.Mkdir(dir, 0700); e != nil {
					t.Fatal(e)
				}
				if e := os.WriteFile(filepath.Join(dir, stateName), body, 0600); e != nil {
					t.Fatal(e)
				}
				if e := os.WriteFile(filepath.Join(dir, lockName), nil, 0600); e != nil {
					t.Fatal(e)
				}
				replacement, e := c.disk.parent.Lstat(filepath.Base(dir))
				if e != nil || os.SameFile(replacement, beforeRoot) {
					t.Fatal("fixture did not replace root", e)
				}
				old, e := c.disk.parent.Lstat(filepath.Base(displaced))
				if e != nil || !os.SameFile(old, beforeRoot) || !bytes.Equal(body, fixtureBytes(t, displaced)) {
					t.Fatal("original directory not preserved after fixture rename", e)
				}
				t.Log("native fixture actually replaced root with identical state bytes and layout; checking read refusal")
			case "mode":
				if runtime.GOOS == "windows" {
					t.Skip("Unix-mode fixture")
				}
				if e := os.Chmod(path, 0644); e != nil {
					t.Fatal(e)
				}
			}
			if rows, e := c.Read([]string{idA}); !errors.Is(e, ErrCorrupt) || rows != nil {
				t.Fatal("streamed read exposed stale entries", rows, e)
			}
			// No-op/empty Read must still verify rather than bypass bytes.
			if rows, e := c.Read(nil); !errors.Is(e, ErrCorrupt) || rows != nil {
				t.Fatal("empty request bypassed proof", rows, e)
			}
			if body, e := c.state(); !errors.Is(e, ErrCorrupt) || body != nil {
				t.Fatal("retained proof behaved differently", e)
			}
		})
	}
}

func TestWorkspaceStreamingStageProofRejectsSameSizeTamper(t *testing.T) {
	dir := privateFixture(t)
	c := mustOpen(t, dir)
	original := fixtureBytes(t, dir)
	var stageName string
	c.disk.hooks.beforePublish = func(d *diskState, stage string) {
		stageName = stage
		path := filepath.Join(dir, stage)
		body, e := os.ReadFile(path)
		if e != nil {
			t.Fatal(e)
		}
		info, e := d.root.Lstat(stage)
		if e != nil {
			t.Fatal(e)
		}
		body[len(body)-1] ^= 1
		f, e := d.root.OpenFile(stage, os.O_WRONLY, 0)
		if e != nil {
			t.Fatal(e)
		}
		_, e = f.WriteAt(body[len(body)-1:], int64(len(body)-1))
		closeErr := f.Close()
		if e != nil || closeErr != nil {
			t.Fatal(e, closeErr)
		}
		if e := os.Chtimes(path, info.ModTime(), info.ModTime()); e != nil {
			t.Fatal(e)
		}
	}
	if entry, e := c.SetTagsContext(context.Background(), idA, 0, []string{"not published"}); !errors.Is(e, ErrCorrupt) || entry.TagRevision != 0 {
		t.Fatal("tampered stage published", entry, e)
	}
	if stageName == "" || !bytes.Equal(original, fixtureBytes(t, dir)) {
		t.Fatal("authoritative image changed")
	}
	if _, e := os.Lstat(filepath.Join(dir, stageName)); e != nil {
		t.Fatal("tampered unknown stage was removed", e)
	}
	if rows, e := c.Read([]string{idA}); !errors.Is(e, ErrCorrupt) || rows != nil {
		t.Fatal("unknown leftover stage silently ignored", rows, e)
	}
}

// A denied native rename must leave the visible names and held handles
// referring to the exact original objects, with no displaced directory.
// Check both read paths and the actual seeded row; no skip or mutation retry.
func assertBlockedWorkspaceRenamePreservesState(t *testing.T, c *Catalog, dir, displaced string, body []byte, beforeRoot, beforeState, beforeLock os.FileInfo) {
	t.Helper()
	visible, e := c.disk.parent.Lstat(filepath.Base(dir))
	if e != nil || !ordinaryDir(visible) || !os.SameFile(visible, beforeRoot) {
		t.Fatal("denied rename changed visible root identity", e)
	}
	held, e := c.disk.root.Stat(".")
	if e != nil || !os.SameFile(held, beforeRoot) {
		t.Fatal("denied rename changed held root identity", e)
	}
	if _, e := os.Lstat(displaced); !errors.Is(e, os.ErrNotExist) {
		t.Fatal("denied rename created displaced directory", e)
	}
	for _, check := range []struct {
		name  string
		prior os.FileInfo
		held  *os.File
	}{{stateName, beforeState, c.disk.proof.file}, {lockName, beforeLock, c.disk.lock}} {
		named, e := c.disk.root.Lstat(check.name)
		if e != nil || !os.SameFile(named, check.prior) {
			t.Fatal("denied rename changed visible state or lock identity", e)
		}
		actual, e := check.held.Stat()
		if e != nil || !os.SameFile(actual, check.prior) || actual.Size() != check.prior.Size() || !actual.ModTime().Equal(check.prior.ModTime()) {
			t.Fatal("denied rename changed held state or lock metadata", e)
		}
	}
	if !bytes.Equal(body, fixtureBytes(t, dir)) {
		t.Fatal("denied rename changed original database bytes")
	}
	rows, e := c.Read([]string{idA})
	if e != nil || len(rows) != 1 || rows[idA].TagRevision != 1 || len(rows[idA].Tags) != 1 || rows[idA].Tags[0] != "retained" || rows[idA].LastOpenedUTC != "" {
		t.Fatal("denied rename lost original admitted row", rows, e)
	}
	if rows, e := c.Read(nil); e != nil || rows == nil || len(rows) != 0 {
		t.Fatal("empty read of still-valid original state failed", e)
	}
	if original, e := c.state(); e != nil || !bytes.Equal(body, original) {
		t.Fatal("denied rename lost original exact transaction bytes", e)
	}
}

// Exercise the unchanged-state proof itself on every platform, without
// claiming that the OS blocked a rename. The root-identity case above is
// responsible for the real native operation and exact error classification.
func TestWorkspaceBlockedRenameStateEvidence(t *testing.T) {
	dir := privateFixture(t)
	c := mustOpen(t, dir)
	if _, e := c.SetTagsContext(context.Background(), idA, 0, []string{"retained"}); e != nil {
		t.Fatal(e)
	}
	root, e := c.disk.root.Stat(".")
	if e != nil {
		t.Fatal(e)
	}
	state, e := c.disk.proof.file.Stat()
	if e != nil {
		t.Fatal(e)
	}
	lock, e := c.disk.lock.Stat()
	if e != nil {
		t.Fatal(e)
	}
	assertBlockedWorkspaceRenamePreservesState(t, c, dir, dir+"-old", fixtureBytes(t, dir), root, state, lock)
}
