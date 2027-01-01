package settings

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
)

const maxBytes = 1024

// The versioned filename plus the four exact fields identify this store.
// Token-level field checks also reject case variants and duplicate keys.
func (s *Store) read() (p Preferences, e error) {
	e = retrySharing(func() error {
		p, e = s.readOnce()
		return e
	})
	return p, e
}

func (s *Store) readOnce() (Preferences, error) {
	if _, e := inspectDir(s.root); e != nil {
		return Preferences{}, e
	}
	// If someone has removed or replaced the lock, this handle can no longer
	// serialize against other writers. Never write through the old store.
	held, e := s.lock.Stat()
	if e != nil {
		return Preferences{}, e
	}
	visible, e := s.root.Lstat(lockName)
	if errors.Is(e, os.ErrNotExist) {
		return Preferences{}, ErrCorrupt
	}
	if e != nil {
		return Preferences{}, e
	}
	if !visible.Mode().IsRegular() || !os.SameFile(held, visible) || !privateOwner(held) || !singleLink(s.lock, held) {
		return Preferences{}, ErrCorrupt
	}
	f, e := openPrivate(s.root, stateName, os.O_RDONLY)
	if errors.Is(e, os.ErrNotExist) {
		return Preferences{}, fmt.Errorf("%w: snapshot missing", ErrCorrupt)
	}
	if e != nil {
		return Preferences{}, e
	}
	defer f.Close()
	b, e := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if e != nil {
		return Preferences{}, e
	}
	if len(b) > maxBytes {
		return Preferences{}, ErrCorrupt
	}
	return decode(b)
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

func (s *Store) write(p Preferences) (published bool, err error) {
	b, e := json.Marshal(struct {
		Version int `json:"version"`
		Preferences
	}{1, p})
	if e != nil {
		return false, e
	}
	f, e := s.root.OpenFile(stageName, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if e != nil {
		return false, e
	}
	defer func() {
		if !published {
			_ = s.root.Remove(stageName)
		}
	}()
	_, e = f.Write(append(b, '\n'))
	if e == nil {
		e = f.Sync()
	}
	if e = errors.Join(e, f.Close()); e != nil {
		return false, e
	}
	// Both names are single components of this pinned root. No copy/delete
	// fallback: platforms that cannot replace an existing file must fail.
	if e = retrySharing(func() error { return s.root.Rename(stageName, stateName) }); e != nil {
		return false, e
	}
	if e = syncRoot(s.root); e != nil {
		return true, errors.Join(ErrDurability, e)
	}
	return true, nil
}
