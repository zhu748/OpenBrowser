//go:build !unix && !windows

package legacymigration

import "os"

func backupLocalPath(string) bool                                            { return false }
func backupDirectorySafe(*os.Root, os.FileInfo, bool) bool                   { return false }
func backupSourceFileSafe(*os.File, os.FileInfo, *os.Root, os.FileInfo) bool { return false }
func backupPrivateFile(*os.File) bool                                        { return false }
func syncBackupRoot(*os.Root) error                                          { return ErrDurability }
