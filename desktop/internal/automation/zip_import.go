package automation

import (
	"archive/zip"
	"bytes"
	"fmt"
	"io"
	"path"
	"strings"
)

const (
	maxSkillZipFiles = 16
	maxSkillZipTotal = 2 * 1024 * 1024
)

// ImportSkillZip parses a bounded local ZIP archive containing SKILL.md (or
// the first .md/.txt/.json file) without extracting anything to disk.
func (s *Store) ImportSkillZip(fallbackName string, data []byte) (Skill, error) {
	if len(data) == 0 || len(data) > maxSkillZipTotal {
		return Skill{}, fmt.Errorf("%w: zip size exceeds limit", ErrInvalid)
	}
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return Skill{}, fmt.Errorf("%w: invalid zip archive", ErrInvalid)
	}
	if len(zr.File) > maxSkillZipFiles {
		return Skill{}, fmt.Errorf("%w: too many entries in zip", ErrInvalid)
	}
	var chosen *zip.File
	var total uint64
	for _, f := range zr.File {
		if f.FileInfo().IsDir() {
			continue
		}
		clean := path.Clean(strings.ReplaceAll(f.Name, "\\", "/"))
		if strings.HasPrefix(clean, "..") || strings.HasPrefix(clean, "/") {
			return Skill{}, fmt.Errorf("%w: invalid path in zip", ErrInvalid)
		}
		total += f.UncompressedSize64
		if total > maxSkillZipTotal {
			return Skill{}, fmt.Errorf("%w: expanded zip exceeds limit", ErrInvalid)
		}
		base := strings.ToLower(path.Base(clean))
		if base == "skill.md" {
			chosen = f
			break
		}
		if chosen == nil && (strings.HasSuffix(base, ".md") || strings.HasSuffix(base, ".txt") || strings.HasSuffix(base, ".json")) {
			chosen = f
		}
	}
	if chosen == nil {
		return Skill{}, fmt.Errorf("%w: no SKILL.md or markdown/text file found in archive", ErrInvalid)
	}
	rc, err := chosen.Open()
	if err != nil {
		return Skill{}, err
	}
	defer rc.Close()
	body, err := io.ReadAll(io.LimitReader(rc, MaxSkillBytes+1))
	if err != nil {
		return Skill{}, err
	}
	if len(body) > MaxSkillBytes {
		return Skill{}, fmt.Errorf("%w: skill content too large", ErrInvalid)
	}
	name := strings.TrimSpace(fallbackName)
	if name == "" {
		dir := path.Dir(strings.ReplaceAll(chosen.Name, "\\", "/"))
		if dir != "." && dir != "/" {
			name = path.Base(dir)
		} else {
			base := path.Base(chosen.Name)
			name = strings.TrimSuffix(base, path.Ext(base))
		}
	}
	return s.SaveSkill(name, string(body), "zip")
}
