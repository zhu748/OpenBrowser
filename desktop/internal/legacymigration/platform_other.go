//go:build !unix

package legacymigration

import "os"

func openRegular(root *os.Root, name string) (*os.File, error) { return root.Open(name) }

// Files are synced before publication. Windows lacks portable directory fsync;
// real host power-failure durability needs platform-specific validation.
func syncDirectory(string) error { return nil }
