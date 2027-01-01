//go:build !windows && !linux && !darwin

package kernels

import (
	"errors"
	"os"
)

func tryLock(*os.File) (bool, error) {
	return false, errors.New("cache locking unsupported on this platform")
}
