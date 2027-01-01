//go:build windows

package legacymigration

import (
	"os"
	"strings"
	"syscall"

	"golang.org/x/sys/windows"
)

func previewMetadataAncestorSafe(i os.FileInfo) bool {
	if i == nil || !i.IsDir() || i.Mode()&os.ModeSymlink != 0 {
		return false
	}
	a, ok := i.Sys().(*syscall.Win32FileAttributeData)
	return ok && a.FileAttributes&syscall.FILE_ATTRIBUTE_REPARSE_POINT == 0
}

// A normalized path from each held handle on its actual volume GUID avoids
// relying on a DOS drive alias. Both must be on the same verified volume;
// junction/reparse ancestors are separately refused.
func previewVolumePath(f *os.File) (windows.GUID, []string, bool) {
	var zero windows.GUID
	if _, ok := backupWindowsInfo(f, true); !ok {
		return zero, nil, false
	}
	buffer := make([]uint16, 32768)
	const volumeNameGUID = 1
	n, e := windows.GetFinalPathNameByHandle(windows.Handle(f.Fd()), &buffer[0], uint32(len(buffer)), volumeNameGUID)
	if e != nil || n == 0 || n >= uint32(len(buffer)) {
		return zero, nil, false
	}
	path := windows.UTF16ToString(buffer[:n])
	const prefix = `\\?\Volume`
	if !strings.HasPrefix(path, prefix) {
		return zero, nil, false
	}
	rest := path[len(prefix):]
	i := strings.IndexByte(rest, '\\')
	if i < 0 {
		return zero, nil, false
	}
	guid, e := windows.GUIDFromString(rest[:i])
	if e != nil {
		return zero, nil, false
	}
	parts := strings.Split(rest[i+1:], "\\")
	if len(parts) == 0 {
		return zero, nil, false
	}
	for _, part := range parts {
		if part == "" || part == "." || part == ".." {
			return zero, nil, false
		}
	}
	return guid, parts, true
}
func windowsGUIDPathWithin(parent, child []string) bool {
	if len(parent) > len(child) {
		return false
	}
	for i, p := range parent {
		if !strings.EqualFold(p, child[i]) {
			return false
		}
	}
	return true
}
func samePreviewExportMount(_, _ string, source, destination *os.File) bool {
	a, ap, aok := previewVolumePath(source)
	b, bp, bok := previewVolumePath(destination)
	return aok && bok && a == b && !windowsGUIDPathWithin(ap, bp) && !windowsGUIDPathWithin(bp, ap)
}
