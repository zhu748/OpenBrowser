package proxies

import (
	"bytes"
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
func (s *Store) read() (snapshot, error) {
	if s.root == nil {
		return snapshot{}, ErrClosed
	}
	var p snapshot
	e := retrySharing(func() error {
		var e error
		p, e = s.readOnce()
		return e
	})
	if e != nil && !errors.Is(e, ErrCorrupt) && !errors.Is(e, ErrKeyRequired) && !errors.Is(e, ErrClosed) {
		e = ErrIO
	}
	return p, e
}
func (s *Store) readOnce() (snapshot, error) {
	if _, e := inspectDir(s.root); e != nil {
		return snapshot{}, e
	}
	if e := s.verifyLock(); e != nil {
		return snapshot{}, e
	}
	f, e := openPrivate(s.root, stateName, os.O_RDONLY)
	if errors.Is(e, os.ErrNotExist) {
		return snapshot{}, ErrCorrupt
	}
	if e != nil {
		return snapshot{}, e
	}
	defer f.Close()
	info, e := f.Stat()
	if e != nil {
		return snapshot{}, ErrIO
	}
	if info.Size() > maxStateSize {
		return snapshot{}, ErrCorrupt
	}
	b, e := io.ReadAll(io.LimitReader(f, maxStateSize+1))
	if e != nil {
		return snapshot{}, e
	}
	if len(b) > maxStateSize {
		return snapshot{}, ErrCorrupt
	}
	p, e := decodeSnapshot(b)
	if e != nil {
		return snapshot{}, e
	}
	// The only supported format is the canonical encoding produced by this
	// package. This also refuses unknown/duplicate/case-variant/missing keys
	// and alternate null/escape/whitespace encodings without silently rewriting.
	canonical, e := json.Marshal(p)
	if e != nil || !bytes.Equal(b, canonical) {
		return snapshot{}, ErrCorrupt
	}
	if e = s.validate(p); e != nil {
		return snapshot{}, e
	}
	return p, nil
}
func (s *Store) write(p snapshot) (published bool, err error) {
	if e := s.validate(p); e != nil {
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
		return false, ErrIO
	}
	defer func() {
		if !published {
			_ = s.root.Remove(stageName)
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
	if e = retrySharing(func() error { return s.rename(s.root, stageName, stateName) }); e != nil {
		return false, ErrIO
	}
	published = true
	if e = s.sync(s.root); e != nil {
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
