//go:build desktop || bindings

package main

import (
	"log"

	"github.com/wailsapp/wails/v2"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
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
		OnShutdown:  app.shutdown,
		Bind:        []interface{}{app},
	})
	if err != nil {
		log.Fatal(err)
	}
}
