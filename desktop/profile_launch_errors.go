package main

import (
	"errors"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
)

// The renderer receives a fixed public code, not the kernel diagnostics,
// underlying absolute paths, or a fabricated ProcessStatus. This is a
// definitive refusal before process admission.
var errPreviewLaunchPathTooLong = errors.New("preview_launch_path_too_long")

func publicPreviewLaunchError(err error) error {
	if errors.Is(err, kernels.ErrLaunchPathTooLong) {
		return errPreviewLaunchPathTooLong
	}
	return err
}
