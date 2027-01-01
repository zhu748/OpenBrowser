package profilebackup

import (
	"context"

	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

// VerifyForProfile verifies an explicitly selected existing backup of the
// exact preview profile. It never reads the live browser payload, creates a
// new backup, stages a restore, or changes the profile's pin. The association
// check and selected payload verification use the same pinned backup lock;
// a backup belonging to another profile is rejected before hashing payload.
func (s *Store) VerifyForProfile(ctx context.Context, profileID, backupID string) (Manifest, error) {
	if !identifier.MatchString(profileID) || !identifier.MatchString(backupID) {
		return Manifest{}, ErrInvalid
	}
	root, release, e := s.acquire(ctx)
	if e != nil {
		return Manifest{}, e
	}
	defer release()
	p, e := s.db.GetProfile(profileID)
	if e != nil {
		return Manifest{}, e
	}
	if e = ctx.Err(); e != nil {
		return Manifest{}, e
	}
	m, copied, e := snapshot(root, backupID)
	if e != nil {
		return Manifest{}, e
	}
	defer copied.close()
	if m.ID != backupID || m.ProfileID != p.ID || m.Family != p.Family || m.Revision > p.Revision {
		return Manifest{}, ErrInvalid
	}
	// The same persisted revision must identify the exact same generation.
	// Older revisions can refer to retired copy-on-write generations; verify
	// their own private backup bytes, without opening the old live directory.
	if m.Revision == p.Revision && (m.DataDirID != p.DataDirID || m.Version != p.Version || m.KernelDigest != p.KernelDigest) {
		return Manifest{}, ErrIntegrity
	}
	if e = copied.verify(ctx, m, m); e != nil {
		return Manifest{}, e
	}
	current, e := s.db.GetProfile(profileID)
	if e != nil {
		return Manifest{}, e
	}
	if current != p {
		return Manifest{}, profiledb.ErrStale
	}
	if e = copied.validate(); e != nil {
		return Manifest{}, e
	}
	if e = ctx.Err(); e != nil {
		return Manifest{}, e
	}
	return m, nil
}
