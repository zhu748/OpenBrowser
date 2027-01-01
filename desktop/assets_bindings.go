//go:build bindings

package main

import "embed"

// The Wails bindings generator executes before Vite builds. It never serves
// assets. Production requires the real dist directory via assets_desktop.go.
var assets embed.FS
