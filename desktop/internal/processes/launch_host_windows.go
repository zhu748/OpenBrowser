//go:build windows

package processes

import (
	"errors"
	"fmt"
	"syscall"
	"unsafe"
)

// CheckBrowserLaunchHost is the same read-only preflight used in Start. The
// Mozilla launcher wait flag can suppress its shell de-elevation fallback,
// so never start Firefox/Camoucat from an elevated OpenBrowser process.
// Token query/close errors are also a refusal, not a bypass.
func CheckBrowserLaunchHost(f Family) error {
	if f != Firefox {
		return nil
	}
	elevated, err := windowsHostElevated()
	if err != nil {
		return fmt.Errorf("cannot verify non-elevated Windows browser host: %w", err)
	}
	if elevated {
		return ErrElevatedBrowserHost
	}
	return nil
}

func windowsHostElevated() (bool, error) {
	token, err := syscall.OpenCurrentProcessToken()
	if err != nil {
		return false, err
	}
	var elevated, returned uint32
	err = syscall.GetTokenInformation(token, syscall.TokenElevation, (*byte)(unsafe.Pointer(&elevated)), uint32(unsafe.Sizeof(elevated)), &returned)
	err = errors.Join(err, token.Close())
	if err != nil {
		return false, err
	}
	if returned != uint32(unsafe.Sizeof(elevated)) {
		return false, fmt.Errorf("unexpected TokenElevation response size %d", returned)
	}
	return elevated != 0, nil
}
