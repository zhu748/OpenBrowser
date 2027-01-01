//go:build !windows

package kernels

import "context"

// Unix root-relative rename preserves the open directory and descendant
// handles. Store.Install performs the same pre- and post-publication checks.
func (st *installStage) renamePrepared(ctx context.Context, name string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := st.versions.Rename(st.name, name); err != nil {
		return err
	}
	st.renamed = true
	return nil
}
