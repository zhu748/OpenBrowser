//go:build !linux && !darwin && !windows

package workspacecatalog

import "os"

func localPath(string) bool                                      { return false }
func safeDirectory(*os.Root, os.FileInfo, bool) bool             { return false }
func safeFile(*os.File, os.FileInfo, *os.Root, os.FileInfo) bool { return false }
func regularOpen(*os.Root, string, int) (*os.File, error)        { return nil, ErrInvalid }
func lockExclusive(*os.File) (bool, error)                       { return false, ErrInvalid }
func syncRoot(*os.Root) error                                    { return ErrInvalid }
