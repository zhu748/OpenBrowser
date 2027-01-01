//go:build !windows

package main

import "os"

func createFixtureConfig(path string) error { return os.Mkdir(path, 0700) }
