package main

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
)

type localKernelPicker func() (string, error)

type localKernelState struct {
	mu   sync.Mutex
	pick localKernelPicker
}

// LocalKernelCheck summarizes a native-picker-selected local executable without
// executing it or trusting arbitrary renderer paths.
type LocalKernelCheck struct {
	Cancelled bool   `json:"cancelled"`
	FileName  string `json:"fileName,omitempty"`
	Family    string `json:"family,omitempty"`
	Format    string `json:"format,omitempty"`
	SizeBytes int64  `json:"sizeBytes,omitempty"`
	SHA256    string `json:"sha256,omitempty"`
	Note      string `json:"note,omitempty"`
}

func (a *App) setLocalKernelPicker(p localKernelPicker) {
	a.localKernel.mu.Lock()
	defer a.localKernel.mu.Unlock()
	a.localKernel.pick = p
}

func detectExecutableFormat(head []byte) string {
	if len(head) >= 4 && head[0] == 0x7f && head[1] == 'E' && head[2] == 'L' && head[3] == 'F' {
		return "ELF"
	}
	if len(head) >= 2 && head[0] == 'M' && head[1] == 'Z' {
		return "PE"
	}
	if len(head) >= 4 {
		magic := uint32(head[0])<<24 | uint32(head[1])<<16 | uint32(head[2])<<8 | uint32(head[3])
		switch magic {
		case 0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca:
			return "Mach-O"
		}
	}
	return ""
}

func inferKernelFamilyFromName(name string) string {
	low := strings.ToLower(name)
	switch {
	case strings.Contains(low, "camou") || strings.Contains(low, "firefox"):
		return "camoucat"
	case strings.Contains(low, "chrom"):
		return "fingerprint-chromium"
	default:
		return "unknown"
	}
}

// SelectLocalKernelExecutable opens a native file chooser, validates that the
// chosen file is a host-compatible native executable header, and computes its
// SHA-256 digest (read-only; managed installs still come from verified releases).
func (a *App) SelectLocalKernelExecutable() (LocalKernelCheck, error) {
	if err := a.ctx.Err(); err != nil {
		return LocalKernelCheck{}, err
	}
	a.localKernel.mu.Lock()
	pick := a.localKernel.pick
	a.localKernel.mu.Unlock()
	if pick == nil {
		return LocalKernelCheck{}, errors.New("native kernel file picker unavailable")
	}
	selected, err := pick()
	if err != nil {
		return LocalKernelCheck{}, err
	}
	if strings.TrimSpace(selected) == "" {
		return LocalKernelCheck{Cancelled: true}, nil
	}
	info, err := os.Stat(selected)
	if err != nil || !info.Mode().IsRegular() {
		return LocalKernelCheck{}, errors.New("selected kernel file is not a readable regular file")
	}
	f, err := os.Open(selected)
	if err != nil {
		return LocalKernelCheck{}, errors.New("unable to open selected kernel file")
	}
	defer f.Close()
	var head [4]byte
	n, _ := io.ReadFull(f, head[:])
	format := detectExecutableFormat(head[:n])
	if format == "" {
		return LocalKernelCheck{}, errors.New("selected file is not a recognized ELF, PE, or Mach-O executable")
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return LocalKernelCheck{}, errors.New("unable to read selected kernel file")
	}
	h := sha256.New()
	// Bound inspection hashing to 512 MiB.
	if _, err := io.Copy(h, io.LimitReader(f, 512<<20)); err != nil {
		return LocalKernelCheck{}, errors.New("failed to hash selected kernel file")
	}
	hostFmt := map[string]string{"linux": "ELF", "windows": "PE", "darwin": "Mach-O"}[runtime.GOOS]
	note := "Verified executable header locally. Managed profiles continue to launch verified release generations."
	if hostFmt != "" && format != hostFmt {
		note = "Warning: binary format (" + format + ") does not match host OS (" + runtime.GOOS + ")."
	}
	return LocalKernelCheck{
		FileName:  filepath.Base(selected),
		Family:    inferKernelFamilyFromName(filepath.Base(selected)),
		Format:    format,
		SizeBytes: info.Size(),
		SHA256:    hex.EncodeToString(h.Sum(nil)),
		Note:      note,
	}, nil
}
