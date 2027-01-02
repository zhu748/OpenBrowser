//go:build desktop || bindings

package main

import (
	"context"
	"log"

	"github.com/wailsapp/wails/v2"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
	wailsruntime "github.com/wailsapp/wails/v2/pkg/runtime"
	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
)

func main() {
	if processes.RunWatchdogIfRequested() {
		return
	}
	app := NewApp(kernels.NewCatalog())
	err := wails.Run(&options.App{
		Title: "OpenBrowser (migration preview)",
		Width: 1280, Height: 800,
		MinWidth: 960, MinHeight: 640,
		AssetServer: &assetserver.Options{Assets: assets},
		OnStartup: func(ctx context.Context) {
			app.setMigrationPicker(func() (string, error) {
				return wailsruntime.OpenDirectoryDialog(ctx, wailsruntime.OpenDialogOptions{Title: "Select a verified offline SQLite snapshot directory"})
			})
			app.setMigrationGroupStagePicker(func() (string, error) {
				return wailsruntime.OpenDirectoryDialog(ctx, wailsruntime.OpenDialogOptions{Title: "Select a private reviewed group metadata staging directory"})
			})
			app.setExtensionPicker(func(kind string) (string, error) {
				if kind == "directory" {
					return wailsruntime.OpenDirectoryDialog(ctx, wailsruntime.OpenDialogOptions{Title: "Select an unpacked local extension"})
				}
				return wailsruntime.OpenFileDialog(ctx, wailsruntime.OpenDialogOptions{Title: "Select a local extension archive", Filters: []wailsruntime.FileFilter{{DisplayName: "ZIP / XPI extensions", Pattern: "*.zip;*.xpi"}}})
			})
			app.setLocalKernelPicker(func() (string, error) {
				return wailsruntime.OpenFileDialog(ctx, wailsruntime.OpenDialogOptions{Title: "Select a local browser kernel executable"})
			})
		},
		OnShutdown: app.shutdown,
		Bind:       []interface{}{app},
	})
	if err != nil {
		log.Fatal(err)
	}
}
