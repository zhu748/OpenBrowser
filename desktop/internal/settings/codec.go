package settings

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
)

const maxBytes = 1024

// Hold the exact file only for a read, CAS, or pending cleanup. Windows
// observers may temporarily use incompatible sharing; no main-state handle
// lives between operations. This proof binds a mutation to exact bytes and
// identity, rather than to a revision alone.
type stateProof struct {
	info   os.FileInfo
	digest [32]byte
	file   *os.File
}

func (p *stateProof) release() {
	if p.file != nil {
		_ = p.file.Close()
	}
	*p = stateProof{}
}
func (p stateProof) matches(other stateProof) bool {
	return p.info != nil && other.info != nil && os.SameFile(p.info, other.info) && p.digest == other.digest
}
func readFileProof(r *os.Root, name string) ([]byte, stateProof, error) {
	f, e := openPrivate(r, name, os.O_RDONLY)
	if e != nil {
		return nil, stateProof{}, e
	}
	fail := func(e error) ([]byte, stateProof, error) { _ = f.Close(); return nil, stateProof{}, e }
	before, e := f.Stat()
	if e != nil {
		return fail(e)
	}
	if !privateRegular(before) || before.Size() < 0 || before.Size() > maxBytes {
		return fail(ErrCorrupt)
	}
	body, e := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if e != nil {
		return fail(e)
	}
	after, e := f.Stat()
	if e != nil {
		return fail(e)
	}
	if !privateRegular(after) || !os.SameFile(before, after) || before.Size() != int64(len(body)) || after.Size() != before.Size() || !before.ModTime().Equal(after.ModTime()) || !singleLink(f, after) {
		return fail(ErrCorrupt)
	}
	visible, e := r.Lstat(name)
	if e != nil {
		return fail(identityError(e))
	}
	if !privateRegular(visible) || !os.SameFile(after, visible) || visible.Size() != after.Size() || !visible.ModTime().Equal(after.ModTime()) {
		return fail(ErrCorrupt)
	}
	return body, stateProof{info: after, digest: sha256.Sum256(body), file: f}, nil
}
func (s *Store) read() (p Preferences, proof stateProof, e error) {
	e = retrySharing(func() error {
		p, proof, e = s.readOnce()
		return e
	})
	return p, proof, e
}
func (s *Store) readOnce() (Preferences, stateProof, error) {
	if e := s.verifyLock(); e != nil {
		return Preferences{}, stateProof{}, e
	}
	if _, e := inspectDir(s.root); e != nil {
		return Preferences{}, stateProof{}, e
	}
	body, proof, e := readFileProof(s.root, stateName)
	if errors.Is(e, os.ErrNotExist) {
		return Preferences{}, stateProof{}, fmt.Errorf("%w: snapshot missing", ErrCorrupt)
	}
	if e != nil {
		return Preferences{}, stateProof{}, e
	}
	fail := func(e error) (Preferences, stateProof, error) { proof.release(); return Preferences{}, stateProof{}, e }
	p, e := decode(body)
	if e != nil {
		return fail(e)
	}
	if e = s.verifyLock(); e != nil {
		return fail(e)
	}
	if _, e = inspectDir(s.root); e != nil {
		return fail(e)
	}
	return p, proof, nil
}
func (s *Store) verifyPrior(prior *stateProof) error {
	if e := s.verifyLock(); e != nil {
		return e
	}
	if _, e := inspectDir(s.root); e != nil {
		return e
	}
	if prior == nil {
		_, e := s.root.Lstat(stateName)
		if e == nil {
			return ErrCorrupt
		}
		if !errors.Is(e, os.ErrNotExist) {
			return e
		}
	} else {
		_, actual, e := readFileProof(s.root, stateName)
		defer actual.release()
		if e != nil {
			return identityError(e)
		}
		if !prior.matches(actual) {
			return ErrCorrupt
		}
	}
	return s.verifyLock()
}
func (s *Store) verifyStage(stage stateProof) error {
	_, actual, e := readFileProof(s.root, stageName)
	defer actual.release()
	if e != nil {
		return identityError(e)
	}
	if !stage.matches(actual) {
		return ErrCorrupt
	}
	return nil
}

// Remove only a fully identified private pending file and only if the exact
// authoritative snapshot has not changed. Never replay pending bytes.
func (s *Store) removePending(prior stateProof) error {
	var stage stateProof
	e := retrySharing(func() error {
		if e := s.verifyPrior(&prior); e != nil {
			return e
		}
		_, p, e := readFileProof(s.root, stageName)
		if errors.Is(e, os.ErrNotExist) {
			return nil
		}
		if e != nil {
			return e
		}
		stage = p
		return nil
	})
	defer stage.release()
	if e != nil || stage.file == nil {
		return e
	}
	if s.beforeDiscard != nil {
		if e = s.beforeDiscard(s); e != nil {
			return e
		}
	}
	return retrySharing(func() error {
		if e := s.verifyPrior(&prior); e != nil {
			return e
		}
		if e := s.verifyStage(stage); e != nil {
			return e
		}
		if e := s.verifyLock(); e != nil {
			return e
		}
		return s.root.Remove(stageName)
	})
}

func decode(b []byte) (Preferences, error) {
	var p Preferences
	var version int
	d := json.NewDecoder(bytes.NewReader(b))
	t, e := d.Token()
	if e != nil || t != json.Delim('{') {
		return Preferences{}, ErrCorrupt
	}
	seen := map[string]bool{}
	for d.More() {
		t, e = d.Token()
		if e != nil {
			return Preferences{}, ErrCorrupt
		}
		k, ok := t.(string)
		if !ok || seen[k] {
			return Preferences{}, ErrCorrupt
		}
		seen[k] = true
		switch k {
		case "version":
			e = d.Decode(&version)
		case "revision":
			e = d.Decode(&p.Revision)
		case "theme":
			e = d.Decode(&p.Theme)
		case "locale":
			e = d.Decode(&p.Locale)
		default:
			return Preferences{}, ErrCorrupt
		}
		if e != nil {
			return Preferences{}, ErrCorrupt
		}
	}
	t, e = d.Token()
	if e != nil || t != json.Delim('}') || version != 1 || !p.valid() {
		return Preferences{}, ErrCorrupt
	}
	if _, e = d.Token(); e != io.EOF {
		return Preferences{}, ErrCorrupt
	}
	return p, nil
}

// The versioned filename plus the four exact fields identify this store.
// The familiar v1 schema and newline encoding are unchanged.
func (s *Store) write(p Preferences, prior *stateProof) (bool, error) {
	if !p.valid() {
		return false, ErrInvalid
	}
	if e := retrySharing(func() error { return s.verifyPrior(prior) }); e != nil {
		return false, e
	}
	b, e := json.Marshal(struct {
		Version int `json:"version"`
		Preferences
	}{1, p})
	if e != nil {
		return false, e
	}
	b = append(b, '\n')
	f, e := s.root.OpenFile(stageName, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if e != nil {
		return false, e
	}
	initial, e := f.Stat()
	if e != nil || !privateRegular(initial) || !singleLink(f, initial) {
		_ = f.Close()
		return false, ErrCorrupt
	}
	n, e := f.Write(b)
	if e == nil && n != len(b) {
		e = io.ErrShortWrite
	}
	if e == nil {
		e = f.Sync()
	}
	if e != nil {
		// Preserve an incomplete stage instead of deleting an unproven name.
		_ = f.Close()
		return false, e
	}
	var stage stateProof
	e = retrySharing(func() error { var e error; _, stage, e = readFileProof(s.root, stageName); return e })
	if e = errors.Join(e, f.Close()); e != nil {
		stage.release()
		return false, e
	}
	if !os.SameFile(initial, stage.info) || stage.digest != sha256.Sum256(b) {
		stage.release()
		return false, ErrCorrupt
	}
	renamed := false
	defer func() {
		if !renamed {
			// Cleanup is conditional on exact owned bytes and identities.
			// In particular a substituted path must be retained.
			_ = retrySharing(func() error {
				if e := s.verifyPrior(prior); e != nil {
					return e
				}
				if e := s.verifyStage(stage); e != nil {
					return e
				}
				if e := s.verifyLock(); e != nil {
					return e
				}
				return s.root.Remove(stageName)
			})
		}
		stage.release()
	}()
	if s.beforePublish != nil {
		if e = s.beforePublish(s); e != nil {
			return false, e
		}
	}
	// The retry wraps *all* proofs, not just rename. Never repeat a
	// replacement if the old snapshot or the stage changed during sharing.
	if e = retrySharing(func() error {
		if e := s.verifyPrior(prior); e != nil {
			return e
		}
		if e := s.verifyStage(stage); e != nil {
			return e
		}
		if e := s.verifyLock(); e != nil {
			return e
		}
		return s.rename(s.root, stageName, stateName)
	}); e != nil {
		return false, e
	}
	renamed = true
	syncErr := s.sync(s.root)
	// Return the receipt only for the expected, still-visible exact file.
	// A successful rename into a detached root or a replaced destination is
	// not an authoritative visible revision.
	e = retrySharing(func() error { return s.verifyPrior(&stage) })
	if e != nil {
		s.invalid = true
		return false, fmt.Errorf("%w: %v", ErrPublicationUnconfirmed, errors.Join(e, syncErr))
	}
	if syncErr != nil {
		return true, errors.Join(ErrDurability, syncErr)
	}
	return true, nil
}
