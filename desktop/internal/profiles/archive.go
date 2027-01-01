package profiles

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
)

const (
	backupName    = "legacy-export.v1.sealed"
	archiveName   = "profiles.v1.sealed"
	archiveHeader = "OpenBrowser-ProfileArchive-1\n"
)

// ImportLegacyExport validates an entire legacy export before creating files,
// saves an authenticated byte-for-byte backup, then publishes the records as
// one atomic batch. The caller supplies an app-owned directory and a stable
// key from its OS credential store, never a password or a renderer value.
// Existing profile archives are never replaced. Retrying an interrupted import
// after the backup was published requires that the input match it exactly.
func ImportLegacyExport(ctx context.Context, sourcePath, destinationDir string, key []byte) (Summary, error) {
	if e := ctx.Err(); e != nil {
		return Summary{}, e
	}
	a, err := newAEAD(key)
	if err != nil {
		return Summary{}, err
	}
	raw, err := readBounded(sourcePath, maxBytes)
	if err != nil {
		return Summary{}, err
	}
	rows, err := parseExchange(raw)
	if err != nil {
		return Summary{}, err
	}
	if err = ctx.Err(); err != nil {
		return Summary{}, err
	}
	if err = os.MkdirAll(destinationDir, 0700); err != nil {
		return Summary{}, err
	}
	// Temp-file publication assumes the chosen application directory isn't a
	// symlink or writable by another Unix account. OS ACLs on Windows are
	// inherited from the application-owned per-user data root.
	info, err := os.Lstat(destinationDir)
	if err != nil {
		return Summary{}, err
	}
	if !info.IsDir() || (runtime.GOOS != "windows" && info.Mode().Perm()&0022 != 0) {
		return Summary{}, errors.New("profile archive requires a private application directory")
	}
	target := filepath.Join(destinationDir, archiveName)
	if _, err = os.Lstat(target); err == nil {
		return Summary{}, ErrDestinationExists
	} else if !errors.Is(err, os.ErrNotExist) {
		return Summary{}, err
	}
	backup := filepath.Join(destinationDir, backupName)
	if err = publish(ctx, backup, seal(a, backupName, raw)); errors.Is(err, os.ErrExist) {
		prior, e := openSealed(a, backup, backupName, maxBytes)
		if e != nil || !bytes.Equal(prior, raw) {
			return Summary{}, ErrBackupMismatch
		}
	} else if err != nil {
		return Summary{}, err
	}
	// Preserve every field and numeric lexeme, with no random generation.
	// Raw objects are already valid JSON. Appending them directly avoids HTML
	// escaping amplification and keeps archive size bounded by exchange input.
	body := []byte{'['}
	for i, r := range rows {
		if i != 0 {
			body = append(body, ',')
		}
		body = append(body, r.Raw...)
	}
	body = append(body, ']')
	if err = publish(ctx, target, seal(a, archiveName, body)); errors.Is(err, os.ErrExist) {
		return Summary{}, ErrDestinationExists
	} else if err != nil {
		return Summary{}, err
	}
	return Summary{Count: len(rows)}, nil
}

// ReadImported is non-mutating; reopening never regenerates or edits records.
func ReadImported(dir string, key []byte) ([]Record, error) {
	a, err := newAEAD(key)
	if err != nil {
		return nil, err
	}
	b, err := openSealed(a, filepath.Join(dir, archiveName), archiveName, maxBytes)
	if err != nil {
		return nil, err
	}
	// The archive was validated before publishing. Recheck its structure on
	// read rather than treating local data as already trusted.
	d := json.NewDecoder(bytes.NewReader(b))
	t, e := d.Token()
	if e != nil || t != json.Delim('[') {
		return nil, ErrInvalidExchange
	}
	rows := make([]Record, 0)
	ids := map[string]bool{}
	for d.More() {
		var raw json.RawMessage
		if len(rows) >= maxProfiles || d.Decode(&raw) != nil {
			return nil, ErrInvalidExchange
		}
		r, ok := readRecord(raw)
		if !ok || ids[r.ID] {
			return nil, ErrInvalidExchange
		}
		ids[r.ID] = true
		rows = append(rows, r)
	}
	t, e = d.Token()
	if e != nil || t != json.Delim(']') {
		return nil, ErrInvalidExchange
	}
	if _, e = d.Token(); e != io.EOF {
		return nil, ErrInvalidExchange
	}
	return rows, nil
}

// ReadOriginal returns the exact pre-migration export bytes, including its
// BOM/whitespace if present. Do not log these bytes or return them to the UI.
func ReadOriginal(dir string, key []byte) ([]byte, error) {
	a, err := newAEAD(key)
	if err != nil {
		return nil, err
	}
	return openSealed(a, filepath.Join(dir, backupName), backupName, maxBytes)
}

func newAEAD(key []byte) (cipher.AEAD, error) {
	if len(key) != 32 {
		return nil, errors.New("profile archive requires a 32-byte storage key")
	}
	block, e := aes.NewCipher(key)
	if e != nil {
		return nil, e
	}
	return cipher.NewGCMWithRandomNonce(block)
}

func seal(a cipher.AEAD, role string, b []byte) []byte {
	return a.Seal([]byte(archiveHeader), nil, b, []byte(archiveHeader+role))
}
func openSealed(a cipher.AEAD, path, role string, limit int64) ([]byte, error) {
	b, e := readBounded(path, limit+int64(len(archiveHeader)+a.Overhead()))
	if e != nil {
		return nil, e
	}
	if !bytes.HasPrefix(b, []byte(archiveHeader)) {
		return nil, errors.New("unrecognized profile archive")
	}
	body, e := a.Open(nil, nil, b[len(archiveHeader):], []byte(archiveHeader+role))
	if e != nil {
		return nil, errors.New("unable to authenticate profile archive")
	}
	return body, nil
}

func readBounded(path string, limit int64) ([]byte, error) {
	pre, e := os.Lstat(path)
	if e != nil {
		return nil, e
	}
	if !pre.Mode().IsRegular() || pre.Size() > limit {
		return nil, errors.New("invalid profile file type or size")
	}
	f, e := openRegular(path)
	if e != nil {
		return nil, e
	}
	defer f.Close()
	start, e := f.Stat()
	if e != nil {
		return nil, e
	}
	if !os.SameFile(pre, start) || !start.Mode().IsRegular() || start.Size() > limit {
		return nil, errors.New("profile file changed during open")
	}
	b, e := io.ReadAll(io.LimitReader(f, limit+1))
	if e != nil {
		return nil, e
	}
	end, e := f.Stat()
	if e != nil {
		return nil, e
	}
	current, e := os.Lstat(path)
	if e != nil {
		return nil, e
	}
	if !os.SameFile(end, current) || int64(len(b)) != start.Size() || end.Size() != start.Size() || !end.ModTime().Equal(start.ModTime()) {
		return nil, errors.New("profile file changed during read")
	}
	return b, nil
}

// Hard-link publication is same-filesystem, atomic, and unlike Rename cannot
// replace an existing destination. Unsupported filesystems fail closed.
func publish(ctx context.Context, target string, b []byte) error {
	if e := ctx.Err(); e != nil {
		return e
	}
	dir := filepath.Dir(target)
	f, e := os.CreateTemp(dir, ".profile-migration-*")
	if e != nil {
		return e
	}
	defer os.Remove(f.Name())
	if _, e = f.Write(b); e != nil {
		f.Close()
		return e
	}
	if e = f.Sync(); e != nil {
		f.Close()
		return e
	}
	if e = f.Close(); e != nil {
		return e
	}
	if e = ctx.Err(); e != nil {
		return e
	}
	if e = os.Link(f.Name(), target); e != nil {
		return e
	}
	// Windows does not expose directory fsync through os.File.Sync.
	if runtime.GOOS != "windows" {
		d, e := os.Open(dir)
		if e != nil {
			return fmt.Errorf("published %s; directory durability unconfirmed: %w", filepath.Base(target), e)
		}
		defer d.Close()
		if e = d.Sync(); e != nil {
			return fmt.Errorf("published %s; directory durability unconfirmed: %w", filepath.Base(target), e)
		}
	}
	return nil
}
