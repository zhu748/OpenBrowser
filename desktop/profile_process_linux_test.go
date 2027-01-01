//go:build linux

package main

import (
	"context"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

func TestFailedProcessManagerDoesNotCacheTypedNil(t *testing.T) {
	root := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", root)
	s, err := profiledb.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	a := NewApp(catalogFixture{})
	defer a.shutdown(context.Background())
	for i := 0; i < 2; i++ {
		m, err := a.processManager(s)
		if err == nil || m != nil || a.processes.manager != nil {
			t.Fatalf("failed initialization cached manager: %v %v", m, err)
		}
	}
}
