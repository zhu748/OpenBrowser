//go:build !linux && !darwin && !windows

package main

import "os"

// Non-Windows fallback; Windows has a dedicated handle-based ACL gate.
func privatePreviewDirectory(info os.FileInfo) bool { return info.IsDir() }
