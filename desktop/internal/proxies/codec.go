package proxies

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"os"
	"slices"
	"strings"
	"time"
)

const maxStateSize = 16 << 20

type stored struct {
	ID string `json:"id"`
	Draft
	Revision  uint64 `json:"revision"`
	CreatedAt string `json:"createdAt"`
	UpdatedAt string `json:"updatedAt"`
	Sealed    []byte `json:"sealed,omitempty"`
}

func (r stored) view() View {
	return View{ID: r.ID, Draft: r.Draft, Revision: r.Revision, Authenticated: len(r.Sealed) > 0, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt}
}

type snapshot struct {
	Schema  int      `json:"schema"`
	StoreID string   `json:"storeId"`
	Records []stored `json:"records"`
}

func (p snapshot) find(id string) (int, bool) {
	return slices.BinarySearchFunc(p.Records, id, func(r stored, id string) int { return strings.Compare(r.ID, id) })
}

func (s *Store) validate(p snapshot) error {
	if p.Schema != 1 || !idRE.MatchString(p.StoreID) || p.Records == nil || len(p.Records) > maxRecords {
		return ErrCorrupt
	}
	var previous string
	for _, r := range p.Records {
		d, e := normalize(r.Draft)
		if e != nil || d != r.Draft || !idRE.MatchString(r.ID) || r.ID <= previous || r.Revision < 1 || r.Revision > maxRevision || !validTime(r.CreatedAt) || !validTime(r.UpdatedAt) {
			return ErrCorrupt
		}
		created, _ := time.Parse(time.RFC3339Nano, r.CreatedAt)
		updated, _ := time.Parse(time.RFC3339Nano, r.UpdatedAt)
		if updated.Before(created) || len(r.Sealed) > maxSealed || (r.Protocol == SOCKS4 && len(r.Sealed) > 0) {
			return ErrCorrupt
		}
		if e = authenticate(s.cipher, p.StoreID, r); e != nil {
			return e
		}
		previous = r.ID
	}
	return nil
}

// stateProof binds a mutation to the exact file identity and bytes read,
// not only its optimistic record revision or store path.
type stateProof struct {
	info   os.FileInfo
	digest [32]byte
}

func classify(e error) error {
	if e == nil {
		return nil
	}
	for _, known := range []error{ErrClosed, ErrCorrupt, ErrLocked, ErrInvalid, ErrStale, ErrNotFound, ErrCapacity, ErrDurability, ErrKeyRequired, ErrAuthAction, ErrIO} {
		if errors.Is(e, known) {
			return known
		}
	}
	return ErrIO
}
func (s *Store) read() (snapshot, stateProof, error) {
	if s.root == nil {
		return snapshot{}, stateProof{}, ErrClosed
	}
	var p snapshot
	var proof stateProof
	e := retrySharing(func() error { var e error; p, proof, e = s.readOnce(); return e })
	if e != nil {
		return snapshot{}, stateProof{}, classify(e)
	}
	return p, proof, nil
}
func (s *Store) readOnce() (snapshot, stateProof, error) {
	if e := s.verifyLock(); e != nil {
		return snapshot{}, stateProof{}, e
	}
	if _, e := inspectDir(s.root); e != nil {
		return snapshot{}, stateProof{}, e
	}
	p, proof, e := s.readStateFile()
	if e != nil {
		return snapshot{}, stateProof{}, e
	}
	if s.storeID != "" && s.storeID != p.StoreID {
		return snapshot{}, stateProof{}, ErrCorrupt
	}
	if e = s.verifyLock(); e != nil {
		return snapshot{}, stateProof{}, e
	}
	return p, proof, nil
}
func (s *Store) readStateFile() (snapshot, stateProof, error) {
	f, e := openPrivate(s.root, stateName, os.O_RDONLY)
	if errors.Is(e, os.ErrNotExist) {
		return snapshot{}, stateProof{}, ErrCorrupt
	}
	if e != nil {
		return snapshot{}, stateProof{}, e
	}
	defer f.Close()
	before, e := f.Stat()
	if e != nil || before.Size() < 0 || before.Size() > maxStateSize {
		return snapshot{}, stateProof{}, ErrCorrupt
	}
	b, e := io.ReadAll(io.LimitReader(f, maxStateSize+1))
	if e != nil {
		return snapshot{}, stateProof{}, e
	}
	if len(b) > maxStateSize {
		return snapshot{}, stateProof{}, ErrCorrupt
	}
	after, e := f.Stat()
	if e != nil || !os.SameFile(before, after) || before.Size() != int64(len(b)) || after.Size() != before.Size() || !before.ModTime().Equal(after.ModTime()) || !after.Mode().IsRegular() || !owned(after, true) {
		return snapshot{}, stateProof{}, ErrCorrupt
	}
	visible, e := s.root.Lstat(stateName)
	if e != nil || !os.SameFile(after, visible) || visible.Size() != after.Size() || !visible.ModTime().Equal(after.ModTime()) || !visible.Mode().IsRegular() || !owned(visible, true) || !singleLink(f, after) {
		return snapshot{}, stateProof{}, ErrCorrupt
	}
	p, e := decodeSnapshot(b)
	if e != nil {
		return snapshot{}, stateProof{}, e
	}
	// Preserve the existing exact canonical format and authenticated record
	// validation; no migration or credential interpretation is added.
	canonical, e := json.Marshal(p)
	if e != nil || !bytes.Equal(b, canonical) {
		return snapshot{}, stateProof{}, ErrCorrupt
	}
	if e = s.validate(p); e != nil {
		return snapshot{}, stateProof{}, e
	}
	return p, stateProof{info: after, digest: sha256.Sum256(b)}, nil
}

func (s *Store) removePending(prior stateProof) error {
	e := retrySharing(func() error {
		if e := s.verifyLock(); e != nil {
			return e
		}
		f, e := openPrivate(s.root, stageName, os.O_RDONLY)
		if errors.Is(e, os.ErrNotExist) {
			return nil
		}
		if e != nil {
			return e
		}
		i, e := f.Stat()
		closeErr := f.Close()
		if e != nil || closeErr != nil {
			return ErrCorrupt
		}
		current, actual, e := s.readStateFile()
		if e != nil {
			return e
		}
		if current.StoreID != s.storeID || !os.SameFile(prior.info, actual.info) || prior.digest != actual.digest {
			return ErrCorrupt
		}
		return s.removeStageIfMatching(i)
	})
	if e != nil {
		return ErrCorrupt
	}
	return nil
}
func (s *Store) removeStageIfMatching(identity os.FileInfo) error {
	if identity == nil {
		return ErrCorrupt
	}
	if e := s.verifyLock(); e != nil {
		return e
	}
	i, e := s.root.Lstat(stageName)
	if errors.Is(e, os.ErrNotExist) {
		return nil
	}
	if e != nil || !os.SameFile(i, identity) || !i.Mode().IsRegular() || !owned(i, true) {
		return ErrCorrupt
	}
	f, e := openPrivate(s.root, stageName, os.O_RDONLY)
	if e != nil {
		return e
	}
	j, e := f.Stat()
	ce := f.Close()
	if e != nil || ce != nil || !os.SameFile(identity, j) {
		return ErrCorrupt
	}
	visible, e := s.root.Lstat(stageName)
	if e != nil || !os.SameFile(identity, visible) || !visible.Mode().IsRegular() || !owned(visible, true) {
		return ErrCorrupt
	}
	if e = s.verifyLock(); e != nil {
		return e
	}
	return s.root.Remove(stageName)
}
func (s *Store) verifyStage(identity os.FileInfo, want []byte) error {
	if identity == nil {
		return ErrCorrupt
	}
	f, e := openPrivate(s.root, stageName, os.O_RDONLY)
	if e != nil {
		return e
	}
	defer f.Close()
	before, e := f.Stat()
	if e != nil || !os.SameFile(identity, before) || before.Size() != int64(len(want)) {
		return ErrCorrupt
	}
	actual, e := io.ReadAll(io.LimitReader(f, int64(len(want))+1))
	if e != nil || !bytes.Equal(want, actual) {
		return ErrCorrupt
	}
	after, e := f.Stat()
	if e != nil || !os.SameFile(before, after) || before.Size() != after.Size() || !before.ModTime().Equal(after.ModTime()) || !owned(after, true) || !after.Mode().IsRegular() {
		return ErrCorrupt
	}
	visible, e := s.root.Lstat(stageName)
	if e != nil || !os.SameFile(after, visible) || visible.Size() != after.Size() || !visible.ModTime().Equal(after.ModTime()) || !visible.Mode().IsRegular() || !owned(visible, true) || !singleLink(f, after) {
		return ErrCorrupt
	}
	return nil
}
func (s *Store) write(p snapshot, prior *stateProof) (published bool, err error) {
	if e := s.validate(p); e != nil {
		return false, e
	}
	if p.StoreID != s.storeID {
		return false, ErrCorrupt
	}
	if e := s.verifyLock(); e != nil {
		return false, e
	}
	b, e := json.Marshal(p)
	if e != nil {
		return false, ErrIO
	}
	if len(b) > maxStateSize {
		return false, ErrCapacity
	}
	f, e := s.root.OpenFile(stageName, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if e != nil {
		return false, classify(e)
	}
	identity, e := f.Stat()
	if e != nil || !identity.Mode().IsRegular() || !owned(identity, true) || !singleLink(f, identity) {
		_ = f.Close()
		return false, ErrCorrupt
	}
	defer func() {
		if !published {
			_ = s.removeStageIfMatching(identity)
		}
	}()
	n, e := f.Write(b)
	if e == nil && n != len(b) {
		e = io.ErrShortWrite
	}
	if e == nil {
		e = f.Sync()
	}
	if e = errors.Join(e, f.Close()); e != nil {
		return false, ErrIO
	}
	// Recheck ownership, configured folder visibility, exact primary and exact
	// stage on EVERY bounded sharing retry; never overwrite an intervening edit.
	e = retrySharing(func() error {
		if e := s.verifyLock(); e != nil {
			return e
		}
		if _, e := inspectDir(s.root); e != nil {
			return e
		}
		if e := s.verifyStage(identity, b); e != nil {
			return e
		}
		if prior == nil {
			if _, e := s.root.Lstat(stateName); !errors.Is(e, os.ErrNotExist) {
				return ErrCorrupt
			}
		} else {
			current, actual, e := s.readStateFile()
			if e != nil {
				return e
			}
			if current.StoreID != s.storeID || !os.SameFile(prior.info, actual.info) || prior.digest != actual.digest {
				return ErrCorrupt
			}
		}
		if e := s.verifyStage(identity, b); e != nil {
			return e
		}
		if e := s.verifyLock(); e != nil {
			return e
		}
		return s.rename(s.root, stageName, stateName)
	})
	if e != nil {
		return false, classify(e)
	}
	published = true
	// Replacement has occurred on the pinned root. If its visibility/lock
	// changes now or directory sync fails, report uncertain publication, not
	// a retryable failed write or a confirmed authoritative visible result.
	if e = s.sync(s.root); e != nil {
		return true, ErrDurability
	}
	// Prove what is visible after publication; if an uncooperative local
	// writer changed the destination at this boundary, preserve both results
	// and report uncertainty rather than an authoritative successful view.
	expected := sha256.Sum256(b)
	e = retrySharing(func() error {
		if e := s.verifyLock(); e != nil {
			return e
		}
		actual, proof, e := s.readStateFile()
		if e != nil {
			return e
		}
		if actual.StoreID != s.storeID || !os.SameFile(identity, proof.info) || proof.digest != expected {
			return ErrCorrupt
		}
		return s.verifyLock()
	})
	if e != nil {
		return true, ErrDurability
	}
	return true, nil
}

// Parse the exact top-level sequence and bound array entries before allocating
// them. The canonical encoding comparison afterwards checks all record keys.
func decodeSnapshot(b []byte) (snapshot, error) {
	d := json.NewDecoder(bytes.NewReader(b))
	expect := func(want any) bool { got, e := d.Token(); return e == nil && got == want }
	var p snapshot
	if !expect(json.Delim('{')) || !expect("schema") || d.Decode(&p.Schema) != nil || !expect("storeId") || d.Decode(&p.StoreID) != nil || !expect("records") || !expect(json.Delim('[')) {
		return snapshot{}, ErrCorrupt
	}
	p.Records = []stored{}
	for d.More() {
		if len(p.Records) >= maxRecords {
			return snapshot{}, ErrCorrupt
		}
		var r stored
		if d.Decode(&r) != nil {
			return snapshot{}, ErrCorrupt
		}
		p.Records = append(p.Records, r)
	}
	if !expect(json.Delim(']')) || !expect(json.Delim('}')) {
		return snapshot{}, ErrCorrupt
	}
	if _, e := d.Token(); e != io.EOF {
		return snapshot{}, ErrCorrupt
	}
	return p, nil
}
