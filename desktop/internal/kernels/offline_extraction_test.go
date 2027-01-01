package kernels

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// Opt-in verification of the two exact official Linux archives already
// downloaded during the migration preview acceptance. No network or browser
// execution. Extraction is into t.TempDir and compared against the previously
// recorded payload tree digests; the input artifacts are only read.
func TestOfflineVerifiedArchiveExtraction(t *testing.T) {
	dir := os.Getenv("OPENBROWSER_OFFLINE_ARCHIVE_DIR")
	if dir == "" {
		t.Skip("set OPENBROWSER_OFFLINE_ARCHIVE_DIR to the two verified local archives")
	}
	if HostPlatform() != (Platform{"linux", "amd64"}) {
		t.Skip("offline fixtures are Linux amd64 releases")
	}
	for _, tt := range []struct {
		kernel        KernelID
		archive, tree string
		size          int64
		format        string
	}{
		{FingerprintChromium, "c2a1f0aae7e04b66a9e3603275399a15c56fc701658fd9a563e0e075c8050963", "c296e527fd6a53647aa75ab3c13acc7d7225f883c63f7265e367e7388b2c750d", 167293320, "tar.xz"},
		{Camoucat, "120c0be0073fb6918fd4af8b0c643cc43454146e39546c59b9b2ae41881e4336", "714a52225b64f06c3728dca4e7ca0ce5fcfe737cb531b58f3f4852d1f2b2ef22", 1736981392, "zip"},
	} {
		t.Run(string(tt.kernel), func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Minute)
			defer cancel()
			f, e := os.Open(filepath.Join(dir, tt.archive+".archive"))
			if e != nil {
				t.Fatal(e)
			}
			defer f.Close()
			if e = checkArchiveDescriptor(f, tt.size); e != nil {
				t.Fatal(e)
			}
			h := sha256.New()
			n, e := io.Copy(h, contextReader{ctx, io.NewSectionReader(f, 0, tt.size)})
			if e != nil || n != tt.size || hex.EncodeToString(h.Sum(nil)) != tt.archive {
				t.Fatal("offline input archive digest mismatch", e)
			}
			root, e := os.OpenRoot(t.TempDir())
			if e != nil {
				t.Fatal(e)
			}
			defer root.Close()
			switch tt.format {
			case "zip":
				e = extractZIPFile(ctx, f, tt.size, root)
			case "tar.xz":
				e = extractXZFile(ctx, f, tt.size, root)
			}
			if e != nil {
				t.Fatal("bounded extraction rejected official archive", e)
			}
			entry, e := discover(ctx, root, tt.kernel, HostPlatform())
			if e != nil {
				t.Fatal(e)
			}
			if e = root.Chmod(filepath.FromSlash(entry), 0755); e != nil {
				t.Fatal(e)
			}
			got, e := treeHash(ctx, root)
			if e != nil || got != tt.tree {
				t.Fatal("official expanded tree differs", got, e)
			}
			t.Logf("%s: exact archive SHA-256 and expanded payload tree SHA-256 match; native executable not launched", tt.kernel)
		})
	}
}
