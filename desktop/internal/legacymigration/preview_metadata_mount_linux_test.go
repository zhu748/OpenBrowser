//go:build linux

package legacymigration

import (
	"errors"
	"os"
	"testing"
)

func TestLinuxPreviewMetadataMountLayoutRefusesSubordinateAliases(t *testing.T) {
	base := "11 1 0:7 / / rw - tmpfs tmpfs rw\n"
	for _, v := range []struct {
		name                   string
		a, b                   uint64
		source, target, layout string
		ok                     bool
	}{
		{"same held mount", 11, 11, "/test/source", "/test/destination", base, true},
		{"same mount and escaped source", 11, 11, "/test/source name", "/test/destination", base, true},
		{"different bind mount", 11, 12, "/test/source", "/elsewhere/alias", base + "12 11 0:7 /test/source/browser-data/subtree /elsewhere/alias rw - tmpfs tmpfs rw\n", false},
		{"source subordinate mount", 11, 11, "/test/source", "/test/destination", base + "12 11 0:7 /test/destination /test/source/browser-data/subtree rw - tmpfs tmpfs rw\n", false},
		{"escaped subordinate", 11, 11, "/test/source name", "/test/destination", base + "12 11 0:7 /hidden /test/source\\040name/other rw - tmpfs tmpfs rw\n", false},
		{"unicode whitespace subordinate", 11, 11, "/test/source name", "/test/destination", base + "12 11 0:7 /hidden /test/source name/other rw - tmpfs tmpfs rw\n", false},
		{"duplicate selected mount", 11, 11, "/test/source", "/test/destination", base + base, false},
		{"unknown mount id", 12, 12, "/test/source", "/test/destination", base, false},
		{"malformed namespace record", 11, 11, "/test/source", "/test/destination", base + "broken\n", false},
	} {
		t.Run(v.name, func(t *testing.T) {
			if got := linuxPreviewMountLayout(v.a, v.b, v.source, v.target, v.layout); got != v.ok {
				t.Fatal("incorrect namespace overlap decision")
			}
		})
	}
}

func TestPreviewMetadataSQLitePublicationRejectsWorldReadableTarget(t *testing.T) {
	s, _, _ := previewMetadataFixture(t)
	dst := privateDir(t)
	if e := os.Chmod(dst, 0755); e != nil {
		t.Fatal(e)
	}
	defer os.Chmod(dst, 0700)
	if r, e := PublishPreviewMetadataSQLite(t.Context(), previewCandidate(t, s), dst, true); !errors.Is(e, ErrDestination) || r.Filename != "" {
		t.Fatal("non-private target accepted", e)
	}
	checkNoTarget(t, dst)
}
