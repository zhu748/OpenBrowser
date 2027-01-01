//go:build linux

package kernels

import "golang.org/x/sys/unix"

func versionPairFreeBytes(path string) (uint64, error) {
	var st unix.Statfs_t
	if err := unix.Statfs(path, &st); err != nil {
		return 0, err
	}
	if st.Bsize <= 0 || uint64(st.Bavail) > ^uint64(0)/uint64(st.Bsize) {
		return 0, errVersionPairSpace
	}
	return uint64(st.Bavail) * uint64(st.Bsize), nil
}
