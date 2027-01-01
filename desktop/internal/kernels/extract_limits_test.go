package kernels

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func zip64Fixture(t *testing.T, base []byte, count uint64) []byte {
	t.Helper()
	if len(base) < 22 || binary.LittleEndian.Uint32(base[len(base)-22:]) != 0x06054b50 {
		t.Fatal("expected commentless standard ZIP")
	}
	end := bytes.Clone(base[len(base)-22:])
	prefix := base[:len(base)-22]
	put16, put32, put64 := binary.LittleEndian.PutUint16, binary.LittleEndian.PutUint32, binary.LittleEndian.PutUint64
	var z64 [56]byte
	put32(z64[:], 0x06064b50)
	put64(z64[4:], 44)
	put16(z64[12:], 45)
	put16(z64[14:], 45)
	put64(z64[24:], count)
	put64(z64[32:], count)
	put64(z64[40:], uint64(binary.LittleEndian.Uint32(end[12:])))
	put64(z64[48:], uint64(binary.LittleEndian.Uint32(end[16:])))
	var locator [20]byte
	put32(locator[:], 0x07064b50)
	put64(locator[8:], uint64(len(prefix)))
	put32(locator[16:], 1)
	put16(end[8:], 0xffff)
	put16(end[10:], 0xffff)
	put32(end[12:], 0xffffffff)
	put32(end[16:], 0xffffffff)
	out := append(bytes.Clone(prefix), z64[:]...)
	out = append(out, locator[:]...)
	return append(out, end...)
}

func TestZIPDirectoryPreflightBeforeAllocation(t *testing.T) {
	one := zipBytes(t, zipEntry{"file", []byte("synthetic"), 0644})
	two := zipBytes(t, zipEntry{"first", []byte("1"), 0644}, zipEntry{"second", []byte("2"), 0644})
	ctx := context.Background()
	check := func(b []byte) error { return preflightZIP(ctx, bytes.NewReader(b), int64(len(b))) }
	if e := check(one); e != nil {
		t.Fatal(e)
	}
	z64 := zip64Fixture(t, one, 1)
	if e := check(z64); e != nil {
		t.Fatal("bounded ZIP64 rejected", e)
	}
	if out, e := testZipExtract(t, z64); e != nil {
		t.Fatal("valid ZIP64 extraction failed", e)
	} else if got, e := os.ReadFile(filepath.Join(out, "file")); e != nil || string(got) != "synthetic" {
		t.Fatal("wrong ZIP64 payload", e)
	}
	for _, tc := range []struct {
		name string
		data []byte
	}{
		{"oversized ZIP64 advertised count", zip64Fixture(t, one, maxFiles+1)},
		{"lying ZIP64 count", zip64Fixture(t, two, 1)},
		{"ZIP64 record with overflowing count", zip64Fixture(t, one, ^uint64(0))},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if e := check(tc.data); e == nil {
				t.Fatal("oversized or inconsistent directory accepted")
			}
		})
	}
	for _, tc := range []struct {
		name   string
		mutate func([]byte)
	}{
		{"standard count lies", func(b []byte) {
			end := b[len(b)-22:]
			binary.LittleEndian.PutUint16(end[8:], 1)
			binary.LittleEndian.PutUint16(end[10:], 1)
		}},
		{"multi-volume", func(b []byte) { binary.LittleEndian.PutUint16(b[len(b)-22+4:], 1) }},
		{"central record too long", func(b []byte) {
			end := b[len(b)-22:]
			offset := binary.LittleEndian.Uint32(end[16:])
			binary.LittleEndian.PutUint16(b[offset+28:], 65535)
		}},
		{"central bytes oversized", func(b []byte) { binary.LittleEndian.PutUint32(b[len(b)-22+12:], uint32(maxZipDirectoryBytes+1)) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			b := bytes.Clone(two)
			tc.mutate(b)
			if e := check(b); e == nil {
				t.Fatal("malformed directory accepted")
			}
		})
	}
	// A fake EOCD within the real comment must not be skipped by preflight
	// while archive/zip selects it and trusts its unchecked fields.
	var buf bytes.Buffer
	w := zip.NewWriter(&buf)
	f, e := w.Create("one")
	if e != nil {
		t.Fatal(e)
	}
	_, _ = io.WriteString(f, "data")
	fake := make([]byte, 23)
	binary.LittleEndian.PutUint32(fake, 0x06054b50)
	fake[22] = 'x'
	if e = w.SetComment(string(fake)); e != nil {
		t.Fatal(e)
	}
	if e = w.Close(); e != nil {
		t.Fatal(e)
	}
	if e = check(buf.Bytes()); e == nil {
		t.Fatal("ambiguous nested EOCD accepted")
	}
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	if e = preflightZIP(canceled, bytes.NewReader(one), int64(len(one))); !errors.Is(e, context.Canceled) {
		t.Fatal("ZIP scan did not honor cancellation", e)
	}
}

func TestArchiveImplicitPathIndexLimits(t *testing.T) {
	ctx := context.Background()
	tree := newTree(ctx, nil)
	if _, e := tree.record(strings.Repeat("x/", maxPathDepth)+"file", false); e == nil || len(tree.seen) != 0 {
		t.Fatal("excess depth allocated path prefixes", e)
	}
	tree = newTree(ctx, nil)
	if _, e := tree.record("a/b/c", false); e != nil || len(tree.seen) != 3 || tree.pathIndexBytes != 2*(1+3+5) {
		t.Fatal("implicit parent accounting incorrect", e)
	}
	if _, e := tree.record("a/b/d", false); e != nil || len(tree.seen) != 4 || tree.pathIndexBytes != 2*(1+3+5+5) {
		t.Fatal("shared parents counted twice", e)
	}
	tree.pathIndexBytes = maxPathIndexBytes - 5
	if _, e := tree.record("new", false); e == nil {
		t.Fatal("path-index byte cap ignored")
	}
	if e := tree.link("link", "target", false); e == nil {
		t.Fatal("link target bypassed path-index byte cap")
	}
	tree = newTree(ctx, nil)
	if e := tree.link("link", strings.Repeat("./", maxPathDepth)+"target", false); e == nil {
		t.Fatal("deep raw link accepted")
	}

	// Simulate existing paths without constructing/copying archive payloads.
	tree = newTree(ctx, nil)
	for i := 0; i < maxTreePaths-1; i++ {
		p := fmt.Sprintf("existing-%d", i)
		tree.seen[p] = p
	}
	if _, e := tree.record("parent/child", false); e == nil || len(tree.seen) != maxTreePaths {
		t.Fatal("implicit directory count not bounded", e)
	}
}

func writeTarFixture(t *testing.T, name string, body []byte, format tar.Format) []byte {
	t.Helper()
	var b bytes.Buffer
	w := tar.NewWriter(&b)
	h := &tar.Header{Name: name, Mode: 0600, Size: int64(len(body)), Format: format}
	if e := w.WriteHeader(h); e != nil {
		t.Fatal(e)
	}
	if _, e := w.Write(body); e != nil {
		t.Fatal(e)
	}
	if e := w.Close(); e != nil {
		t.Fatal(e)
	}
	return b.Bytes()
}

type neverReader struct{}

func (neverReader) Read([]byte) (int, error) { panic("canceled TAR should not read the stream") }

func TestTARBudgetsIncludeHiddenHeadersAndWholeStream(t *testing.T) {
	ctx := context.Background()
	good := writeTarFixture(t, "plain", []byte("body"), tar.FormatUSTAR)
	root, e := os.OpenRoot(t.TempDir())
	if e != nil {
		t.Fatal(e)
	}
	defer root.Close()
	if e = extractTARWithLimits(ctx, bytes.NewReader(good), root, 16<<10, 4<<10); e != nil {
		t.Fatal("small TAR rejected", e)
	}
	// A GNU long-name is a metadata header consumed internally by Next().
	// Repeating valid hidden headers does not increment extractTree.entries.
	long := writeTarFixture(t, strings.Repeat("x", 120), []byte("body"), tar.FormatGNU)
	if len(long) < 1024 || long[156] != 'L' {
		t.Fatal("missing GNU long-name fixture")
	}
	metadata := long[:1024] // 512-byte special header + padded long-name
	hidden := append(bytes.Repeat(metadata, 6), good...)
	root2, e := os.OpenRoot(t.TempDir())
	if e != nil {
		t.Fatal(e)
	}
	defer root2.Close()
	if e = extractTARWithLimits(ctx, bytes.NewReader(hidden), root2, 16<<10, 4<<10); e == nil {
		t.Fatal("hidden metadata bypassed per-header budget")
	}
	if rows, e := fs.ReadDir(root2.FS(), "."); e != nil || len(rows) != 0 {
		t.Fatal("oversized hidden metadata reached extraction", e)
	}
	root3, e := os.OpenRoot(t.TempDir())
	if e != nil {
		t.Fatal(e)
	}
	defer root3.Close()
	payload := writeTarFixture(t, "large", bytes.Repeat([]byte("x"), 4096), tar.FormatUSTAR)
	if e = extractTARWithLimits(ctx, bytes.NewReader(payload), root3, 2048, 1024); e == nil {
		t.Fatal("total decoded TAR bytes unbounded")
	}
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	if e = extractTAR(canceled, neverReader{}, root3); !errors.Is(e, context.Canceled) {
		t.Fatal("TAR ignored cancellation", e)
	}
}

func TestZIPRangeAndPayloadBudgetBeforeWrites(t *testing.T) {
	original := zipBytes(t, zipEntry{"first", []byte("one"), 0644}, zipEntry{"second", []byte("two"), 0644})
	for _, tc := range []struct {
		name   string
		mutate func([]byte, int, int)
	}{
		{"entry compressed outside archive", func(b []byte, _, second int) { binary.LittleEndian.PutUint32(b[second+20:], uint32(len(b))) }},
		{"aggregate compressed input beyond archive", func(b []byte, first, second int) {
			// Each range individually fits the file, but their overlapping
			// declared data adds to more than the archive length.
			n := uint32(len(b) * 3 / 5)
			binary.LittleEndian.PutUint32(b[first+20:], n)
			binary.LittleEndian.PutUint32(b[second+20:], n)
		}},
		{"local header outside archive", func(b []byte, _, second int) { binary.LittleEndian.PutUint32(b[second+42:], uint32(len(b)+1)) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			b := bytes.Clone(original)
			first := int(binary.LittleEndian.Uint32(b[len(b)-22+16:]))
			s := binary.LittleEndian.Uint16
			second := first + 46 + int(s(b[first+28:])) + int(s(b[first+30:])) + int(s(b[first+32:]))
			tc.mutate(b, first, second)
			out, e := testZipExtract(t, b)
			if e == nil {
				t.Fatal("malformed data ranges accepted")
			}
			rows, e := os.ReadDir(out)
			if e != nil || len(rows) != 0 {
				t.Fatal("ZIP payload written before complete metadata validation", e)
			}
		})
	}
}
