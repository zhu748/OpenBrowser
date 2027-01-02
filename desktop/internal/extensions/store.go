// Package extensions owns the preview's inert local extension inventory.
// It accepts explicitly selected trusted backend paths and never installs,
// runs, assigns, downloads or grants permissions to any extension.
package extensions

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"sync"
	"time"
)

var (
	ErrUnsupportedFormat = errors.New("unsupported extension package format; use a local directory, plain ZIP or XPI")
	ErrUnsafePackage     = errors.New("extension package contains an unsafe or ambiguous entry")
	ErrPackageLimit      = errors.New("extension package or inventory exceeds supported limits")
	ErrInvalidManifest   = errors.New("invalid or unsupported extension manifest")
	ErrInvalidCandidate  = errors.New("extension import candidate is invalid or already consumed")
	ErrStoreCorrupt      = errors.New("extension inventory is corrupt; existing files were preserved")
	ErrClosed            = errors.New("extension inventory is closed")
	ErrCommitDurability  = errors.New("extension committed but inventory durability or cleanup could not be confirmed")
)

const maxPackages = 512
const maxInventoryBytes int64 = 4 << 30
const maxPending = 8
const maxRecordBytes = 2 << 20

type SourceFormat string

const (
	Directory SourceFormat = "directory"
	ZIP       SourceFormat = "zip"
	XPI       SourceFormat = "xpi"
)

type Record struct {
	SchemaVersion int          `json:"schemaVersion"`
	ID            string       `json:"id"`
	SHA256        string       `json:"sha256"`
	Source        SourceFormat `json:"source"`
	Metadata
	FileCount  int       `json:"fileCount"`
	SizeBytes  int64     `json:"sizeBytes"`
	ImportedAt time.Time `json:"importedAt"`
}
type Candidate struct {
	record   Record
	stage    string
	identity os.FileInfo
}

func (c *Candidate) Record() Record {
	if c == nil {
		return Record{}
	}
	return cloneRecord(c.record)
}
func cloneRecord(r Record) Record {
	p := &r.Metadata.DeclaredPermissions
	p.Permissions = append([]string{}, p.Permissions...)
	p.OptionalPermissions = append([]string{}, p.OptionalPermissions...)
	p.HostPermissions = append([]string{}, p.HostPermissions...)
	p.OptionalHostPermissions = append([]string{}, p.OptionalHostPermissions...)
	p.ContentScriptMatches = append([]string{}, p.ContentScriptMatches...)
	return r
}

type CommitResult struct {
	Record    Record
	Duplicate bool
}
type Store struct {
	mu      sync.Mutex
	root    *os.Root
	path    string
	pending map[*Candidate]struct{}
	closed  bool
	// Injectable only for verifying post-publication close receipts.
	closeCommitGuard func(*os.File) error
}

func New(rootPath string) (*Store, error) {
	if !filepath.IsAbs(rootPath) {
		return nil, errors.New("absolute trusted extension inventory root required")
	}
	if err := os.MkdirAll(rootPath, 0700); err != nil {
		return nil, err
	}
	info, err := os.Lstat(rootPath)
	if err != nil {
		return nil, err
	}
	if !privateDirectory(info) {
		return nil, errors.New("extension inventory root must be a private, real directory")
	}
	canonical, err := filepath.EvalSymlinks(rootPath)
	if err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(canonical)
	if err != nil {
		return nil, err
	}
	abort := func(err error) (*Store, error) { return nil, errors.Join(err, root.Close()) }
	opened, err := root.Stat(".")
	if err != nil {
		return abort(err)
	}
	if !os.SameFile(info, opened) {
		return abort(ErrStoreCorrupt)
	}
	for _, dir := range []string{"packages", "staging"} {
		if err := root.Mkdir(dir, 0700); err != nil && !errors.Is(err, os.ErrExist) {
			return abort(err)
		}
		fi, err := root.Lstat(dir)
		if err != nil || !privateDirectory(fi) {
			return abort(errors.Join(ErrStoreCorrupt, err))
		}
	}
	return &Store{root: root, path: canonical, pending: map[*Candidate]struct{}{}, closeCommitGuard: func(f *os.File) error { return f.Close() }}, nil
}
func withinOrSame(root, name string) bool {
	rel, err := filepath.Rel(root, name)
	return err == nil && rel != ".." && !filepath.IsAbs(rel) && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}
func token() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(b[:]), nil
}
func readDirLimited(root *os.Root, name string, limit int) ([]fs.DirEntry, error) {
	f, err := root.Open(name)
	if err != nil {
		return nil, err
	}
	items, err := f.ReadDir(limit + 1)
	if errors.Is(err, io.EOF) {
		err = nil
	}
	err = errors.Join(err, f.Close())
	if err != nil {
		return nil, err
	}
	if len(items) > limit {
		return nil, ErrPackageLimit
	}
	return items, nil
}

// Serializes private inventory mutations across distinct Store instances
// (including separate processes). List only opens committed generations and
// never creates this lease. No write replaces a known committed directory.
func (s *Store) acquireMutation(ctx context.Context) (*os.File, error) {
	const name = ".inventory.lock"
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if fi, err := s.root.Lstat(name); err == nil {
		if !fi.Mode().IsRegular() {
			return nil, ErrStoreCorrupt
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	f, err := s.root.OpenFile(name, sourceOpenFlags()|os.O_RDWR|os.O_CREATE, 0600)
	if err != nil {
		return nil, err
	}
	abort := func(err error) (*os.File, error) { return nil, errors.Join(err, f.Close()) }
	for {
		ok, err := lockInventoryFile(f)
		if err != nil {
			return abort(err)
		}
		if ok {
			break
		}
		timer := time.NewTimer(25 * time.Millisecond)
		select {
		case <-ctx.Done():
			timer.Stop()
			return abort(ctx.Err())
		case <-timer.C:
		}
	}
	current, err := s.root.Lstat(name)
	if err != nil {
		return abort(err)
	}
	if err := checkFileIdentity(s.root, name, current, f); err != nil {
		return abort(err)
	}
	return f, nil
}
func (s *Store) verifyStage(c *Candidate) error {
	fi, err := s.root.Lstat(c.stage)
	if err != nil || !privateDirectory(fi) || !os.SameFile(c.identity, fi) {
		return errors.Join(ErrInvalidCandidate, err)
	}
	return nil
}
func (s *Store) drop(c *Candidate) error {
	delete(s.pending, c)
	if err := s.verifyStage(c); err != nil {
		return err
	}
	return s.root.RemoveAll(c.stage)
}

// PrepareImport requires a trusted native selection, never arbitrary renderer
// input. It copies only into a private inert staging generation and returns a
// process-local one-time candidate for display. Inventory remains unchanged.
func (s *Store) PrepareImport(ctx context.Context, selectedPath string) (candidate *Candidate, returnErr error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, ErrClosed
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if !filepath.IsAbs(selectedPath) {
		return nil, errors.New("trusted native selection must be absolute")
	}
	if len(s.pending) >= maxPending {
		return nil, ErrPackageLimit
	}
	guard, err := s.acquireMutation(ctx)
	if err != nil {
		return nil, err
	}
	defer func() {
		if e := guard.Close(); e != nil {
			returnErr = errors.Join(returnErr, e)
			if candidate != nil {
				returnErr = errors.Join(returnErr, s.drop(candidate))
				candidate = nil
			}
		}
	}()
	// Bound crash leftovers without deleting directories we did not create.
	staging, err := readDirLimited(s.root, "staging", maxPending)
	if err != nil {
		return nil, err
	}
	if len(staging) >= maxPending {
		return nil, ErrPackageLimit
	}
	info, err := os.Lstat(selectedPath)
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() && !info.Mode().IsRegular() {
		return nil, ErrUnsafePackage
	}
	canonical, err := filepath.EvalSymlinks(selectedPath)
	if err != nil {
		return nil, err
	}
	if withinOrSame(s.path, canonical) || (info.IsDir() && withinOrSame(canonical, s.path)) {
		return nil, ErrUnsafePackage
	}
	format := Directory
	if !info.IsDir() {
		switch strings.ToLower(filepath.Ext(canonical)) {
		case ".zip":
			format = ZIP
		case ".xpi":
			format = XPI
		default:
			return nil, ErrUnsupportedFormat
		}
		if info.Size() > maxArchiveBytes {
			return nil, ErrPackageLimit
		}
	}
	id, err := token()
	if err != nil {
		return nil, err
	}
	stage := filepath.Join("staging", id)
	if err := s.root.Mkdir(stage, 0700); err != nil {
		return nil, err
	}
	stageInfo, err := s.root.Lstat(stage)
	if err != nil {
		return nil, err
	}
	c := &Candidate{stage: stage, identity: stageInfo}
	abort := func(err error) (*Candidate, error) { return nil, errors.Join(err, s.drop(c)) }
	if !privateDirectory(stageInfo) {
		return abort(ErrStoreCorrupt)
	}
	if err := s.root.Mkdir(filepath.Join(stage, "content"), 0700); err != nil {
		return abort(err)
	}
	dst, err := s.root.OpenRoot(filepath.Join(stage, "content"))
	if err != nil {
		return abort(err)
	}
	var copyErr error
	if format == Directory {
		src, e := os.OpenRoot(canonical)
		if e != nil {
			copyErr = e
		} else {
			current, e := src.Stat(".")
			if e != nil || !os.SameFile(info, current) {
				copyErr = errors.Join(ErrUnsafePackage, e)
			} else {
				copyErr = copyDirectory(ctx, src, dst)
			}
			copyErr = errors.Join(copyErr, src.Close())
		}
	} else {
		parent, e := os.OpenRoot(filepath.Dir(canonical))
		if e != nil {
			copyErr = e
		} else {
			name := filepath.Base(canonical)
			f, e := openRegular(parent, name, info)
			if e != nil {
				copyErr = e
			} else {
				copyErr = copyArchive(ctx, f, info.Size(), dst)
				if copyErr == nil {
					copyErr = checkFileIdentity(parent, name, info, f)
				}
				copyErr = errors.Join(copyErr, f.Close())
			}
			copyErr = errors.Join(copyErr, parent.Close())
		}
	}
	if copyErr != nil {
		return abort(errors.Join(copyErr, dst.Close()))
	}
	metadata, e := readMetadata(dst)
	if e != nil {
		return abort(errors.Join(e, dst.Close()))
	}
	digest, files, bytes, e := treeDigest(ctx, dst)
	if e = errors.Join(e, dst.Close()); e != nil {
		return abort(e)
	}
	c.record = Record{SchemaVersion: 1, ID: digest, SHA256: digest, Source: format, Metadata: metadata, FileCount: files, SizeBytes: bytes}
	s.pending[c] = struct{}{}
	return c, nil
}
func validDigest(v string) bool {
	if len(v) != 64 || strings.ToLower(v) != v {
		return false
	}
	_, err := hex.DecodeString(v)
	return err == nil
}
func validateRecord(r Record, id string) error {
	if r.SchemaVersion != 1 || r.ID != id || r.SHA256 != id || !validDigest(id) || r.ImportedAt.IsZero() || r.FileCount < 1 || r.FileCount > maxEntries || r.SizeBytes < 1 || r.SizeBytes > maxTreeBytes {
		return ErrStoreCorrupt
	}
	if r.Source != Directory && r.Source != ZIP && r.Source != XPI {
		return ErrStoreCorrupt
	}
	if err := validateMetadata(r.Metadata); err != nil {
		return errors.Join(ErrStoreCorrupt, err)
	}
	return nil
}
func (s *Store) readCommitted(id string) (Record, error) {
	if !validDigest(id) {
		return Record{}, ErrStoreCorrupt
	}
	name := filepath.Join("packages", id)
	info, err := s.root.Lstat(name)
	if err != nil || !privateDirectory(info) {
		return Record{}, errors.Join(ErrStoreCorrupt, err)
	}
	b, err := s.root.OpenRoot(name)
	if err != nil {
		return Record{}, err
	}
	defer b.Close()
	raw, err := readBoundedFile(b, "record.json", maxRecordBytes)
	if err != nil {
		return Record{}, errors.Join(ErrStoreCorrupt, err)
	}
	if _, err := strictObject(raw); err != nil {
		return Record{}, errors.Join(ErrStoreCorrupt, err)
	}
	var r Record
	if json.Unmarshal(raw, &r) != nil {
		return r, ErrStoreCorrupt
	}
	if err := validateRecord(r, id); err != nil {
		return r, err
	}
	info, err = b.Lstat("content")
	if err != nil || !privateDirectory(info) {
		return r, errors.Join(ErrStoreCorrupt, err)
	}
	content, err := b.OpenRoot("content")
	if err != nil {
		return r, err
	}
	metadata, err := readMetadata(content)
	err = errors.Join(err, content.Close())
	if err != nil || !reflect.DeepEqual(metadata, r.Metadata) {
		return r, errors.Join(ErrStoreCorrupt, err)
	}
	return r, nil
}
func (s *Store) verifiedDuplicate(ctx context.Context, c *Candidate) (CommitResult, error) {
	r, err := s.readCommitted(c.record.ID)
	if err != nil {
		return CommitResult{}, err
	}
	root, err := s.root.OpenRoot(filepath.Join("packages", r.ID, "content"))
	if err != nil {
		return CommitResult{}, err
	}
	digest, files, size, err := treeDigest(ctx, root)
	err = errors.Join(err, root.Close())
	if err != nil || digest != r.ID || files != r.FileCount || size != r.SizeBytes {
		return CommitResult{}, errors.Join(ErrStoreCorrupt, err)
	}
	return CommitResult{Record: cloneRecord(r), Duplicate: true}, nil
}
func writeRecord(root *os.Root, r Record) error {
	raw, err := json.Marshal(r)
	if err != nil {
		return err
	}
	if len(raw) > maxRecordBytes {
		return ErrPackageLimit
	}
	f, err := root.OpenFile("record.json", os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	_, err = f.Write(raw)
	return errors.Join(err, f.Sync(), f.Close())
}
func syncTreeDirectories(ctx context.Context, root *os.Root) error {
	dirs := []string{"."}
	err := walkTree(ctx, root, func(name string, info os.FileInfo) error {
		if info.IsDir() {
			dirs = append(dirs, filepath.FromSlash(name))
		}
		return nil
	})
	if err != nil {
		return err
	}
	for i := len(dirs) - 1; i >= 0; i-- {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := syncDirectory(root, dirs[i]); err != nil {
			return err
		}
	}
	return nil
}

// CommitImport is a separate explicit decision by the trusted adapter after
// showing the candidate metadata and declared permissions. It only publishes
// a local inert inventory generation. It never installs or starts an add-on.
func (s *Store) CommitImport(ctx context.Context, c *Candidate) (result CommitResult, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return result, ErrClosed
	}
	if _, ok := s.pending[c]; !ok {
		return result, ErrInvalidCandidate
	}
	// Every attempt consumes the one-time candidate, including a failed commit.
	published := false
	defer func() {
		if !published {
			err = errors.Join(err, s.drop(c))
		}
	}()
	if err := ctx.Err(); err != nil {
		return result, err
	}
	guard, e := s.acquireMutation(ctx)
	if e != nil {
		return result, e
	}
	defer func() {
		if closeErr := s.closeCommitGuard(guard); closeErr != nil {
			// Rename succeeded before this defer: preserve the authoritative
			// record and use the existing uncertainty receipt instead of
			// turning a published operation into an unspecified failure.
			if published {
				err = errors.Join(err, ErrCommitDurability, closeErr)
			} else {
				err = errors.Join(err, closeErr)
			}
		}
	}()
	if err := s.verifyStage(c); err != nil {
		return result, err
	}
	pending, err := s.root.OpenRoot(c.stage)
	if err != nil {
		return result, err
	}
	content, err := pending.OpenRoot("content")
	if err != nil {
		return result, errors.Join(err, pending.Close())
	}
	digest, files, size, verifyErr := treeDigest(ctx, content)
	metadata, metaErr := readMetadata(content)
	csync := syncTreeDirectories(ctx, content)
	verifyErr = errors.Join(verifyErr, metaErr, csync, content.Close())
	if verifyErr != nil || digest != c.record.ID || files != c.record.FileCount || size != c.record.SizeBytes || !reflect.DeepEqual(metadata, c.record.Metadata) {
		return result, errors.Join(ErrInvalidCandidate, verifyErr, pending.Close())
	}
	dest := filepath.Join("packages", c.record.ID)
	if _, err := s.root.Lstat(dest); err == nil {
		if err := pending.Close(); err != nil {
			return result, err
		}
		return s.verifiedDuplicate(ctx, c)
	} else if !errors.Is(err, os.ErrNotExist) {
		return result, errors.Join(err, pending.Close())
	}
	packages, err := readDirLimited(s.root, "packages", maxPackages)
	if err != nil {
		return result, errors.Join(err, pending.Close())
	}
	if len(packages) >= maxPackages {
		return result, errors.Join(ErrPackageLimit, pending.Close())
	}
	used := int64(0)
	for _, item := range packages {
		if err := ctx.Err(); err != nil {
			return result, errors.Join(err, pending.Close())
		}
		r, e := s.readCommitted(item.Name())
		if e != nil {
			return result, errors.Join(e, pending.Close())
		}
		used += r.SizeBytes
		if used > maxInventoryBytes-c.record.SizeBytes {
			return result, errors.Join(ErrPackageLimit, pending.Close())
		}
	}
	if err := ctx.Err(); err != nil {
		return result, errors.Join(err, pending.Close())
	}
	record := cloneRecord(c.record)
	record.ImportedAt = time.Now().UTC()
	if err := writeRecord(pending, record); err != nil {
		return result, errors.Join(err, pending.Close())
	}
	err = errors.Join(syncDirectory(pending, "."), pending.Close())
	if err != nil {
		return result, err
	}
	if err := ctx.Err(); err != nil {
		return result, err
	}
	if err := s.verifyStage(c); err != nil {
		return result, err
	}
	if _, err := s.root.Lstat(dest); err == nil {
		return s.verifiedDuplicate(ctx, c)
	} else if !errors.Is(err, os.ErrNotExist) {
		return result, err
	}
	if err := s.root.Rename(c.stage, dest); err != nil {
		// A different manager may have just published this content digest.
		if _, e := s.root.Lstat(dest); e == nil {
			return s.verifiedDuplicate(ctx, c)
		}
		return result, err
	}
	delete(s.pending, c)
	published = true
	result = CommitResult{Record: record}
	if err := errors.Join(syncDirectory(s.root, "packages"), syncDirectory(s.root, "staging")); err != nil {
		return result, errors.Join(ErrCommitDurability, err)
	}
	return result, nil
}

func (s *Store) CancelImport(c *Candidate) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return ErrClosed
	}
	if _, ok := s.pending[c]; !ok {
		return ErrInvalidCandidate
	}
	return s.drop(c)
}

// ContentDir returns the absolute content directory (the one holding
// manifest.json) of a committed package after re-reading and re-checking its
// record. It is the directory a Chromium-family kernel loads unpacked.
func (s *Store) ContentDir(id string) (string, error) {
	if _, err := s.readCommitted(id); err != nil {
		return "", err
	}
	return filepath.Join(s.path, "packages", id, "content"), nil
}

// Verify re-reads a committed package record and checks its manifest tree.
func (s *Store) Verify(ctx context.Context, id string) (Record, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return Record{}, ErrClosed
	}
	if err := ctx.Err(); err != nil {
		return Record{}, err
	}
	r, err := s.readCommitted(id)
	if err != nil {
		return Record{}, err
	}
	return cloneRecord(r), nil
}

// Remove deletes a committed extension package directory under the store mutation lock.
func (s *Store) Remove(ctx context.Context, id string) error {
	if !validDigest(id) {
		return ErrInvalidCandidate
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return ErrClosed
	}
	lock, err := s.acquireMutation(ctx)
	if err != nil {
		return err
	}
	defer lock.Close()
	if _, err := s.readCommitted(id); err != nil {
		return err
	}
	pkgPath := filepath.Join(s.path, "packages", id)
	return os.RemoveAll(pkgPath)
}

// List observes only committed local metadata and manifest declarations. No
// code executes or is installed; the payload is fully rehashed on dedupe,
// not scanned or assumed trustworthy merely from an inventory row.
func (s *Store) List(ctx context.Context) ([]Record, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, ErrClosed
	}
	items, err := readDirLimited(s.root, "packages", maxPackages)
	if err != nil {
		return nil, err
	}
	records := make([]Record, 0, len(items))
	for _, item := range items {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if !item.IsDir() || !validDigest(item.Name()) {
			return nil, ErrStoreCorrupt
		}
		r, err := s.readCommitted(item.Name())
		if err != nil {
			return nil, err
		}
		records = append(records, cloneRecord(r))
	}
	sort.Slice(records, func(i, j int) bool {
		if records[i].ImportedAt.Equal(records[j].ImportedAt) {
			return records[i].ID < records[j].ID
		}
		return records[i].ImportedAt.After(records[j].ImportedAt)
	})
	return records, nil
}

func (s *Store) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	s.closed = true
	var errs []error
	for c := range s.pending {
		errs = append(errs, s.drop(c))
	}
	errs = append(errs, s.root.Close())
	return errors.Join(errs...)
}
