//go:build !linux && !darwin

package main

import "os"

// The preview uses the platform user configuration directory; native Windows
// access-control/ACL validation is a separate migration acceptance gate.
func privatePreviewDirectory(info os.FileInfo) bool { return info.IsDir() }
