//go:build !linux && !windows

package kernels

func versionPairFreeBytes(string) (uint64, error) { return 0, errVersionPairSpace }
