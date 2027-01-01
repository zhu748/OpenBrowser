//go:build darwin && cgo && desktop && !bindings

package main

// Wails v2.17.8's macOS file dialog implementation references UTType when
// built with a modern Xcode SDK. The Wails CLI adds UniformTypeIdentifiers
// itself, but the direct Go entrypoint (also used for the private native
// preview) must link it too. This framework shipped in macOS 11, before the
// Go 1.26 toolchain's macOS 12 minimum; no deployment target is raised.
// Keep this narrative outside the C preamble.

// #cgo LDFLAGS: -framework UniformTypeIdentifiers
import "C"
