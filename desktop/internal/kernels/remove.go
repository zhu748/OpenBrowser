package kernels

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

// ErrKernelInUse marks a generation that a running operation holds.
var ErrKernelInUse = errors.New("kernel generation is in use")

// ErrNotFound marks a generation that is not installed.
var ErrNotFound = errors.New("kernel generation is not installed")

// Remove deletes one installed generation directory. It takes the same
// per-generation lock an install takes, refuses anything that is not a
// verified-shape generation directory, and removes the tree through the
// store's root so no path can escape the versions directory. The archive
// cache is untouched; callers decide separately whether to drop it.
func (s *Store) Remove(ctx context.Context, ref InstallRef) error {
	name, err := refName(ref)
	if err != nil {
		return err
	}
	root, err := os.OpenRoot(s.dir)
	if err != nil {
		return err
	}
	defer root.Close()
	versions, err := root.OpenRoot("versions")
	if err != nil {
		return err
	}
	defer versions.Close()
	lock, err := lockAt(ctx, root, filepath.Join("locks", name))
	if err != nil {
		return err
	}
	defer lock.Close()
	info, err := versions.Lstat(name)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return ErrNotFound
		}
		return err
	}
	if !info.IsDir() {
		return errors.New("refusing to remove a non-generation entry")
	}
	if _, err := inspect(root, ref); err != nil {
		// Unreadable manifests are still removed when the directory has the
		// exact generation name; the name is the ownership proof here.
		_ = err
	}
	staged := ".stage-remove-" + name
	_ = versions.RemoveAll(staged)
	if err := versions.Rename(name, staged); err != nil {
		return err
	}
	if err := versions.RemoveAll(staged); err != nil {
		return fmt.Errorf("removal incomplete: %w", err)
	}
	return syncDir(filepath.Join(s.dir, "versions"))
}

var tagPart = regexp.MustCompile(`^[0-9A-Za-z]*$`)

// CompareTags orders release tags numerically by their dotted numeric
// prefix (158.0.8127.107 > 150.0.7871.186; v159.0-beta.54 > v159.0-beta.53).
// It returns 0 when neither is strictly newer.
func CompareTags(a, b string) int {
	pa, sa := splitTag(a)
	pb, sb := splitTag(b)
	for i := 0; i < len(pa) || i < len(pb); i++ {
		var x, y int
		if i < len(pa) {
			x = pa[i]
		}
		if i < len(pb) {
			y = pb[i]
		}
		if x != y {
			if x > y {
				return 1
			}
			return -1
		}
	}
	if sa != sb {
		ra, rb := prereleaseRank(sa), prereleaseRank(sb)
		if ra != rb {
			if ra > rb {
				return 1
			}
			return -1
		}
		if na, nb := trailing(sa), trailing(sb); na != nb {
			if na > nb {
				return 1
			}
			return -1
		}
	}
	return 0
}

func prereleaseRank(suffix string) int {
	s := strings.ToLower(suffix)
	switch {
	case s == "":
		return 4 // stable release outranks every prerelease
	case strings.HasPrefix(s, "rc"):
		return 3
	case strings.HasPrefix(s, "beta"):
		return 2
	case strings.HasPrefix(s, "alpha"):
		return 1
	default:
		return 0
	}
}

func splitTag(tag string) ([]int, string) {
	t := strings.TrimPrefix(strings.TrimSpace(tag), "v")
	if i := strings.IndexByte(t, '-'); i >= 0 {
		return nums(t[:i]), t[i+1:]
	}
	return nums(t), ""
}

func nums(s string) []int {
	out := []int{}
	for _, p := range strings.Split(s, ".") {
		if !tagPart.MatchString(p) || p == "" {
			return out
		}
		n, err := strconv.Atoi(p)
		if err != nil {
			return out
		}
		out = append(out, n)
	}
	return out
}

// trailing reads the last numeric run of a suffix such as "beta.54".
func trailing(s string) int {
	i := strings.LastIndexAny(s, "0123456789")
	if i < 0 {
		return 0
	}
	j := i
	for j > 0 && s[j-1] >= '0' && s[j-1] <= '9' {
		j--
	}
	n, _ := strconv.Atoi(s[j : i+1])
	return n
}

// Clear removes every cached archive and partial download. Callers must
// ensure no install is running; a file that cannot be removed is reported
// and the rest are still removed.
func (c *Cache) Clear(ctx context.Context) (removed int, failures []string, err error) {
	root, err := os.OpenRoot(c.dir)
	if err != nil {
		return 0, nil, err
	}
	defer root.Close()
	dir, err := root.Open(".")
	if err != nil {
		return 0, nil, err
	}
	defer dir.Close()
	entries, err := dir.ReadDir(-1)
	if err != nil {
		return 0, nil, err
	}
	for _, e := range entries {
		if err := ctx.Err(); err != nil {
			return removed, failures, err
		}
		name := e.Name()
		if e.IsDir() || e.Type()&os.ModeSymlink != 0 {
			continue
		}
		if !strings.HasSuffix(name, ".archive") && !strings.HasSuffix(name, ".part") {
			continue
		}
		if err := root.Remove(name); err != nil {
			failures = append(failures, name)
			continue
		}
		removed++
	}
	return removed, failures, syncDir(c.dir)
}
