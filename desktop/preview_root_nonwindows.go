//go:build !windows

package main

import (
	"errors"
	"os"
	"path/filepath"
)

func preparePreviewRoot(root string) (string, error) {
	if err := os.MkdirAll(root, 0700); err != nil {
		return "", err
	}
	root, err := filepath.EvalSymlinks(root)
	if err != nil {
		return "", err
	}
	parent, err := os.Stat(root)
	if err != nil {
		return "", err
	}
	if !parent.IsDir() || !privatePreviewDirectory(parent) {
		return "", errors.New("unsafe preview data parent directory")
	}
	path := filepath.Join(root, "OpenBrowser-Migration-Preview")
	if err = os.MkdirAll(path, 0700); err != nil {
		return "", err
	}
	info, err := os.Lstat(path)
	if err != nil {
		return "", err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 || !privatePreviewDirectory(info) {
		return "", errors.New("unsafe preview data directory")
	}
	return path, nil
}
