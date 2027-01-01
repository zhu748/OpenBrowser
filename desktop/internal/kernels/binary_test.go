package kernels

import (
	"bytes"
	"compress/zlib"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
)

// Non-executed, synthetic file-format fixtures. Even the "valid" fixtures
// below are only bounded header/ABI exercises, not runnable programs.
func fixtureELF(arch string, names []byte, compressed bool, decoded uint64) []byte {
	le := littleEndian
	is64 := arch != "386"
	hsize, psize, ssize := 52, 32, 40
	machine := uint16(3)
	class := byte(1)
	if is64 {
		hsize, psize, ssize = 64, 56, 64
		class, machine = 2, 62
		if arch == "arm64" {
			machine = 183
		}
	}
	shoff := hsize + psize
	nameoff := shoff + 2*ssize
	var chsize int
	if compressed {
		chsize = 12
		if is64 {
			chsize = 24
		}
	}
	b := make([]byte, nameoff+chsize+len(names)+16)
	copy(b, []byte{0x7f, 'E', 'L', 'F', class, 1, 1})
	le.PutUint16(b[16:], 2)
	le.PutUint16(b[18:], machine)
	le.PutUint32(b[20:], 1)
	entry := uint64(0x400000 + len(b) - 16)
	prog := b[hsize:]
	section := b[shoff+ssize:]
	le.PutUint32(section[4:], 3)
	if is64 {
		le.PutUint64(b[24:], entry)
		le.PutUint64(b[32:], uint64(hsize))
		le.PutUint64(b[40:], uint64(shoff))
		le.PutUint16(b[52:], uint16(hsize))
		le.PutUint16(b[54:], uint16(psize))
		le.PutUint16(b[56:], 1)
		le.PutUint16(b[58:], uint16(ssize))
		le.PutUint16(b[60:], 2)
		le.PutUint16(b[62:], 1)
		le.PutUint32(prog, 1)
		le.PutUint32(prog[4:], 5)
		le.PutUint64(prog[16:], 0x400000)
		le.PutUint64(prog[32:], uint64(len(b)))
		le.PutUint64(prog[40:], uint64(len(b)))
		le.PutUint64(prog[48:], 4096)
		le.PutUint64(section[24:], uint64(nameoff))
		le.PutUint64(section[32:], uint64(chsize+len(names)))
		le.PutUint64(section[48:], 1)
		if compressed {
			le.PutUint64(section[8:], 0x800)
			ch := b[nameoff:]
			le.PutUint32(ch, 1)
			le.PutUint64(ch[8:], decoded)
			le.PutUint64(ch[16:], 1)
		}
	} else {
		le.PutUint32(b[24:], uint32(entry))
		le.PutUint32(b[28:], uint32(hsize))
		le.PutUint32(b[32:], uint32(shoff))
		le.PutUint16(b[40:], uint16(hsize))
		le.PutUint16(b[42:], uint16(psize))
		le.PutUint16(b[44:], 1)
		le.PutUint16(b[46:], uint16(ssize))
		le.PutUint16(b[48:], 2)
		le.PutUint16(b[50:], 1)
		le.PutUint32(prog, 1)
		le.PutUint32(prog[8:], 0x400000)
		le.PutUint32(prog[16:], uint32(len(b)))
		le.PutUint32(prog[20:], uint32(len(b)))
		le.PutUint32(prog[24:], 5)
		le.PutUint32(prog[28:], 4096)
		le.PutUint32(section[16:], uint32(nameoff))
		le.PutUint32(section[20:], uint32(chsize+len(names)))
		le.PutUint32(section[32:], 1)
		if compressed {
			le.PutUint32(section[8:], 0x800)
			ch := b[nameoff:]
			le.PutUint32(ch, 1)
			le.PutUint32(ch[4:], uint32(decoded))
			le.PutUint32(ch[8:], 1)
		}
	}
	copy(b[nameoff+chsize:], names)
	return b
}

const fixturePEBase = 128

func fixturePE(arch string) []byte {
	le := littleEndian
	machine, magic, optN := uint16(0x8664), uint16(0x20b), 112
	if arch == "386" {
		machine, magic, optN = 0x14c, 0x10b, 96
	}
	if arch == "arm64" {
		machine = 0xaa64
	}
	b := make([]byte, 1024)
	copy(b, []byte("MZ"))
	le.PutUint32(b[0x3c:], fixturePEBase)
	h := b[fixturePEBase:]
	copy(h, []byte("PE\x00\x00"))
	le.PutUint16(h[4:], machine)
	le.PutUint16(h[6:], 1)
	le.PutUint16(h[20:], uint16(optN))
	le.PutUint16(h[22:], 2)
	opt := h[24:]
	le.PutUint16(opt, magic)
	le.PutUint32(opt[16:], 0x1000)
	le.PutUint32(opt[32:], 4096)
	le.PutUint32(opt[36:], 512)
	le.PutUint32(opt[56:], 8192)
	le.PutUint32(opt[60:], 512)
	section := opt[optN:]
	copy(section, []byte(".text"))
	le.PutUint32(section[8:], 256)
	le.PutUint32(section[12:], 4096)
	le.PutUint32(section[16:], 512)
	le.PutUint32(section[20:], 512)
	le.PutUint32(section[36:], 0x60000020)
	return b
}

func fixtureMach(cpu uint32, sub uint32) []byte {
	le := littleEndian
	b := make([]byte, 256)
	le.PutUint32(b, machoMagic64)
	le.PutUint32(b[4:], cpu)
	le.PutUint32(b[8:], sub)
	le.PutUint32(b[12:], 2)
	le.PutUint32(b[16:], 2)
	le.PutUint32(b[20:], 96)
	seg := b[32:]
	le.PutUint32(seg, 0x19)
	le.PutUint32(seg[4:], 72)
	copy(seg[8:], []byte("__TEXT"))
	le.PutUint64(seg[32:], 4096)
	le.PutUint64(seg[48:], uint64(len(b)))
	le.PutUint32(seg[56:], 7)
	le.PutUint32(seg[60:], 5)
	main := seg[72:]
	le.PutUint32(main, 0x80000028)
	le.PutUint32(main[4:], 24)
	le.PutUint64(main[8:], 160)
	return b
}

func fixtureFat() []byte {
	be := binary.BigEndian
	b := make([]byte, 768)
	be.PutUint32(b, machoFatMagic)
	be.PutUint32(b[4:], 2)
	for k, cpu := range []uint32{machoAMD64, machoARM64} {
		h := b[8+k*20:]
		be.PutUint32(h, cpu)
		be.PutUint32(h[4:], 3)
		be.PutUint32(h[8:], uint32(256*(k+1)))
		be.PutUint32(h[12:], 256)
		be.PutUint32(h[16:], 8)
		copy(b[256*(k+1):], fixtureMach(cpu, 3))
	}
	return b
}

func checkBinaryTest(b []byte, p Platform) bool {
	return correctBinaryReader(bytes.NewReader(b), int64(len(b)), p)
}

func TestBoundedBinaryNativeABIAndMalformedMetadata(t *testing.T) {
	for _, arch := range []string{"amd64", "arm64", "386"} {
		if !checkBinaryTest(fixtureELF(arch, []byte{0}, false, 0), Platform{"linux", arch}) {
			t.Fatalf("valid ELF fixture rejected: %s", arch)
		}
		if !checkBinaryTest(fixturePE(arch), Platform{"windows", arch}) {
			t.Fatalf("valid PE fixture rejected: %s", arch)
		}
	}
	for _, marker := range []byte{1, 2} {
		appImage := fixtureELF("amd64", []byte{0}, false, 0)
		copy(appImage[8:], []byte{'A', 'I', marker})
		if !checkBinaryTest(appImage, Platform{"linux", "amd64"}) {
			t.Fatal("portable AppImage ELF marker rejected")
		}
	}
	for _, arch := range []string{"amd64", "arm64"} {
		if !checkBinaryTest(fixtureMach(machoCPU(arch), 3), Platform{"darwin", arch}) || !checkBinaryTest(fixtureFat(), Platform{"darwin", arch}) {
			t.Fatalf("valid Mach-O fixture rejected: %s", arch)
		}
	}
	le := littleEndian
	be := binary.BigEndian
	cases := []struct {
		name   string
		p      Platform
		build  func() []byte
		mutate func([]byte)
	}{
		{"ELF wrong class", Platform{"linux", "amd64"}, func() []byte { return fixtureELF("amd64", []byte{0}, false, 0) }, func(b []byte) { b[4] = 1 }},
		{"ELF wrong machine", Platform{"linux", "amd64"}, func() []byte { return fixtureELF("arm64", []byte{0}, false, 0) }, func([]byte) {}},
		{"ELF wrong endian", Platform{"linux", "amd64"}, func() []byte { return fixtureELF("amd64", []byte{0}, false, 0) }, func(b []byte) { b[5] = 2 }},
		{"ELF wrong OS ABI", Platform{"linux", "amd64"}, func() []byte { return fixtureELF("amd64", []byte{0}, false, 0) }, func(b []byte) { b[7] = 9 }},
		{"ELF relocatable", Platform{"linux", "amd64"}, func() []byte { return fixtureELF("amd64", []byte{0}, false, 0) }, func(b []byte) { le.PutUint16(b[16:], 1) }},
		{"ELF zero entry", Platform{"linux", "amd64"}, func() []byte { return fixtureELF("amd64", []byte{0}, false, 0) }, func(b []byte) { le.PutUint64(b[24:], 0) }},
		{"ELF unmapped entry", Platform{"linux", "amd64"}, func() []byte { return fixtureELF("amd64", []byte{0}, false, 0) }, func(b []byte) { le.PutUint64(b[24:], 0x888888) }},
		{"ELF section range overflow", Platform{"linux", "amd64"}, func() []byte { return fixtureELF("amd64", []byte{0}, false, 0) }, func(b []byte) { le.PutUint64(b[40:], ^uint64(0)-32) }},
		{"ELF program count", Platform{"linux", "amd64"}, func() []byte { return fixtureELF("amd64", []byte{0}, false, 0) }, func(b []byte) { le.PutUint16(b[56:], 65535) }},
		{"ELF section count", Platform{"linux", "amd64"}, func() []byte { return fixtureELF("amd64", []byte{0}, false, 0) }, func(b []byte) { le.PutUint16(b[60:], 5000) }},
		{"ELF extended section count", Platform{"linux", "amd64"}, func() []byte { return fixtureELF("amd64", []byte{0}, false, 0) }, func(b []byte) { le.PutUint16(b[60:], 0); le.PutUint64(b[120+32:], 1<<32) }},
		{"ELF name offset invalid", Platform{"linux", "amd64"}, func() []byte { return fixtureELF("amd64", []byte{0}, false, 0) }, func(b []byte) { le.PutUint32(b[120+64:], 20) }},
		{"ELF no name terminator", Platform{"linux", "amd64"}, func() []byte { return fixtureELF("amd64", []byte{0, 'x'}, false, 0) }, func([]byte) {}},
		{"PE not a true image", Platform{"windows", "amd64"}, func() []byte { return fixturePE("amd64") }, func(b []byte) { copy(b, []byte("XX")) }},
		{"PE wrong ABI", Platform{"windows", "amd64"}, func() []byte { return fixturePE("amd64") }, func(b []byte) { le.PutUint16(b[fixturePEBase+24:], 0x10b) }},
		{"PE wrong machine", Platform{"windows", "amd64"}, func() []byte { return fixturePE("arm64") }, func([]byte) {}},
		{"PE DLL", Platform{"windows", "amd64"}, func() []byte { return fixturePE("amd64") }, func(b []byte) { le.PutUint16(b[fixturePEBase+22:], 0x2002) }},
		{"PE bad entry", Platform{"windows", "amd64"}, func() []byte { return fixturePE("amd64") }, func(b []byte) { le.PutUint32(b[fixturePEBase+24+16:], 0x800) }},
		{"PE oversized symbol count", Platform{"windows", "amd64"}, func() []byte { return fixturePE("amd64") }, func(b []byte) {
			le.PutUint32(b[fixturePEBase+12:], 512)
			le.PutUint32(b[fixturePEBase+16:], ^uint32(0))
		}},
		{"PE raw section past file", Platform{"windows", "amd64"}, func() []byte { return fixturePE("amd64") }, func(b []byte) { le.PutUint32(b[fixturePEBase+24+112+16:], ^uint32(0)) }},
		{"PE malformed optional dirs", Platform{"windows", "amd64"}, func() []byte { return fixturePE("amd64") }, func(b []byte) { le.PutUint32(b[fixturePEBase+24+108:], ^uint32(0)) }},
		{"Mach wrong arch", Platform{"darwin", "amd64"}, func() []byte { return fixtureMach(machoARM64, 3) }, func([]byte) {}},
		{"Mach dylib", Platform{"darwin", "amd64"}, func() []byte { return fixtureMach(machoAMD64, 3) }, func(b []byte) { le.PutUint32(b[12:], 6) }},
		{"Mach huge command count", Platform{"darwin", "amd64"}, func() []byte { return fixtureMach(machoAMD64, 3) }, func(b []byte) { le.PutUint32(b[16:], ^uint32(0)) }},
		{"Mach huge command bytes", Platform{"darwin", "amd64"}, func() []byte { return fixtureMach(machoAMD64, 3) }, func(b []byte) { le.PutUint32(b[20:], ^uint32(0)) }},
		{"Mach malformed command", Platform{"darwin", "amd64"}, func() []byte { return fixtureMach(machoAMD64, 3) }, func(b []byte) { le.PutUint32(b[36:], 7) }},
		{"Mach huge sections", Platform{"darwin", "amd64"}, func() []byte { return fixtureMach(machoAMD64, 3) }, func(b []byte) { le.PutUint32(b[96:], ^uint32(0)) }},
		{"Mach bad entry", Platform{"darwin", "amd64"}, func() []byte { return fixtureMach(machoAMD64, 3) }, func(b []byte) { le.PutUint64(b[112:], 4096) }},
		{"Fat huge arch count", Platform{"darwin", "amd64"}, fixtureFat, func(b []byte) { be.PutUint32(b[4:], ^uint32(0)) }},
		{"Fat overlapping slices", Platform{"darwin", "amd64"}, fixtureFat, func(b []byte) { be.PutUint32(b[36:], 256) }},
		{"Fat out of range", Platform{"darwin", "amd64"}, fixtureFat, func(b []byte) { be.PutUint32(b[40:], ^uint32(0)) }},
		{"Fat mismatch inner architecture", Platform{"darwin", "amd64"}, fixtureFat, func(b []byte) { le.PutUint32(b[516:], machoAMD64) }},
		{"Fat other slice wrong type", Platform{"darwin", "amd64"}, fixtureFat, func(b []byte) { le.PutUint32(b[524:], 6) }},
	}
	for _, tt := range cases {
		t.Run(tt.name, func(t *testing.T) {
			b := tt.build()
			tt.mutate(b)
			if checkBinaryTest(b, tt.p) {
				t.Fatal("malformed or incompatible binary metadata accepted")
			}
		})
	}
}

func TestBoundedBinaryRejectsCompressedELFNamesWithoutExpansion(t *testing.T) {
	// A small nested zlib stream whose declared expanded size is 16 MiB.
	// Construct it incrementally; the actual parser must never decode it.
	const decoded = 16 << 20
	var compressed bytes.Buffer
	w := zlib.NewWriter(&compressed)
	zeros := make([]byte, 32<<10)
	for k := 0; k < decoded/len(zeros); k++ {
		if _, e := w.Write(zeros); e != nil {
			t.Fatal(e)
		}
	}
	if e := w.Close(); e != nil {
		t.Fatal(e)
	}
	for _, arch := range []string{"amd64", "386"} {
		b := fixtureELF(arch, compressed.Bytes(), true, decoded)
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		if checkBinaryTest(b, Platform{"linux", arch}) {
			t.Fatal("compressed section-name table accepted")
		}
		runtime.ReadMemStats(&after)
		alloc := after.TotalAlloc - before.TotalAlloc
		t.Logf("%s: synthetic file=%d, declared decoded=%d, allocated=%d", arch, len(b), decoded, alloc)
		if alloc > 1<<20 {
			t.Fatalf("compressed metadata expanded: file=%d allocation=%d", len(b), alloc)
		}
	}
}

func TestBoundedBinaryRejectsSymbolNameAmplification(t *testing.T) {
	// A small shared string referenced by hundreds of symbol rows would
	// otherwise cause one full string allocation per row in debug parsers.
	name := strings.Repeat("A", maxBinaryName) + "\x00"
	const count = 300
	le := littleEndian
	t.Run("PE", func(t *testing.T) {
		b := fixturePE("amd64")
		symoff := len(b)
		b = append(b, make([]byte, count*18+4)...)
		b = append(b, name...)
		le.PutUint32(b[fixturePEBase+12:], uint32(symoff))
		le.PutUint32(b[fixturePEBase+16:], count)
		for k := 0; k < count; k++ {
			le.PutUint32(b[symoff+k*18+4:], 4)
		}
		le.PutUint32(b[symoff+count*18:], uint32(len(name)+4))
		if checkBinaryTest(b, Platform{"windows", "amd64"}) {
			t.Fatal("amplifying COFF aliases accepted")
		}
	})
	t.Run("Mach", func(t *testing.T) {
		b := fixtureMach(machoAMD64, 3)
		symoff := len(b)
		b = append(b, make([]byte, count*16)...)
		b = append(b, name...)
		le.PutUint32(b[16:], 3)
		le.PutUint32(b[20:], 120)
		cmd := b[128:]
		le.PutUint32(cmd, 2)
		le.PutUint32(cmd[4:], 24)
		le.PutUint32(cmd[8:], uint32(symoff))
		le.PutUint32(cmd[12:], count)
		le.PutUint32(cmd[16:], uint32(symoff+count*16))
		le.PutUint32(cmd[20:], uint32(len(name)))
		if checkBinaryTest(b, Platform{"darwin", "amd64"}) {
			t.Fatal("amplifying Mach symbol aliases accepted")
		}
	})
}

type changingMetadataReader struct {
	body  []byte
	reads int
}

func (r *changingMetadataReader) ReadAt(p []byte, off int64) (int, error) {
	r.reads++
	return bytes.NewReader(r.body).ReadAt(p, off)
}

func TestBinarySnapshotFrozenAndBounded(t *testing.T) {
	r := &changingMetadataReader{body: []byte("abcdefgh")}
	s := &binarySnapshot{source: r, size: 8}
	first, ok := s.capture(0, 4)
	if !ok || string(first) != "abcd" {
		t.Fatal("capture failed")
	}
	copy(r.body, []byte("ABCDEFGH"))
	second, ok := s.capture(2, 4)
	if !ok || string(second) != "cdEF" || r.reads != 2 {
		t.Fatal("capture reread mutable bytes", string(second), r.reads)
	}
	b := make([]byte, 6)
	if n, e := s.ReadAt(b, 0); e != nil || n != 6 || string(b) != "abcdEF" {
		t.Fatal("parser did not see frozen snapshot", string(b), e)
	}
	if n, e := s.ReadAt(b, 4); e != io.EOF || n != 2 || r.reads != 2 {
		t.Fatal("parser fell back to mutable source", n, e, r.reads)
	}
	if _, ok := s.capture(0, ^uint64(0)); ok || r.reads != 2 {
		t.Fatal("unbounded capture attempted")
	}
}

func TestBoundedBinaryActualHostExecutable(t *testing.T) {
	p := HostPlatform()
	if p.OS != "linux" && p.OS != "windows" && p.OS != "darwin" || p.Arch != "amd64" && p.Arch != "386" && p.Arch != "arm64" {
		t.Skip("unsupported native fixture host")
	}
	path, e := os.Executable()
	if e != nil {
		t.Fatal(e)
	}
	f, e := os.Open(path)
	if e != nil {
		t.Fatal(e)
	}
	defer f.Close()
	fi, e := f.Stat()
	if e != nil || !correctBinaryReader(f, fi.Size(), p) {
		t.Fatal("native Go test executable rejected", e)
	}
}

func TestBoundedBinaryDiscoveryCandidateCap(t *testing.T) {
	root, e := os.OpenRoot(t.TempDir())
	if e != nil {
		t.Fatal(e)
	}
	defer root.Close()
	for n := 0; n <= maxBinaryCandidates; n++ {
		dir := "candidate-" + strconv.Itoa(n)
		if e = root.Mkdir(dir, 0700); e != nil {
			t.Fatal(e)
		}
		if e = root.WriteFile(filepath.Join(dir, "chrome"), []byte("synthetic invalid candidate"), 0700); e != nil {
			t.Fatal(e)
		}
	}
	if _, e = discover(context.Background(), root, FingerprintChromium, Platform{"linux", "amd64"}); !errors.Is(e, ErrIntegrity) || !strings.Contains(e.Error(), "candidate limit") {
		t.Fatal("archive-controlled executable candidate count was not bounded", e)
	}
}

func TestBoundedBinaryRootFile(t *testing.T) {
	path := t.TempDir()
	root, e := os.OpenRoot(path)
	if e != nil {
		t.Fatal(e)
	}
	defer root.Close()
	b := fixtureELF("amd64", []byte{0}, false, 0)
	if e = root.WriteFile("chrome", b, 0700); e != nil {
		t.Fatal(e)
	}
	p := Platform{"linux", "amd64"}
	if !correctBinaryBounded(root, "chrome", p) {
		t.Fatal("regular native fixture rejected")
	}
	if e = root.WriteFile("wrong", []byte("not executable"), 0700); e != nil {
		t.Fatal(e)
	}
	if correctBinaryBounded(root, "wrong", p) {
		t.Fatal("arbitrary file accepted")
	}
	if runtime.GOOS != "windows" {
		if e = os.Symlink("chrome", filepath.Join(path, "link")); e != nil {
			t.Fatal(e)
		}
		if correctBinaryBounded(root, "link", p) {
			t.Fatal("redirected executable accepted")
		}
	}
}

// Optional offline cross-format Go executable fixtures are built separately,
// from trusted ordinary source, and statically inspected. No executable runs.
func TestBoundedBinaryOfflineCrossFormat(t *testing.T) {
	dir := os.Getenv("OPENBROWSER_OFFLINE_BINARY_FIXTURES")
	if dir == "" {
		t.Skip("set offline fixture directory")
	}
	for _, p := range []Platform{{"linux", "386"}, {"linux", "arm64"}, {"windows", "amd64"}, {"windows", "386"}, {"windows", "arm64"}, {"darwin", "amd64"}, {"darwin", "arm64"}} {
		t.Run(p.OS+"-"+p.Arch, func(t *testing.T) {
			f, e := os.Open(filepath.Join(dir, p.OS+"-"+p.Arch))
			if e != nil {
				t.Fatal(e)
			}
			defer f.Close()
			fi, e := f.Stat()
			if e != nil || !correctBinaryReader(f, fi.Size(), p) {
				t.Fatal("native cross-format fixture rejected", e)
			}
		})
	}
}

func FuzzBoundedBinaryReader(f *testing.F) {
	f.Add(fixtureELF("amd64", []byte{0}, false, 0), byte(0))
	f.Add(fixturePE("amd64"), byte(1))
	f.Add(fixtureMach(machoAMD64, 3), byte(2))
	f.Add(fixtureFat(), byte(2))
	f.Fuzz(func(t *testing.T, b []byte, kind byte) {
		if len(b) > 1<<20 {
			return
		}
		_ = checkBinaryTest(b, []Platform{{"linux", "amd64"}, {"windows", "amd64"}, {"darwin", "amd64"}}[kind%3])
	})
}
