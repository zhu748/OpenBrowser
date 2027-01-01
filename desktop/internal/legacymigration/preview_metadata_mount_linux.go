//go:build linux

package legacymigration

import (
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"golang.org/x/sys/unix"
)

func previewMetadataAncestorSafe(i os.FileInfo) bool {
	return i != nil && i.IsDir() && i.Mode()&os.ModeSymlink == 0
}

// A bind-mounted subtree has a distinct mount ID even when its filesystem
// device/inode looks shared. Both roots are held while comparing IDs. Also
// refuse visible subordinate mounts within the preview source namespace;
// otherwise a source mount could refer to the selected sibling elsewhere.
func samePreviewExportMount(sourcePath, destinationPath string, source, destination *os.File) bool {
	mount := func(f *os.File) (uint64, bool) {
		var info unix.Statx_t
		e := unix.Statx(int(f.Fd()), "", unix.AT_EMPTY_PATH|unix.AT_SYMLINK_NOFOLLOW, unix.STATX_MNT_ID, &info)
		return info.Mnt_id, e == nil && info.Mask&unix.STATX_MNT_ID != 0 && info.Mnt_id != 0
	}
	a, aok := mount(source)
	b, bok := mount(destination)
	if !aok || !bok || a != b {
		return false
	}
	f, e := os.Open("/proc/self/mountinfo")
	if e != nil {
		return false
	}
	defer f.Close()
	const maxMountInfo = 4 << 20
	raw, e := io.ReadAll(io.LimitReader(f, maxMountInfo+1))
	if e != nil || len(raw) > maxMountInfo {
		return false
	}
	return linuxPreviewMountLayout(a, b, sourcePath, destinationPath, string(raw))
}
func decodeMountPoint(raw string) (string, bool) {
	var out strings.Builder
	for i := 0; i < len(raw); i++ {
		if raw[i] != '\\' {
			out.WriteByte(raw[i])
			continue
		}
		if i+3 >= len(raw) {
			return "", false
		}
		switch raw[i : i+4] {
		case "\\040":
			out.WriteByte(' ')
		case "\\011":
			out.WriteByte('\t')
		case "\\012":
			out.WriteByte('\n')
		case "\\134":
			out.WriteByte('\\')
		default:
			return "", false
		}
		i += 3
	}
	path := out.String()
	return path, filepath.IsAbs(path) && filepath.Clean(path) == path
}
func linuxPreviewMountLayout(sourceID, targetID uint64, sourcePath, targetPath, info string) bool {
	if sourceID == 0 || sourceID != targetID || !filepath.IsAbs(sourcePath) || !filepath.IsAbs(targetPath) || !strings.HasSuffix(info, "\n") {
		return false
	}
	found := false
	for _, line := range strings.Split(strings.TrimSuffix(info, "\n"), "\n") {
		// Kernel fields use ASCII spaces. strings.Fields would split valid
		// non-ASCII whitespace in a mounted directory name and could miss it.
		fields := strings.Split(line, " ")
		for _, field := range fields {
			if field == "" || strings.ContainsAny(field, "\t\r") {
				return false
			}
		}
		if len(fields) < 10 {
			return false
		}
		id, e := strconv.ParseUint(fields[0], 10, 64)
		parent, pe := strconv.ParseUint(fields[1], 10, 64)
		if e != nil || id == 0 || pe != nil || parent == 0 {
			return false
		}
		if _, ok := decodeMountPoint(fields[3]); !ok {
			return false
		}
		separator := -1
		for n := 6; n < len(fields); n++ {
			if fields[n] == "-" {
				separator = n
				break
			}
		}
		if separator < 6 || separator+4 != len(fields) {
			return false
		}
		point, ok := decodeMountPoint(fields[4])
		if !ok {
			return false
		}
		if within(sourcePath, point) && point != sourcePath {
			return false
		}
		if id == sourceID {
			if found || !within(point, sourcePath) || !within(point, targetPath) {
				return false
			}
			found = true
		}
	}
	return found
}
