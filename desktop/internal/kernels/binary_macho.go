package kernels

import (
	"bytes"
	"encoding/binary"
)

const (
	machoMagic64  = 0xfeedfacf
	machoFatMagic = 0xcafebabe
	machoAMD64    = 0x01000007
	machoARM64    = 0x0100000c
)

func machoCPU(arch string) uint32 {
	switch arch {
	case "amd64":
		return machoAMD64
	case "arm64":
		return machoARM64
	}
	return 0
}

type machoSlice struct {
	cpu, sub  uint32
	off, size uint64
}

// Universal binaries have a bounded number of disjoint aligned slices;
// every slice must be an actually matching native MH_EXECUTE image. Checking
// only the requested slice would weaken the previous full-fat parser check.
func preflightMach(i binaryImage, arch string) (fat, valid bool) {
	cpu := machoCPU(arch)
	if cpu == 0 {
		return false, false
	}
	h, ok := i.capture(0, 8)
	if !ok {
		return false, false
	}
	if littleEndian.Uint32(h) == machoMagic64 {
		return false, preflightMachThin(i, cpu, 0, false)
	}
	be := binary.BigEndian
	if be.Uint32(h) != machoFatMagic {
		return false, false
	}
	n := uint64(be.Uint32(h[4:]))
	if n == 0 || n > maxBinaryArches {
		return true, false
	}
	headers, ok := i.capture(8, n*20)
	if !ok {
		return true, false
	}
	var slices [maxBinaryArches]machoSlice
	found := false
	headerEnd := 8 + n*20
	for k := uint64(0); k < n; k++ {
		b := headers[k*20 : (k+1)*20]
		a := machoSlice{cpu: be.Uint32(b), sub: be.Uint32(b[4:]), off: uint64(be.Uint32(b[8:])), size: uint64(be.Uint32(b[12:]))}
		align := be.Uint32(b[16:])
		if a.cpu != machoAMD64 && a.cpu != machoARM64 || a.off < headerEnd || a.size < 32 || !inBinaryRange(a.off, a.size, i.size) || align > 32 || a.off%(uint64(1)<<align) != 0 {
			return true, false
		}
		for j := uint64(0); j < k; j++ {
			prev := slices[j]
			if prev.cpu == a.cpu && prev.sub == a.sub || a.off < prev.off+prev.size && prev.off < a.off+a.size {
				return true, false
			}
		}
		slices[k] = a
		if !preflightMachThin(binaryImage{s: i.s, base: i.base + a.off, size: a.size}, a.cpu, a.sub, true) {
			return true, false
		}
		found = found || a.cpu == cpu
	}
	return true, found
}

type machoExecRange struct{ off, addr, size uint64 }

// Preflight precisely the metadata that macho.NewFile eagerly materializes:
// load commands, segment/section headers, symbol+string tables, indirect
// symbols, relocations. Section bodies, debug data and code are never loaded.
func preflightMachThin(i binaryImage, cpu, sub uint32, fromFat bool) bool {
	const (
		lcSegment64  = 0x19
		lcSegment32  = 1
		lcSymtab     = 2
		lcDysymtab   = 0xb
		lcLoadDylib  = 0xc
		lcRpath      = 0x8000001c
		lcMain       = 0x80000028
		lcUnixThread = 5
	)
	le := littleEndian
	h, ok := i.capture(0, 32)
	if !ok || le.Uint32(h) != machoMagic64 || le.Uint32(h[4:]) != cpu || fromFat && le.Uint32(h[8:]) != sub || le.Uint32(h[12:]) != 2 || le.Uint32(h[28:]) != 0 {
		return false
	}
	ncmd, cmdBytes := uint64(le.Uint32(h[16:])), uint64(le.Uint32(h[20:]))
	if ncmd == 0 || ncmd > maxBinaryCommands || cmdBytes < 8*ncmd || cmdBytes > 1<<20 {
		return false
	}
	cmds, ok := i.capture(32, cmdBytes)
	if !ok {
		return false
	}

	var execRanges []machoExecRange
	var symCount uint64
	seenSymtab, seenDysymtab, seenMain, seenThread := false, false, false, false
	var entry, threadEntry uint64
	for k := uint64(0); k < ncmd; k++ {
		if len(cmds) < 8 {
			return false
		}
		cmd, sz := le.Uint32(cmds), uint64(le.Uint32(cmds[4:]))
		if sz < 8 || sz%8 != 0 || sz > uint64(len(cmds)) {
			return false
		}
		b := cmds[:sz]
		cmds = cmds[sz:]
		switch cmd {
		case lcSegment32:
			return false // incompatible 32-bit segment in a 64-bit image
		case lcSegment64:
			if sz < 72 {
				return false
			}
			addr, memsz, off, filesz := le.Uint64(b[24:]), le.Uint64(b[32:]), le.Uint64(b[40:]), le.Uint64(b[48:])
			maxprot, prot, nsect := le.Uint32(b[56:]), le.Uint32(b[60:]), uint64(le.Uint32(b[64:]))
			// Unmapped __DWARF is a legitimate debug-only file segment
			// (not executable or mapped into memory), e.g. in Go-built apps.
			debugOnly := memsz == 0 && maxprot == 0 && prot == 0 && bytes.Equal(b[8:24], []byte("__DWARF\x00\x00\x00\x00\x00\x00\x00\x00\x00"))
			if filesz > memsz && !debugOnly || memsz > ^uint64(0)-addr || !inBinaryRange(off, filesz, i.size) || !chargeBinary(&i.s.sections, nsect, maxBinarySections) || sz != 72+nsect*80 {
				return false
			}
			if prot&4 != 0 && filesz > 0 {
				execRanges = append(execRanges, machoExecRange{off, addr, filesz})
			}
			for n := uint64(0); n < nsect; n++ {
				sh := b[72+n*80 : 72+(n+1)*80]
				size, off := le.Uint64(sh[40:]), uint64(le.Uint32(sh[48:]))
				relOff, nrel := uint64(le.Uint32(sh[56:])), uint64(le.Uint32(sh[60:]))
				typ := le.Uint32(sh[64:]) & 0xff
				if typ != 1 && typ != 0xc && typ != 0x12 && !inBinaryRange(off, size, i.size) {
					return false
				}
				if nrel != 0 {
					if relOff == 0 || !chargeBinary(&i.s.relocs, nrel, maxBinaryRelocs) {
						return false
					}
					if _, ok := i.capture(relOff, nrel*8); !ok {
						return false
					}
				}
			}
		case lcSymtab:
			if seenSymtab || sz != 24 {
				return false
			}
			seenSymtab = true
			symOff, strOff, strSize := uint64(le.Uint32(b[8:])), uint64(le.Uint32(b[16:])), uint64(le.Uint32(b[20:]))
			symCount = uint64(le.Uint32(b[12:]))
			if !chargeBinary(&i.s.symbols, symCount, maxBinarySymbols) {
				return false
			}
			syms, ok := i.capture(symOff, symCount*16)
			if !ok {
				return false
			}
			strs, ok := i.capture(strOff, strSize)
			if !ok {
				return false
			}
			for n := uint64(0); n < symCount; n++ {
				if !i.s.name(strs, uint64(le.Uint32(syms[n*16:]))) {
					return false
				}
			}
		case lcDysymtab:
			if seenDysymtab || !seenSymtab || sz != 80 {
				return false
			}
			seenDysymtab = true
			for _, pair := range [][2]int{{8, 12}, {16, 20}, {24, 28}} {
				if !inBinaryRange(uint64(le.Uint32(b[pair[0]:])), uint64(le.Uint32(b[pair[1]:])), symCount) {
					return false
				}
			}
			off, n := uint64(le.Uint32(b[56:])), uint64(le.Uint32(b[60:]))
			if !chargeBinary(&i.s.relocs, n, maxBinaryRelocs) {
				return false
			}
			if _, ok := i.capture(off, n*4); !ok {
				return false
			}
		case lcRpath, lcLoadDylib:
			var minSize uint64 = 12
			if cmd == lcLoadDylib {
				minSize = 24
			}
			if sz < minSize {
				return false
			}
			off := uint64(le.Uint32(b[8:]))
			if off < minSize || off >= sz || bytes.IndexByte(b[off:], 0) < 0 {
				return false
			}
		case lcMain:
			if seenMain || sz != 24 {
				return false
			}
			seenMain = true
			entry = le.Uint64(b[8:])
		case lcUnixThread:
			// Legacy main-thread entry (e.g. a Go amd64 executable).
			// Inspect only the documented fixed ABI state size and PC.
			if seenThread || sz < 16 {
				return false
			}
			flavor, words := le.Uint32(b[8:]), le.Uint32(b[12:])
			switch cpu {
			case machoAMD64:
				if flavor != 4 || words != 42 || sz != 16+42*4 {
					return false
				}
				threadEntry = le.Uint64(b[16+16*8:])
			case machoARM64:
				if flavor != 6 || words != 68 || sz != 16+68*4 {
					return false
				}
				threadEntry = le.Uint64(b[16+32*8:])
			default:
				return false
			}
			seenThread = true
		}
	}
	if len(cmds) != 0 || len(execRanges) == 0 || !seenMain && !seenThread {
		return false
	}
	if seenMain {
		if entry == 0 {
			return false
		}
		found := false
		for _, r := range execRanges {
			if entry >= r.off && entry-r.off < r.size {
				found = true
				break
			}
		}
		if !found {
			return false
		}
	}
	if seenThread {
		if threadEntry == 0 {
			return false
		}
		found := false
		for _, r := range execRanges {
			if threadEntry >= r.addr && threadEntry-r.addr < r.size {
				found = true
				break
			}
		}
		if !found {
			return false
		}
	}
	return true
}
