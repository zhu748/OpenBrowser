package kernels

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
)

type treeEntry struct {
	Path, Kind, Digest string
	Size               int64
	Mode               uint32
}

// Hash deterministic records for *every* package path, including its name,
// permissions and links. The expected tree digest records what a verified
// official archive expanded to; it is not an independent publisher signature.
func treeHash(ctx context.Context, root *os.Root) (string, error) {
	digest, _, err := measuredTreeHash(ctx, root)
	return digest, err
}

// Compute logical regular-file bytes during the existing authenticated walk.
// No second directory scan and no dependence on optional historical manifest fields.
func measuredTreeHash(ctx context.Context, root *os.Root) (string, int64, error) {
	h := sha256.New()
	enc := json.NewEncoder(h)
	var total int64
	err := walkKernelTree(ctx, root, func(name string, fi os.FileInfo) error {
		if name == "." {
			return nil
		}
		rec := treeEntry{Path: name, Mode: uint32(fi.Mode().Perm())}
		path := filepath.FromSlash(name)
		switch {
		case fi.Mode().IsDir():
			rec.Kind = "dir"
		case fi.Mode()&fs.ModeSymlink != 0:
			rec.Kind = "link"
			s, e := root.Readlink(path)
			if e != nil {
				return e
			}
			visible, e := root.Lstat(path)
			if e != nil || !sameTreeEntry(fi, visible) || len(s) > 4096 {
				return errors.Join(ErrIntegrity, e)
			}
			rec.Digest = filepath.ToSlash(s)
		case fi.Mode().IsRegular():
			rec.Kind = "file"
			rec.Size = fi.Size()
			if rec.Size < 0 || rec.Size > maxEntry || rec.Size > maxExpanded-total {
				return errors.New("tree size limit exceeded")
			}
			total += rec.Size
			f, e := root.Open(path)
			if e != nil {
				return e
			}
			opened, e := f.Stat()
			if e != nil || !sameTreeEntry(fi, opened) {
				return errors.Join(ErrIntegrity, e, f.Close())
			}
			fh := sha256.New()
			n, e := io.Copy(fh, contextReader{ctx, io.LimitReader(f, rec.Size+1)})
			final, statErr := f.Stat()
			visible, nameErr := root.Lstat(path)
			ce := f.Close()
			if e != nil {
				return e
			}
			if h := errors.Join(ce, statErr, nameErr); h != nil {
				return h
			}
			if n != rec.Size || !sameTreeEntry(fi, final) || !sameTreeEntry(fi, visible) {
				return errors.Join(ErrIntegrity, errors.New("file changed during verification"))
			}
			rec.Digest = hex.EncodeToString(fh.Sum(nil))
		default:
			return errors.New("unexpected type in installed payload")
		}
		return enc.Encode(rec)
	})
	if err != nil {
		return "", 0, err
	}
	return hex.EncodeToString(h.Sum(nil)), total, nil
}

func sameTreeEntry(a, b os.FileInfo) bool {
	return a != nil && b != nil && os.SameFile(a, b) && a.Mode() == b.Mode() && a.Size() == b.Size() && a.ModTime().Equal(b.ModTime())
}
func verify(ctx context.Context, root *os.Root, m Installed) error {
	_, err := verifiedPayloadBytes(ctx, root, m)
	return err
}
func verifiedPayloadBytes(ctx context.Context, root *os.Root, m Installed) (int64, error) {
	name, e := refName(m.Ref)
	if e != nil {
		return 0, e
	}
	payload, e := root.OpenRoot(filepath.Join("versions", name, "payload"))
	if e != nil {
		return 0, e
	}
	defer payload.Close()
	digest, bytes, e := measuredTreeHash(ctx, payload)
	if e != nil {
		return 0, e
	}
	if digest != m.TreeSHA256 {
		return 0, fmt.Errorf("installed payload was changed: %w", ErrIntegrity)
	}
	return bytes, nil
}
func (s *Store) Verify(ctx context.Context, ref InstallRef) (Installed, error) {
	root, e := os.OpenRoot(s.dir)
	if e != nil {
		return Installed{}, e
	}
	defer root.Close()
	m, e := inspect(root, ref)
	if e != nil {
		return Installed{}, e
	}
	if m.VerifiedPayloadBytes, e = verifiedPayloadBytes(ctx, root, m); e != nil {
		return Installed{}, e
	}
	m.Integrity = "verified"
	return m, nil
}
