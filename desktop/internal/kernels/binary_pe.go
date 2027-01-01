package kernels

import (
	"bytes"
	"strconv"
)

// preflightPE preserves the executable-image and native-machine checks, but
// additionally requires a real PE image (not just a COFF object/header), correct
// PE32/PE32+ ABI, and an entry point in executable file-backed section data.
// Every string/symbol/relocation region that pe.NewFile can load is frozen and
// aggregate-bounded first. The optional certificate/signature content is not
// loaded or evaluated here.
func preflightPE(i binaryImage, arch string) bool {
	le := littleEndian
	var machine, magic uint16
	var fixedOptional uint64
	switch arch {
	case "386":
		machine, magic, fixedOptional = 0x14c, 0x10b, 96
	case "amd64":
		machine, magic, fixedOptional = 0x8664, 0x20b, 112
	case "arm64":
		machine, magic, fixedOptional = 0xaa64, 0x20b, 112
	default:
		return false
	}
	// debug/pe inspects the first 96 bytes, even for a 64-byte DOS header.
	dos, ok := i.capture(0, 96)
	if !ok || string(dos[:2]) != "MZ" {
		return false
	}
	base := uint64(le.Uint32(dos[0x3c:]))
	if base < 64 || base > 1<<20 {
		return false
	}
	coff, ok := i.capture(base, 24)
	if !ok || string(coff[:4]) != "PE\x00\x00" || le.Uint16(coff[4:]) != machine {
		return false
	}
	nsect := uint64(le.Uint16(coff[6:]))
	symoff, symnum := uint64(le.Uint32(coff[12:])), uint64(le.Uint32(coff[16:]))
	optsize, flags := uint64(le.Uint16(coff[20:])), le.Uint16(coff[22:])
	if nsect == 0 || nsect > 96 || !chargeBinary(&i.s.sections, nsect, maxBinarySections) ||
		flags&2 == 0 || flags&0x2000 != 0 || arch != "386" && flags&0x100 != 0 ||
		optsize < fixedOptional || optsize > 4096 {
		return false
	}
	opt, ok := i.capture(base+24, optsize)
	if !ok || le.Uint16(opt) != magic {
		return false
	}
	dirCount := uint64(le.Uint32(opt[fixedOptional-4:]))
	if dirCount > 16 || fixedOptional+dirCount*8 != optsize {
		return false
	}
	entry, sectionAlign, fileAlign := uint64(le.Uint32(opt[16:])), uint64(le.Uint32(opt[32:])), uint64(le.Uint32(opt[36:]))
	imageSize, headerSize := uint64(le.Uint32(opt[56:])), uint64(le.Uint32(opt[60:]))
	secOff := base + 24 + optsize
	if entry == 0 || entry >= imageSize || sectionAlign == 0 || fileAlign == 0 ||
		!powerOfTwoOrZero(sectionAlign) || !powerOfTwoOrZero(fileAlign) || sectionAlign < fileAlign ||
		headerSize < secOff+nsect*40 || headerSize > i.size || headerSize > imageSize {
		return false
	}
	sections, ok := i.capture(secOff, nsect*40)
	if !ok {
		return false
	}

	// debug/pe's COFF string-table offset calculation uses uint32; ensure
	// the exact arithmetic fits before handing it the immutable snapshot.
	var strtab []byte
	if symoff == 0 {
		if symnum != 0 {
			return false
		}
	} else {
		if symoff < headerSize || !chargeBinary(&i.s.symbols, symnum, maxBinarySymbols) ||
			symoff+symnum*18 > uint64(^uint32(0)) {
			return false
		}
		symtab, ok := i.capture(symoff, symnum*18)
		if !ok {
			return false
		}
		stroff := symoff + symnum*18
		length, ok := i.capture(stroff, 4)
		if !ok {
			return false
		}
		strlen := uint64(le.Uint32(length))
		if strlen < 4 {
			return false
		}
		strtab, ok = i.capture(stroff, strlen)
		if !ok {
			return false
		}
		for k := uint64(0); k < symnum; {
			sym := symtab[k*18 : (k+1)*18]
			if le.Uint32(sym) == 0 {
				name := uint64(le.Uint32(sym[4:]))
				if name != 0 && (name < 4 || !i.s.name(strtab, name)) {
					return false
				}
			}
			// Skip exactly the declared aux records, not their arbitrary
			// bytes interpreted as independent primary-symbol names.
			step := uint64(sym[17]) + 1
			if step > symnum-k {
				return false
			}
			k += step
		}
	}
	executableEntry := false
	for k := uint64(0); k < nsect; k++ {
		sh := sections[k*40 : (k+1)*40]
		if sh[0] == '/' {
			name := sh[1:8]
			if end := bytes.IndexByte(name, 0); end >= 0 {
				name = name[:end]
			}
			off, e := strconv.ParseUint(string(name), 10, 32)
			if e != nil || off < 4 || !i.s.name(strtab, off) {
				return false
			}
		}
		virtualSize, va := uint64(le.Uint32(sh[8:])), uint64(le.Uint32(sh[12:]))
		rawSize, rawOff := uint64(le.Uint32(sh[16:])), uint64(le.Uint32(sh[20:]))
		relOff, lineOff := uint64(le.Uint32(sh[24:])), uint64(le.Uint32(sh[28:]))
		nrel, nline := uint64(le.Uint16(sh[32:])), uint64(le.Uint16(sh[34:]))
		attrs := le.Uint32(sh[36:])
		// Uninitialized (BSS) PE sections can have raw offset zero.
		if rawOff != 0 && (rawOff < headerSize || !inBinaryRange(rawOff, rawSize, i.size)) ||
			rawOff == 0 && rawSize != 0 && attrs&0x80 == 0 ||
			!inBinaryRange(va, max(virtualSize, rawSize), imageSize) {
			return false
		}
		if attrs&0x20000000 != 0 && rawOff != 0 && entry >= va && entry-va < rawSize &&
			(virtualSize == 0 || entry-va < virtualSize) {
			executableEntry = true
		}
		if nrel != 0 {
			if relOff == 0 || !chargeBinary(&i.s.relocs, nrel, maxBinaryRelocs) {
				return false
			}
			if _, ok := i.capture(relOff, nrel*10); !ok {
				return false
			}
		}
		if nline != 0 && (lineOff == 0 || !inBinaryRange(lineOff, nline*6, i.size)) {
			return false
		}
	}
	return executableEntry
}
