package kernels

import "encoding/binary"

var littleEndian = binary.LittleEndian

func powerOfTwoOrZero(n uint64) bool { return n == 0 || n&(n-1) == 0 }

type elfSectionHeader struct {
	name, typ               uint32
	flags, off, size, align uint64
}

func readELFSection(b []byte, is64 bool) elfSectionHeader {
	le := littleEndian
	s := elfSectionHeader{name: le.Uint32(b), typ: le.Uint32(b[4:])}
	if is64 {
		s.flags, s.off, s.size, s.align = le.Uint64(b[8:]), le.Uint64(b[24:]), le.Uint64(b[32:]), le.Uint64(b[48:])
	} else {
		s.flags, s.off, s.size, s.align = uint64(le.Uint32(b[8:])), uint64(le.Uint32(b[16:])), uint64(le.Uint32(b[20:])), uint64(le.Uint32(b[32:]))
	}
	return s
}

// preflightELF bounds both tables and the only data section loaded by
// elf.NewFile (the section-name string table). Compressed section names are
// unnecessary for native validation and not supported; a declaration alone
// must never trigger decompression. Other compressed sections are not loaded.
func preflightELF(i binaryImage, arch string) bool {
	const (
		shtNull       = 0
		shtStrtab     = 3
		shtNobits     = 8
		shfCompressed = 0x800
		shfAlloc      = 2
		ptLoad        = 1
		ptNull        = 0
		pfExec        = 1
	)
	le := littleEndian
	ident, ok := i.capture(0, 16)
	if !ok || string(ident[:4]) != "\x7fELF" || ident[5] != 1 || ident[6] != 1 || ident[7] != 0 && ident[7] != 3 {
		return false
	}
	// The supported portable AppImage packaging reserves the three ELF
	// identification bytes at offset 8 for its AI\x01/AI\x02 marker.
	// This exact marker is not an arbitrary non-Linux ABI version.
	appImage := ident[8] == 'A' && ident[9] == 'I' && (ident[10] == 1 || ident[10] == 2)
	if ident[8] != 0 && !appImage {
		return false
	}
	is64 := ident[4] == 2
	var machine uint16
	switch arch {
	case "amd64":
		if !is64 {
			return false
		}
		machine = 62
	case "arm64":
		if !is64 {
			return false
		}
		machine = 183
	case "386":
		if ident[4] != 1 {
			return false
		}
		machine = 3
	default:
		return false
	}
	var headerSize, phSize, shSize uint64 = 52, 32, 40
	if is64 {
		headerSize, phSize, shSize = 64, 56, 64
	}
	h, ok := i.capture(0, headerSize)
	if !ok || le.Uint16(h[16:]) != 2 && le.Uint16(h[16:]) != 3 || le.Uint16(h[18:]) != machine || le.Uint32(h[20:]) != 1 {
		return false
	}
	var entry, phoff, shoff uint64
	var ehsize, phentsize, phnum, shentsize, shnum, shstr uint64
	if is64 {
		entry, phoff, shoff = le.Uint64(h[24:]), le.Uint64(h[32:]), le.Uint64(h[40:])
		if le.Uint32(h[48:]) != 0 {
			return false
		}
		ehsize, phentsize, phnum, shentsize, shnum, shstr = uint64(le.Uint16(h[52:])), uint64(le.Uint16(h[54:])), uint64(le.Uint16(h[56:])), uint64(le.Uint16(h[58:])), uint64(le.Uint16(h[60:])), uint64(le.Uint16(h[62:]))
	} else {
		entry, phoff, shoff = uint64(le.Uint32(h[24:])), uint64(le.Uint32(h[28:])), uint64(le.Uint32(h[32:]))
		if le.Uint32(h[36:]) != 0 {
			return false
		}
		ehsize, phentsize, phnum, shentsize, shnum, shstr = uint64(le.Uint16(h[40:])), uint64(le.Uint16(h[42:])), uint64(le.Uint16(h[44:])), uint64(le.Uint16(h[46:])), uint64(le.Uint16(h[48:])), uint64(le.Uint16(h[50:]))
	}
	// Extended ELF counts (>= 0xff00/0xffff) exceed this parser's
	// deliberate metadata limits; fail closed instead of expanding them.
	if ehsize != headerSize || phoff < headerSize || phnum == 0 || phnum > maxBinaryCommands || phentsize != phSize || entry == 0 {
		return false
	}
	progs, ok := i.capture(phoff, phnum*phSize)
	if !ok {
		return false
	}
	executableEntry := false
	for k := uint64(0); k < phnum; k++ {
		b := progs[k*phSize : (k+1)*phSize]
		typ := le.Uint32(b)
		var flags uint32
		var off, addr, filesz, memsz, align uint64
		if is64 {
			flags, off, addr, filesz, memsz, align = le.Uint32(b[4:]), le.Uint64(b[8:]), le.Uint64(b[16:]), le.Uint64(b[32:]), le.Uint64(b[40:]), le.Uint64(b[48:])
		} else {
			off, addr, filesz, memsz, flags, align = uint64(le.Uint32(b[4:])), uint64(le.Uint32(b[8:])), uint64(le.Uint32(b[16:])), uint64(le.Uint32(b[20:])), le.Uint32(b[24:]), uint64(le.Uint32(b[28:]))
		}
		if typ == ptNull {
			continue
		}
		if !inBinaryRange(off, filesz, i.size) || !powerOfTwoOrZero(align) || memsz > ^uint64(0)-addr {
			return false
		}
		if typ == ptLoad {
			if filesz > memsz || align > 1 && off%align != addr%align {
				return false
			}
			if flags&pfExec != 0 && entry >= addr && entry-addr < filesz {
				executableEntry = true
			}
		}
	}
	if !executableEntry {
		return false
	}
	if shoff == 0 {
		return shnum == 0 && shstr == 0 && (shentsize == 0 || shentsize == shSize)
	}
	if shoff < headerSize || shnum == 0 || shstr >= shnum || shentsize != shSize || !chargeBinary(&i.s.sections, shnum, maxBinarySections) {
		return false
	}
	sections, ok := i.capture(shoff, shnum*shSize)
	if !ok || readELFSection(sections[:shSize], is64).typ != shtNull {
		return false
	}
	var names []byte
	if shstr != 0 {
		sh := readELFSection(sections[shstr*shSize:(shstr+1)*shSize], is64)
		if sh.typ != shtStrtab || sh.flags&shfCompressed != 0 || sh.size == 0 || sh.size > 1<<20 {
			return false
		}
		names, ok = i.capture(sh.off, sh.size)
		if !ok || names[0] != 0 || names[len(names)-1] != 0 {
			return false
		}
	}
	for k := uint64(0); k < shnum; k++ {
		sh := readELFSection(sections[k*shSize:(k+1)*shSize], is64)
		if shstr == 0 {
			if sh.name != 0 {
				return false
			}
		} else if !i.s.name(names, uint64(sh.name)) {
			return false
		}
		if sh.typ == shtNull {
			if sh.flags&shfCompressed != 0 {
				return false
			}
			continue
		}
		if !powerOfTwoOrZero(sh.align) || sh.off > uint64(^uint64(0)>>1) || sh.size > uint64(^uint64(0)>>1) {
			return false
		}
		if sh.typ != shtNobits && !inBinaryRange(sh.off, sh.size, i.size) {
			return false
		}
		if sh.flags&shfCompressed != 0 {
			if sh.flags&shfAlloc != 0 || sh.typ == shtNobits {
				return false
			}
			var n uint64 = 12
			if is64 {
				n = 24
			}
			if sh.size < n {
				return false
			}
			c, ok := i.capture(sh.off, n)
			if !ok || le.Uint32(c) != 1 && le.Uint32(c) != 2 {
				return false
			}
			var decoded, align uint64
			if is64 {
				if le.Uint32(c[4:]) != 0 {
					return false
				}
				decoded, align = le.Uint64(c[8:]), le.Uint64(c[16:])
			} else {
				decoded, align = uint64(le.Uint32(c[4:])), uint64(le.Uint32(c[8:]))
			}
			if decoded > uint64(maxEntry) || !powerOfTwoOrZero(align) {
				return false
			}
		}
	}
	return true
}
