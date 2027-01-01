package templates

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
func (s *Store) read() (snapshot, error) {
	if s.root == nil {
		return snapshot{}, ErrClosed
	}
	var p snapshot
	e := retrySharing(func() error { var e error; p, e = s.readOnce(); return e })
	if e != nil && !errors.Is(e, ErrCorrupt) && !errors.Is(e, ErrClosed) {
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
	// Only the canonical encoding produced by this package is recognized.
	// No unknown/duplicate/case-variant/omitted fields or arbitrary content.
	canonical, e := json.Marshal(p)
	if e != nil || !bytes.Equal(canonical, b) {
		return snapshot{}, ErrCorrupt
	}
	if e = validate(p); e != nil {
		return snapshot{}, e
	}
	return p, nil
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
func (s *Store) write(p snapshot) (published bool, err error) {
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
