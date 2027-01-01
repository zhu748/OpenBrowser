package kernels

import (
	"bytes"
	"debug/elf"
	"debug/macho"
	"debug/pe"
	"io"
	"os"
	"sort"
)

// Only bounded native executable metadata is necessary here. Go's debug
// packages explicitly do not promise adversarial-input safety; some parse
// paths allocate or decompress data based on object headers. A fixed-format
// preflight captures only the metadata the pinned parsers need, with aggregate
// limits shared by all slices of a universal binary. The parsers see only that
// immutable sparse snapshot, not the mutable filesystem descriptor.
//
// Actual integrity remains the verified archive and exact payload tree hash;
// this is a format/ABI and executable-header check, not a proof of safety.
const (
	maxBinaryMetadataBytes = 16 << 20
	maxBinaryRegions       = 8192
	maxBinaryNames         = 16 << 20 // cumulative string-name scans/copies
	maxBinaryName          = 64 << 10
	maxBinarySections      = 4096
	maxBinaryCommands      = 4096
	maxBinarySymbols       = 150000
	maxBinaryRelocs        = 262144
	maxBinaryArches        = 8
	maxBinaryCandidates    = 32
)

type binaryRegion struct {
	off  uint64
	data []byte
}

func (r binaryRegion) end() uint64 { return r.off + uint64(len(r.data)) }

type binarySnapshot struct {
	source                    io.ReaderAt
	size                      uint64
	regions                   []binaryRegion // sorted by offset, nonoverlapping
	bytes, names              uint64
	sections, symbols, relocs uint64
}

func inBinaryRange(off, n, limit uint64) bool { return off <= limit && n <= limit-off }
func (s *binarySnapshot) containing(pos uint64) int {
	return sort.Search(len(s.regions), func(i int) bool { return s.regions[i].end() > pos })
}

// capture never re-reads a previously captured byte, even if requested
// metadata ranges overlap (e.g. a small DOS stub and its PE signature).
// The allocation budget counts the entire requested span if a new buffer
// is needed. Previously pinned bytes are copied from the snapshot.
func (s *binarySnapshot) capture(off, n uint64) ([]byte, bool) {
	if !inBinaryRange(off, n, s.size) || n > maxBinaryMetadataBytes {
		return nil, false
	}
	if n == 0 {
		return nil, true
	}
	i := s.containing(off)
	if i < len(s.regions) && s.regions[i].off <= off && off+n <= s.regions[i].end() {
		r := s.regions[i]
		return r.data[off-r.off : off-r.off+n], true
	}
	if n > maxBinaryMetadataBytes-s.bytes {
		return nil, false
	}
	s.bytes += n
	data := make([]byte, int(n))
	for pos := off; pos < off+n; {
		i = s.containing(pos)
		if i < len(s.regions) && s.regions[i].off <= pos {
			r := s.regions[i]
			end := min(r.end(), off+n)
			copy(data[pos-off:end-off], r.data[pos-r.off:end-r.off])
			pos = end
			continue
		}
		end := off + n
		if i < len(s.regions) {
			end = min(end, s.regions[i].off)
		}
		if len(s.regions) >= maxBinaryRegions {
			return nil, false
		}
		part := data[pos-off : end-off]
		got, err := s.source.ReadAt(part, int64(pos))
		if err != nil || got != len(part) {
			return nil, false
		}
		s.regions = append(s.regions, binaryRegion{})
		copy(s.regions[i+1:], s.regions[i:])
		s.regions[i] = binaryRegion{pos, part}
		pos = end
	}
	return data, true
}

// ReadAt is intentionally incapable of falling back to source. This makes
// preflight metadata limits valid even if another local writer mutates the
// executable after a header has been checked, or a future parser tries to
// read a range not explicitly covered by preflight.
func (s *binarySnapshot) ReadAt(p []byte, off int64) (int, error) {
	if off < 0 || uint64(off) > s.size {
		return 0, io.EOF
	}
	n := 0
	for len(p) != 0 {
		pos := uint64(off) + uint64(n)
		i := s.containing(pos)
		if i == len(s.regions) || s.regions[i].off > pos {
			return n, io.EOF
		}
		k := copy(p, s.regions[i].data[pos-s.regions[i].off:])
		p = p[k:]
		n += k
	}
	return n, nil
}

type binaryImage struct {
	s          *binarySnapshot
	base, size uint64
}

func (i binaryImage) capture(off, n uint64) ([]byte, bool) {
	if !inBinaryRange(off, n, i.size) {
		return nil, false
	}
	return i.s.capture(i.base+off, n)
}

func chargeBinary(total *uint64, n, limit uint64) bool {
	if *total > limit || n > limit-*total {
		return false
	}
	*total += n
	return true
}

// The pinned parsers copy a string for each name reference. A small table
// with many aliases into one huge name can therefore amplify allocations
// even without compression. Bound cumulative scans and copies, not only the
// string table's stored byte count.
func (s *binarySnapshot) name(table []byte, start uint64) bool {
	if start >= uint64(len(table)) || s.names >= maxBinaryNames {
		return false
	}
	n := min(uint64(len(table))-start, maxBinaryName+1, maxBinaryNames-s.names)
	z := bytes.IndexByte(table[start:start+n], 0)
	return z >= 0 && chargeBinary(&s.names, uint64(z)+1, maxBinaryNames)
}

// correctBinaryReader is used for safe static inspection only. No executable
// code or inner compressed metadata is run or decoded.
func correctBinaryReader(r io.ReaderAt, size int64, p Platform) (valid bool) {
	if size <= 0 || size > maxEntry {
		return false
	}
	// Unexpected parser panics fail closed. Preflight, not recover, bounds
	// allocations and input-controlled loop sizes.
	defer func() {
		if recover() != nil {
			valid = false
		}
	}()
	s := &binarySnapshot{source: r, size: uint64(size)}
	image := binaryImage{s: s, size: s.size}
	switch p.OS {
	case "linux":
		if !preflightELF(image, p.Arch) {
			return false
		}
		s.source = nil
		b, e := elf.NewFile(s)
		if e != nil || b.Type != elf.ET_EXEC && b.Type != elf.ET_DYN || b.ByteOrder != littleEndian {
			return false
		}
		return p.Arch == "amd64" && b.Machine == elf.EM_X86_64 && b.Class == elf.ELFCLASS64 ||
			p.Arch == "arm64" && b.Machine == elf.EM_AARCH64 && b.Class == elf.ELFCLASS64 ||
			p.Arch == "386" && b.Machine == elf.EM_386 && b.Class == elf.ELFCLASS32
	case "windows":
		if !preflightPE(image, p.Arch) {
			return false
		}
		s.source = nil
		b, e := pe.NewFile(s)
		if e != nil || b.Characteristics&pe.IMAGE_FILE_DLL != 0 || b.Characteristics&pe.IMAGE_FILE_EXECUTABLE_IMAGE == 0 {
			return false
		}
		switch b.OptionalHeader.(type) {
		case *pe.OptionalHeader32:
			return p.Arch == "386" && b.Machine == pe.IMAGE_FILE_MACHINE_I386
		case *pe.OptionalHeader64:
			return p.Arch == "amd64" && b.Machine == pe.IMAGE_FILE_MACHINE_AMD64 || p.Arch == "arm64" && b.Machine == pe.IMAGE_FILE_MACHINE_ARM64
		}
	case "darwin":
		fat, ok := preflightMach(image, p.Arch)
		if !ok {
			return false
		}
		s.source = nil
		good := func(b *macho.File) bool {
			return b.Type == macho.TypeExec && b.Magic == macho.Magic64 && b.ByteOrder == littleEndian && (p.Arch == "amd64" && b.Cpu == macho.CpuAmd64 || p.Arch == "arm64" && b.Cpu == macho.CpuArm64)
		}
		if !fat {
			b, e := macho.NewFile(s)
			return e == nil && good(b)
		}
		b, e := macho.NewFatFile(s)
		if e != nil {
			return false
		}
		for _, a := range b.Arches {
			if good(a.File) {
				return true
			}
		}
	}
	return false
}

// correctBinaryBounded is the store's replacement for raw debug.NewFile.
func correctBinaryBounded(root *os.Root, path string, p Platform) bool {
	named, e := root.Lstat(path)
	if e != nil || !named.Mode().IsRegular() || named.Size() <= 0 || named.Size() > maxEntry {
		return false
	}
	f, e := root.Open(path)
	if e != nil {
		return false
	}
	defer f.Close()
	before, e := f.Stat()
	if e != nil || !before.Mode().IsRegular() || !os.SameFile(named, before) || before.Size() != named.Size() || before.Mode() != named.Mode() || !before.ModTime().Equal(named.ModTime()) {
		return false
	}
	if !correctBinaryReader(f, before.Size(), p) {
		return false
	}
	after, e := f.Stat()
	if e != nil || !os.SameFile(before, after) || before.Size() != after.Size() || before.Mode() != after.Mode() || !before.ModTime().Equal(after.ModTime()) {
		return false
	}
	visible, e := root.Lstat(path)
	return e == nil && visible.Mode().IsRegular() && os.SameFile(after, visible) && after.Size() == visible.Size() && after.Mode() == visible.Mode() && after.ModTime().Equal(visible.ModTime())
}
