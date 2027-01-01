//go:build !windows

package main

import (
	"os"
	"testing"
)

func privateDirectory(t *testing.T) string {
	t.Helper()
	p := t.TempDir()
	if e := os.Chmod(p, 0700); e != nil {
		t.Fatal(e)
	}
	return p
}
