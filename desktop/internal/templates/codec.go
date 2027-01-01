package templates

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

const maxStateSize = 4 << 20

type snapshot struct {
	Schema  int      `json:"schema"`
	Records []Record `json:"records"`
}

func (p snapshot) find(id string) (int, bool) {
	return slices.BinarySearchFunc(p.Records, id, func(r Record, id string) int { return strings.Compare(r.ID, id) })
}
func validate(p snapshot) error {
	if p.Schema != 1 || p.Records == nil || len(p.Records) > maxRecords {
		return ErrCorrupt
	}
	last := ""
	for _, r := range p.Records {
		d, e := normalize(r.Draft)
		if e != nil || d != r.Draft || !idRE.MatchString(r.ID) || r.ID <= last || r.Revision < 1 || r.Revision > maxRevision || !validTime(r.CreatedAt) || !validTime(r.UpdatedAt) {
			return ErrCorrupt
		}
		c, _ := time.Parse(time.RFC3339Nano, r.CreatedAt)
		u, _ := time.Parse(time.RFC3339Nano, r.UpdatedAt)
		if u.Before(c) {
			return ErrCorrupt
		}
		last = r.ID
	}
	return nil
}

type stateProof struct {
	info   os.FileInfo
	digest [32]byte
}

func (s *Store) read() (snapshot, stateProof, error) {
	if s.root == nil {
		return snapshot{}, stateProof{}, ErrClosed
	}
	var p snapshot
	var proof stateProof
	e := retrySharing(func() error { var e error; p, proof, e = s.readOnce(); return e })
	return p, proof, classify(e)
}
func (s *Store) readOnce() (snapshot, stateProof, error) {
	if _, e := inspectDir(s.root); e != nil {
		return snapshot{}, stateProof{}, e
	}
	if e := s.verifyLock(); e != nil {
		return snapshot{}, stateProof{}, e
	}
	p, proof, e := readStateFile(s.root)
	if errors.Is(e, os.ErrNotExist) {
		e = ErrCorrupt
	}
	if e != nil {
		return snapshot{}, stateProof{}, e
	}
	if e = s.verifyLock(); e != nil {
		return snapshot{}, stateProof{}, e
	}
	return p, proof, nil
}
func readStateFile(root *os.Root) (snapshot, stateProof, error) {
	f, e := openPrivate(root, stateName, os.O_RDONLY)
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
	after, e := f.Stat()
	if e != nil || !os.SameFile(before, after) || before.Size() != int64(len(b)) || after.Size() != before.Size() || !before.ModTime().Equal(after.ModTime()) {
		return snapshot{}, stateProof{}, ErrCorrupt
	}
	visible, e := root.Lstat(stateName)
	if e != nil || !os.SameFile(after, visible) || visible.Size() != after.Size() || !visible.ModTime().Equal(after.ModTime()) || !privateOwner(visible) || !singleLink(f, after) {
		return snapshot{}, stateProof{}, ErrCorrupt
	}
	p, e := decodeSnapshot(b)
	if e != nil {
		return snapshot{}, stateProof{}, e
	}
	// Only canonical package encoding is recognized; unknown/duplicate/case
	// variant/omitted fields or arbitrary content are not interpreted.
	canonical, e := json.Marshal(p)
	if e != nil || !bytes.Equal(canonical, b) {
		return snapshot{}, stateProof{}, ErrCorrupt
	}
	if e = validate(p); e != nil {
		return snapshot{}, stateProof{}, e
	}
	return p, stateProof{after, sha256.Sum256(b)}, nil
}

// Bound row count before allocation and require the exact top-level sequence.
func decodeSnapshot(b []byte) (snapshot, error) {
	d := json.NewDecoder(bytes.NewReader(b))
	expect := func(want any) bool { got, e := d.Token(); return e == nil && got == want }
	var p snapshot
	if !expect(json.Delim('{')) || !expect("schema") || d.Decode(&p.Schema) != nil || !expect("records") || !expect(json.Delim('[')) {
		return snapshot{}, ErrCorrupt
	}
	p.Records = []Record{}
	for d.More() {
		if len(p.Records) >= maxRecords {
			return snapshot{}, ErrCorrupt
		}
		var r Record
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
func classify(e error) error {
	if e == nil {
		return nil
	}
	for _, known := range []error{ErrClosed, ErrCorrupt, ErrLocked, ErrInvalid, ErrStale, ErrNotFound, ErrCapacity, ErrDurability} {
		if errors.Is(e, known) {
			return known
		}
	}
	return ErrIO
}

func (s *Store) write(p snapshot, prior *stateProof) (published bool, err error) {
	if e := validate(p); e != nil {
		return false, e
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
	if e != nil || !identity.Mode().IsRegular() || !privateOwner(identity) || !singleLink(f, identity) {
		f.Close()
		return false, ErrCorrupt
	}
	defer func() { _ = s.removeStageIfMatching(identity) }()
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
			_, actual, e := readStateFile(s.root)
			if e != nil {
				return e
			}
			if !os.SameFile(prior.info, actual.info) || prior.digest != actual.digest {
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
	// A detected post-publication root detachment is also an uncertain
	// outcome: a write may have reached the originally held catalog only.
	if e = errors.Join(s.sync(s.root), s.verifyLock()); e != nil {
		return true, ErrDurability
	}
	return true, nil
}

func (s *Store) verifyStage(identity os.FileInfo, want []byte) error {
	f, e := openPrivate(s.root, stageName, os.O_RDONLY)
	if e != nil {
		return e
	}
	defer f.Close()
	before, e := f.Stat()
	if e != nil || !os.SameFile(identity, before) || before.Size() != int64(len(want)) {
		return ErrCorrupt
	}
	b, e := io.ReadAll(io.LimitReader(f, int64(len(want))+1))
	if e != nil || !bytes.Equal(want, b) {
		return ErrCorrupt
	}
	after, e := f.Stat()
	if e != nil || !os.SameFile(before, after) || before.Size() != after.Size() || !before.ModTime().Equal(after.ModTime()) {
		return ErrCorrupt
	}
	visible, e := s.root.Lstat(stageName)
	if e != nil || !os.SameFile(after, visible) || after.Size() != visible.Size() || !after.ModTime().Equal(visible.ModTime()) || !privateOwner(visible) || !singleLink(f, after) {
		return ErrCorrupt
	}
	return nil
}
