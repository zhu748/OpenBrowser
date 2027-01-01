//go:build windows

package main

import "testing"

func migrationGroupPrivateFixture(t *testing.T) string {
	t.Helper()
	return previewFixture(t, "")
}
