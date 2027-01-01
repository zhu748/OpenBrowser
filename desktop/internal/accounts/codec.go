package accounts

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"os"
	"unicode/utf8"
)

type stateProof struct {
	info   os.FileInfo
	digest [32]byte
}

// Decode at most maxRecords objects and then require the exact canonical
// encoding emitted by this catalog. Unknown/duplicate/case-variant keys,
// absent fields, null/alternate encodings, and noncanonical edits never get
// overwritten or interpreted as an empty catalog.
func decode(b []byte) (snapshot, error) {
	if len(b) == 0 || len(b) > maxStateBytes || !utf8.Valid(b) {
		return snapshot{}, ErrCorrupt
	}
	d := json.NewDecoder(bytes.NewReader(b))
	d.DisallowUnknownFields()
	var p snapshot
	token, e := d.Token()
	if e != nil || token != json.Delim('{') {
		return snapshot{}, ErrCorrupt
	}
	token, e = d.Token()
	if e != nil || token != "schema" || d.Decode(&p.Schema) != nil {
		return snapshot{}, ErrCorrupt
	}
	token, e = d.Token()
	if e != nil || token != "storeId" || d.Decode(&p.StoreID) != nil {
		return snapshot{}, ErrCorrupt
	}
	token, e = d.Token()
	if e != nil || token != "records" {
		return snapshot{}, ErrCorrupt
	}
	token, e = d.Token()
	if e != nil || token != json.Delim('[') {
		return snapshot{}, ErrCorrupt
	}
	p.Records = make([]Account, 0)
	for d.More() {
		if len(p.Records) >= maxRecords {
			return snapshot{}, ErrCorrupt
		}
		var r Account
		if e = d.Decode(&r); e != nil {
			return snapshot{}, ErrCorrupt
		}
		p.Records = append(p.Records, r)
	}
	token, e = d.Token()
	if e != nil || token != json.Delim(']') {
		return snapshot{}, ErrCorrupt
	}
	token, e = d.Token()
	if e != nil || token != json.Delim('}') {
		return snapshot{}, ErrCorrupt
	}
	if _, e = d.Token(); e != io.EOF {
		return snapshot{}, ErrCorrupt
	}
	canonical, e := json.Marshal(p)
	if e != nil || !bytes.Equal(b, canonical) || !p.valid() {
		return snapshot{}, ErrCorrupt
	}
	return p, nil
}

func safeDir(i os.FileInfo, private bool) bool {
	return i != nil && i.IsDir() && i.Mode()&os.ModeSymlink == 0 && owned(i, private)
}
func openPrivate(r *os.Root, name string, flags int) (*os.File, error) {
	i, e := r.Lstat(name)
	if e != nil {
		return nil, e
	}
	if !i.Mode().IsRegular() || !owned(i, true) {
		return nil, ErrCorrupt
	}
	f, e := regularOpen(r, name, flags)
	if e != nil {
		return nil, e
	}
	j, e := f.Stat()
	if e != nil || !j.Mode().IsRegular() || !owned(j, true) || !os.SameFile(i, j) || !singleLink(f, j) {
		f.Close()
		return nil, ErrCorrupt
	}
	return f, nil
}
func readStateFile(r *os.Root) (snapshot, stateProof, error) {
	f, e := openPrivate(r, stateName, os.O_RDONLY)
	if e != nil {
		return snapshot{}, stateProof{}, e
	}
	defer f.Close()
	before, e := f.Stat()
	if e != nil || before.Size() < 0 || before.Size() > maxStateBytes {
		return snapshot{}, stateProof{}, ErrCorrupt
	}
	raw, e := io.ReadAll(io.LimitReader(f, maxStateBytes+1))
	if e != nil {
		return snapshot{}, stateProof{}, e
	}
	after, e := f.Stat()
	if e != nil || !os.SameFile(before, after) || before.Size() != int64(len(raw)) || after.Size() != before.Size() || !before.ModTime().Equal(after.ModTime()) {
		return snapshot{}, stateProof{}, ErrCorrupt
	}
	visible, e := r.Lstat(stateName)
	if e != nil || !os.SameFile(after, visible) || visible.Size() != after.Size() || !visible.ModTime().Equal(after.ModTime()) || !owned(visible, true) || !singleLink(f, after) {
		return snapshot{}, stateProof{}, ErrCorrupt
	}
	p, e := decode(raw)
	if e != nil {
		return snapshot{}, stateProof{}, e
	}
	return p, stateProof{info: after, digest: sha256.Sum256(raw)}, nil
}
func classify(e error) error {
	if e == nil {
		return nil
	}
	for _, known := range []error{ErrClosed, ErrCorrupt, ErrLocked, ErrInvalid, ErrStale, ErrNotFound, ErrCapacity, ErrDurabilityUncertain} {
		if errors.Is(e, known) {
			return known
		}
	}
	return ErrIO
}
