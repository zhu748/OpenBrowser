//go:build linux && amd64

package integration_test

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// A deliberately tighter test-only budget for this one known ~167MB archive.
// Never open newly added regular files, and never read real profile data.
const jammyTreeMaxEntries = 8192
const jammyTreeMaxBytes = int64(2 << 30)
const jammyTreeMaxFile = int64(1 << 30)
const jammyTreeMaxDetails = 64

var errJammyTreeSnapshot = errors.New("bounded Chromium payload diagnostic unavailable")

// Identical field order/types as the existing official tree digest records.
// The independent before snapshot must reproduce the already verified digest.
type jammyTreeRecord struct {
	Path, Kind, Digest string
	Size               int64
	Mode               uint32
}
type jammyTreeEntry struct {
	record   jammyTreeRecord
	info     os.FileInfo
	owner    [2]uint32
	hashRead bool
}
type jammyTreeSnapshot struct {
	root          *os.Root
	rootInfo      os.FileInfo
	entries       map[string]jammyTreeEntry
	digest        string
	executableDir string
	salt          [32]byte
}
type jammyTreeChange struct {
	AnonymousPathSHA256   string   `json:"anonymousPathSha256"`
	KnownPublicFile       string   `json:"knownPublicFile,omitempty"`
	InExecutableDirectory bool     `json:"inExecutableDirectory"`
	BeforeKind            string   `json:"beforeKind,omitempty"`
	AfterKind             string   `json:"afterKind,omitempty"`
	Changes               []string `json:"changes"`
}
type jammyTreeDiff struct {
	Status                      string            `json:"status"`
	RootIdentityConfirmed       bool              `json:"rootIdentityConfirmed"`
	RootModeChanged             bool              `json:"rootModeChanged"`
	RootOwnerChanged            bool              `json:"rootOwnerChanged"`
	RootMtimeChanged            bool              `json:"rootMtimeChanged"`
	BaselineDigest              string            `json:"baselineDigest"`
	BeforeEntries               int               `json:"beforeEntries"`
	AfterEntries                int               `json:"afterEntries"`
	Added                       int               `json:"added"`
	Removed                     int               `json:"removed"`
	KindChanged                 int               `json:"kindChanged"`
	ModeChanged                 int               `json:"modeChanged"`
	OwnerChanged                int               `json:"ownerChanged"`
	SizeChanged                 int               `json:"sizeChanged"`
	ExistingRegularBytesChanged int               `json:"existingRegularBytesChanged"`
	LinkTargetChanged           int               `json:"linkTargetChanged"`
	MtimeChanged                int               `json:"mtimeChanged"`
	InodeChanged                int               `json:"inodeChanged"`
	DirectoryInodeChanged       int               `json:"directoryInodeChanged"`
	AddedRegularContentsNotRead int               `json:"addedRegularContentsNotRead"`
	Details                     []jammyTreeChange `json:"details"`
	DetailsTruncated            bool              `json:"detailsTruncated"`
}

func jammyOwner(fi os.FileInfo) [2]uint32 {
	if st, ok := fi.Sys().(*syscall.Stat_t); ok {
		return [2]uint32{st.Uid, st.Gid}
	}
	return [2]uint32{^uint32(0), ^uint32(0)}
}
func jammyStable(a, b os.FileInfo) bool {
	return a != nil && b != nil && os.SameFile(a, b) && a.Mode() == b.Mode() && a.Size() == b.Size() && a.ModTime().Equal(b.ModTime()) && jammyOwner(a) == jammyOwner(b)
}
func jammyKind(fi os.FileInfo) string {
	switch {
	case fi.IsDir():
		return "dir"
	case fi.Mode().IsRegular():
		return "file"
	case fi.Mode()&os.ModeSymlink != 0:
		return "link"
	default:
		return "special"
	}
}

type jammyContextReader struct {
	ctx context.Context
	r   io.Reader
}

func (r jammyContextReader) Read(p []byte) (int, error) {
	if e := r.ctx.Err(); e != nil {
		return 0, e
	}
	return r.r.Read(p)
}

// Rooted, bounded lexical depth-first walk, no following symlink entries.
// For after snapshots hash only preexisting official files, never added
// contents or changed-kind entries. Directory and file stability are checked
// before/after reading; any uncertainty invalidates the entire difference.
func jammyReadTree(ctx context.Context, root *os.Root, baseline map[string]jammyTreeEntry) (map[string]jammyTreeEntry, string, error) {
	out := make(map[string]jammyTreeEntry)
	treeHash := sha256.New()
	encoder := json.NewEncoder(treeHash)
	var hashedBytes int64
	var pathsBytes int
	var walk func(string, int) error
	walk = func(name string, depth int) error {
		if ctx.Err() != nil || depth > 64 || len(out) >= jammyTreeMaxEntries || len(name) > 4096 || pathsBytes+len(name) > 4<<20 {
			return errJammyTreeSnapshot
		}
		fi, e := root.Lstat(name)
		if e != nil {
			return errJammyTreeSnapshot
		}
		kind := jammyKind(fi)
		if name != "." {
			pathsBytes += len(name)
			rec := jammyTreeRecord{Path: name, Kind: kind, Mode: uint32(fi.Mode().Perm())}
			item := jammyTreeEntry{record: rec, info: fi, owner: jammyOwner(fi)}
			previous, present := baseline[name]
			hashExisting := baseline == nil || (present && previous.record.Kind == kind)
			switch kind {
			case "file":
				rec.Size = fi.Size()
				if hashExisting {
					if rec.Size < 0 || rec.Size > jammyTreeMaxFile || rec.Size > jammyTreeMaxBytes-hashedBytes {
						return errJammyTreeSnapshot
					}
					// Avoid following a replaced symlink or blocking on a FIFO
					// inserted between the lstat and open.
					f, e := root.OpenFile(name, os.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK, 0)
					if e != nil {
						return errJammyTreeSnapshot
					}
					opened, e := f.Stat()
					if e != nil || !jammyStable(fi, opened) {
						_ = f.Close()
						return errJammyTreeSnapshot
					}
					h := sha256.New()
					n, e := io.Copy(h, jammyContextReader{ctx, io.LimitReader(f, rec.Size+1)})
					final, se := f.Stat()
					ce := f.Close()
					if e != nil || se != nil || ce != nil || n != rec.Size || !jammyStable(fi, final) {
						return errJammyTreeSnapshot
					}
					hashedBytes += n
					rec.Digest = hex.EncodeToString(h.Sum(nil))
					item.hashRead = true
				}
			case "link":
				if hashExisting {
					target, e := root.Readlink(name)
					if e != nil || len(target) > 4096 {
						return errJammyTreeSnapshot
					}
					rec.Digest = filepath.ToSlash(target)
					item.hashRead = true
				}
			case "special":
				if baseline == nil {
					return errJammyTreeSnapshot
				}
			}
			item.record = rec
			out[name] = item
			if baseline == nil {
				if e := encoder.Encode(rec); e != nil {
					return errJammyTreeSnapshot
				}
			}
		}
		if kind == "dir" {
			f, e := root.OpenFile(name, os.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_NONBLOCK, 0)
			if e != nil {
				return errJammyTreeSnapshot
			}
			actual, e := f.Stat()
			if e != nil || !jammyStable(fi, actual) {
				_ = f.Close()
				return errJammyTreeSnapshot
			}
			var children []os.DirEntry
			for {
				if ctx.Err() != nil {
					_ = f.Close()
					return errJammyTreeSnapshot
				}
				b, e := f.ReadDir(min(128, jammyTreeMaxEntries-len(out)-len(children)+1))
				if len(children)+len(b) > jammyTreeMaxEntries-len(out) {
					_ = f.Close()
					return errJammyTreeSnapshot
				}
				children = append(children, b...)
				if errors.Is(e, io.EOF) {
					break
				}
				if e != nil || len(b) == 0 {
					_ = f.Close()
					return errJammyTreeSnapshot
				}
			}
			actual, e = f.Stat()
			ce := f.Close()
			if e != nil || ce != nil || !jammyStable(fi, actual) {
				return errJammyTreeSnapshot
			}
			sort.Slice(children, func(i, j int) bool { return children[i].Name() < children[j].Name() })
			for _, child := range children {
				n := child.Name()
				if n == "" || n == "." || n == ".." || strings.ContainsRune(n, '/') {
					return errJammyTreeSnapshot
				}
				if e := walk(path.Join(name, n), depth+1); e != nil {
					return e
				}
			}
		}
		visible, e := root.Lstat(name)
		if e != nil || !jammyStable(fi, visible) {
			return errJammyTreeSnapshot
		}
		return nil
	}
	if e := walk(".", 0); e != nil {
		return nil, "", e
	}
	digest := ""
	if baseline == nil {
		digest = hex.EncodeToString(treeHash.Sum(nil))
	}
	return out, digest, nil
}

func openJammyTreeSnapshot(ctx context.Context, payload, exeRelDir, wantDigest string) (*jammyTreeSnapshot, error) {
	fi, e := os.Lstat(payload)
	if e != nil || !fi.IsDir() {
		return nil, errJammyTreeSnapshot
	}
	canonical, e := filepath.EvalSymlinks(payload)
	if e != nil || canonical != payload {
		return nil, errJammyTreeSnapshot
	}
	root, e := os.OpenRoot(payload)
	if e != nil {
		return nil, errJammyTreeSnapshot
	}
	fail := func() (*jammyTreeSnapshot, error) { _ = root.Close(); return nil, errJammyTreeSnapshot }
	actual, e := root.Stat(".")
	if e != nil || !jammyStable(fi, actual) {
		return fail()
	}
	entries, digest, e := jammyReadTree(ctx, root, nil)
	if e != nil || digest != wantDigest {
		return fail()
	}
	visible, e := os.Lstat(payload)
	if e != nil || !jammyStable(fi, visible) {
		return fail()
	}
	s := &jammyTreeSnapshot{root: root, rootInfo: fi, entries: entries, digest: digest, executableDir: exeRelDir}
	if _, e = rand.Read(s.salt[:]); e != nil {
		return fail()
	}
	return s, nil
}

// Public filename allowlist, only at the already verified executable's
// relative directory. Raw unknown filenames (even if added by the package)
// are never reported. The salt is secret, generated for this test and not
// persisted; path hashes are non-reversible within the bounded receipt.
func jammyKnownPublicName(exedir, name string) string {
	if path.Dir(name) != exedir {
		return ""
	}
	switch path.Base(name) {
	case "chrome", "chrome-sandbox", "chrome_crashpad_handler", "chrome_debug.log", "libEGL.so", "libGLESv2.so", "libvk_swiftshader.so":
		return path.Base(name)
	default:
		return ""
	}
}
func (s *jammyTreeSnapshot) diff(ctx context.Context, payload string) jammyTreeDiff {
	d := jammyTreeDiff{Status: "unverified", BaselineDigest: s.digest, BeforeEntries: len(s.entries), Details: []jammyTreeChange{}}
	visible, e := os.Lstat(payload)
	actual, re := s.root.Stat(".")
	if e != nil || re != nil || !visible.IsDir() || !os.SameFile(s.rootInfo, visible) || !os.SameFile(visible, actual) {
		d.Status = "payload_root_identity_unconfirmed"
		return d
	}
	d.RootIdentityConfirmed = true
	d.RootModeChanged = s.rootInfo.Mode() != visible.Mode()
	d.RootOwnerChanged = jammyOwner(s.rootInfo) != jammyOwner(visible)
	d.RootMtimeChanged = !s.rootInfo.ModTime().Equal(visible.ModTime())
	after, _, e := jammyReadTree(ctx, s.root, s.entries)
	final, fe := os.Lstat(payload)
	if e != nil || fe != nil || !jammyStable(visible, final) {
		d.Status = "payload_observation_unstable_or_bounded"
		return d
	}
	d.AfterEntries = len(after)
	union := make(map[string]bool, len(s.entries)+len(after))
	for name := range s.entries {
		union[name] = true
	}
	for name := range after {
		union[name] = true
	}
	names := make([]string, 0, len(union))
	for name := range union {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		before, b := s.entries[name]
		now, a := after[name]
		var changes []string
		add := func(category string, n *int) { *n++; changes = append(changes, category) }
		switch {
		case !b:
			add("added", &d.Added)
			if now.record.Kind == "file" {
				d.AddedRegularContentsNotRead++
			}
		case !a:
			add("removed", &d.Removed)
		default:
			if before.record.Kind != now.record.Kind {
				add("kind", &d.KindChanged)
			}
			if before.info.Mode() != now.info.Mode() {
				add("mode", &d.ModeChanged)
			}
			if before.owner != now.owner {
				add("owner", &d.OwnerChanged)
			}
			if before.record.Kind == "file" && now.record.Kind == "file" && before.record.Size != now.record.Size {
				add("size", &d.SizeChanged)
			}
			if before.record.Kind == "file" && now.record.Kind == "file" && now.hashRead && before.record.Digest != now.record.Digest {
				add("existing_regular_bytes", &d.ExistingRegularBytesChanged)
			}
			if before.record.Kind == "link" && now.record.Kind == "link" && now.hashRead && before.record.Digest != now.record.Digest {
				add("link_target", &d.LinkTargetChanged)
			}
			if !before.info.ModTime().Equal(now.info.ModTime()) {
				add("mtime", &d.MtimeChanged)
			}
			if !os.SameFile(before.info, now.info) {
				add("inode", &d.InodeChanged)
				if before.record.Kind == "dir" && now.record.Kind == "dir" {
					d.DirectoryInodeChanged++
				}
			}
		}
		if len(changes) == 0 {
			continue
		}
		if len(d.Details) >= jammyTreeMaxDetails {
			d.DetailsTruncated = true
			continue
		}
		h := sha256.New()
		h.Write(s.salt[:])
		h.Write([]byte(name))
		d.Details = append(d.Details, jammyTreeChange{hex.EncodeToString(h.Sum(nil)), jammyKnownPublicName(s.executableDir, name), path.Dir(name) == s.executableDir, before.record.Kind, now.record.Kind, changes})
	}
	d.Status = "observed"
	return d
}

func jammyTreeUnchanged(d jammyTreeDiff) bool {
	return d.Status == "observed" && d.RootIdentityConfirmed && !d.RootModeChanged && !d.RootOwnerChanged && !d.RootMtimeChanged &&
		d.BeforeEntries == d.AfterEntries && d.Added == 0 && d.Removed == 0 && d.KindChanged == 0 && d.ModeChanged == 0 && d.OwnerChanged == 0 &&
		d.SizeChanged == 0 && d.ExistingRegularBytesChanged == 0 && d.LinkTargetChanged == 0 && d.MtimeChanged == 0 && d.InodeChanged == 0 &&
		d.DirectoryInodeChanged == 0 && d.AddedRegularContentsNotRead == 0 && len(d.Details) == 0 && !d.DetailsTruncated
}
func TestChromiumJammyReadonlyTreeDifference(t *testing.T) {
	ctx := context.Background()
	p := t.TempDir()
	for name, body := range map[string]string{"chrome": "AAAA", "known-removed": "remove", "known-permission": "perm", "known-mtime": "mtime"} {
		if e := os.WriteFile(filepath.Join(p, name), []byte(body), 0600); e != nil {
			t.Fatal(e)
		}
	}
	if e := os.Symlink("chrome", filepath.Join(p, "public-link")); e != nil {
		t.Fatal(e)
	}
	r, e := os.OpenRoot(p)
	if e != nil {
		t.Fatal(e)
	}
	_, digest, e := jammyReadTree(ctx, r, nil)
	r.Close()
	if e != nil {
		t.Fatal(e)
	}
	s, e := openJammyTreeSnapshot(ctx, p, ".", digest)
	if e != nil {
		t.Fatal(e)
	}
	defer s.root.Close()
	if d := s.diff(ctx, p); !jammyTreeUnchanged(d) {
		t.Fatal("initial readonly tree not unchanged")
	}
	if e := os.WriteFile(filepath.Join(p, "chrome"), []byte("BBBB"), 0600); e != nil {
		t.Fatal(e)
	}
	if e := os.Remove(filepath.Join(p, "known-removed")); e != nil {
		t.Fatal(e)
	}
	if e := os.Chmod(filepath.Join(p, "known-permission"), 0700); e != nil {
		t.Fatal(e)
	}
	if e := os.Chtimes(filepath.Join(p, "known-mtime"), time.Unix(123, 0), time.Unix(123, 0)); e != nil {
		t.Fatal(e)
	}
	if e := os.Remove(filepath.Join(p, "public-link")); e != nil {
		t.Fatal(e)
	}
	if e := os.Symlink("known-mtime", filepath.Join(p, "public-link")); e != nil {
		t.Fatal(e)
	}
	if e := os.WriteFile(filepath.Join(p, "chrome_debug.log"), []byte("private fixture content"), 0600); e != nil {
		t.Fatal(e)
	}
	if e := os.WriteFile(filepath.Join(p, "private-fixture-name"), []byte("private fixture content"), 0000); e != nil {
		t.Fatal(e)
	}
	// Added special entries are metadata only; opening this pipe would block.
	if e := unix.Mkfifo(filepath.Join(p, "private-fixture-fifo"), 0600); e != nil {
		t.Fatal(e)
	}
	d := s.diff(ctx, p)
	if d.Status != "observed" || !d.RootIdentityConfirmed || d.Added != 3 || d.AddedRegularContentsNotRead != 2 || d.Removed != 1 || d.ExistingRegularBytesChanged != 1 || d.ModeChanged != 1 || d.LinkTargetChanged != 1 || d.MtimeChanged < 1 {
		t.Fatal("read-only diff counts wrong")
	}
	raw, e := json.Marshal(d)
	if e != nil {
		t.Fatal(e)
	}
	if strings.Contains(string(raw), "private fixture content") || strings.Contains(string(raw), "private-fixture-name") || strings.Contains(string(raw), "private-fixture-fifo") || strings.Contains(string(raw), p) || !strings.Contains(string(raw), "chrome_debug.log") {
		t.Fatal("difference leaked nonallowlisted data")
	}
	// Changed root must not read a different tree with the same pathname.
	replaced := p + "-replacement"
	if e := os.Rename(p, replaced); e != nil {
		t.Fatal(e)
	}
	defer os.RemoveAll(replaced)
	if e := os.Mkdir(p, 0700); e != nil {
		t.Fatal(e)
	}
	if d := s.diff(ctx, p); d.RootIdentityConfirmed || d.Status != "payload_root_identity_unconfirmed" {
		t.Fatal("accepted replaced payload root")
	}
}

func TestChromiumJammyReadonlyTreeDigestCanonical(t *testing.T) {
	p := t.TempDir()
	if e := os.Mkdir(filepath.Join(p, "a"), 0700); e != nil {
		t.Fatal(e)
	}
	if e := os.WriteFile(filepath.Join(p, "a", "payload"), []byte("abc"), 0600); e != nil {
		t.Fatal(e)
	}
	if e := os.Symlink("a/payload", filepath.Join(p, "b")); e != nil {
		t.Fatal(e)
	}
	r, e := os.OpenRoot(p)
	if e != nil {
		t.Fatal(e)
	}
	defer r.Close()
	_, got, e := jammyReadTree(context.Background(), r, nil)
	if e != nil {
		t.Fatal(e)
	}
	// Match the existing production JSON tree record order, contents and newline exactly.
	const records = "{\"Path\":\"a\",\"Kind\":\"dir\",\"Digest\":\"\",\"Size\":0,\"Mode\":448}\n" +
		"{\"Path\":\"a/payload\",\"Kind\":\"file\",\"Digest\":\"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad\",\"Size\":3,\"Mode\":384}\n" +
		"{\"Path\":\"b\",\"Kind\":\"link\",\"Digest\":\"a/payload\",\"Size\":0,\"Mode\":511}\n"
	expected := sha256.Sum256([]byte(records))
	if got != hex.EncodeToString(expected[:]) {
		t.Fatal("canonical independent payload digest changed")
	}
	if s, e := openJammyTreeSnapshot(context.Background(), p, ".", strings.Repeat("0", 64)); e == nil {
		s.root.Close()
		t.Fatal("accepted incorrect baseline digest")
	}
}
