//go:build linux || darwin

package processes

import (
	"errors"
	"os"
)

func syncDir(root *os.Root) error {
	f, err := root.Open(".")
	if err != nil {
		return err
	}
	return errors.Join(f.Sync(), f.Close())
}
