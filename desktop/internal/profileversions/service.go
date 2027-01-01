// Package profileversions orchestrates explicit, copy-on-write version changes
// of stopped preview-only profiles. No method launches, overwrites or removes
// browser data. The DB generation pointer is the sole activation authority.
package profileversions

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/profilebackup"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

var (
	ErrInvalid    = errors.New("invalid preview version transition")
	ErrDirection  = errors.New("version transition direction is not strictly newer/older; use explicit verified history")
	ErrPrerelease = errors.New("prerelease or unknown publication channel requires explicit confirmation")
)

type Verifier interface {
	Verify(context.Context, kernels.InstallRef) (kernels.Installed, error)
}
type Service struct {
	db      *profiledb.Store
	backups *profilebackup.Store
	kernels Verifier
	fault   func(phase string) error // tests only: crash/failure phase boundary
}
type Receipt struct {
	State  string                       `json:"state"`
	Before profiledb.Profile            `json:"before"`
	After  profiledb.Profile            `json:"after"`
	Backup profilebackup.Manifest       `json:"backup"`
	Stage  *profilebackup.StagedRestore `json:"stage,omitempty"`
}

func New(db *profiledb.Store, backups *profilebackup.Store, verifier Verifier) (*Service, error) {
	if db == nil || backups == nil || verifier == nil {
		return nil, ErrInvalid
	}
	return &Service{db: db, backups: backups, kernels: verifier}, nil
}
func (s *Service) boundary(ctx context.Context, phase string) error {
	if e := ctx.Err(); e != nil {
		return e
	}
	if s.fault == nil {
		return nil
	}
	return s.fault(phase)
}
func familyID(f profiledb.Family) kernels.KernelID {
	switch f {
	case profiledb.Chromium:
		return kernels.FingerprintChromium
	case profiledb.Firefox:
		return kernels.Camoucat
	}
	return ""
}
func (s *Service) verify(ctx context.Context, ref kernels.InstallRef, tag string) (kernels.Installed, error) {
	v, e := s.kernels.Verify(ctx, ref)
	if e != nil {
		return kernels.Installed{}, e
	}
	if v.Ref != ref || v.Integrity != "verified" || v.Tag == "" || (tag != "" && v.Tag != tag) {
		return kernels.Installed{}, ErrInvalid
	}
	return v, nil
}
func (s *Service) target(ctx context.Context, p profiledb.Profile, ref kernels.InstallRef, acceptBeta, older bool) (kernels.Installed, error) {
	if p.Archived {
		return kernels.Installed{}, profiledb.ErrProfileArchived
	}
	family := familyID(p.Family)
	if family == "" || ref.Kernel != family || ref.SHA256 == p.KernelDigest {
		return kernels.Installed{}, ErrInvalid
	}
	if _, e := s.verify(ctx, kernels.InstallRef{Kernel: family, SHA256: p.KernelDigest}, p.Version); e != nil {
		return kernels.Installed{}, fmt.Errorf("verify current pinned kernel: %w", e)
	}
	v, e := s.verify(ctx, ref, "")
	if e != nil {
		return v, e
	}
	direction, ok := compare(p.Family, v.Tag, p.Version)
	if !ok || (!older && direction <= 0) || (older && direction >= 0) {
		return kernels.Installed{}, ErrDirection
	}
	if (v.Prerelease || !v.PrereleaseKnown || strings.Contains(v.Tag, "-")) && !acceptBeta {
		return kernels.Installed{}, ErrPrerelease
	}
	return v, nil
}
func exactBackup(m profilebackup.Manifest, v kernels.Installed) bool {
	return m.Version == v.Tag && m.KernelDigest == v.Ref.SHA256
}
func (s *Service) Update(ctx context.Context, id string, revision uint64, target kernels.InstallRef, acceptPrerelease bool) (Receipt, error) {
	return s.apply(ctx, id, revision, target, acceptPrerelease, "", "")
}

// StageRollback is intentionally not activation. Explicit subsequent
// ApplyRollback must select the exact same backup and stage IDs, target ref,
// current profile revision and prerelease decision.
func (s *Service) StageRollback(ctx context.Context, id string, revision uint64, backupID string, target kernels.InstallRef, acceptPrerelease bool) (profilebackup.StagedRestore, error) {
	var result profilebackup.StagedRestore
	err := s.backups.WithStopped(ctx, id, revision, func(tx *profilebackup.Stopped) error {
		p := tx.Profile()
		v, e := s.target(ctx, p, target, acceptPrerelease, true)
		if e != nil {
			return e
		}
		m, e := tx.HistoricalManifest(backupID)
		if e != nil {
			return e
		}
		if !exactBackup(m, v) {
			return ErrInvalid
		}
		result, e = tx.StageHistoricalRestore(m)
		if e == nil && result.Backup != m {
			return ErrInvalid
		}
		return e
	})
	return result, err
}
func (s *Service) ApplyRollback(ctx context.Context, id string, revision uint64, backupID, stageID string, target kernels.InstallRef, acceptPrerelease bool) (Receipt, error) {
	if backupID == "" || stageID == "" {
		return Receipt{}, ErrInvalid
	}
	return s.apply(ctx, id, revision, target, acceptPrerelease, backupID, stageID)
}
func (s *Service) apply(ctx context.Context, id string, revision uint64, target kernels.InstallRef, acceptPrerelease bool, backupID, stageID string) (Receipt, error) {
	receipt := Receipt{State: "not_published"}
	older := backupID != ""
	err := s.backups.WithStopped(ctx, id, revision, func(tx *profilebackup.Stopped) error {
		p := tx.Profile()
		receipt.Before = p
		v, e := s.target(ctx, p, target, acceptPrerelease, older)
		if e != nil {
			return e
		}
		if older {
			m, e := tx.HistoricalManifest(backupID)
			if e != nil {
				return e
			}
			st, e := tx.HistoricalStage(stageID)
			if e != nil {
				return e
			}
			if m != st.Backup || !exactBackup(m, v) {
				return ErrInvalid
			}
			receipt.Stage = &st
		}
		if e = s.boundary(ctx, "validated"); e != nil {
			return e
		}
		// Durable backup of the current generation is mandatory even on rollback.
		receipt.Backup, e = tx.Snapshot()
		if e != nil {
			return e
		}
		if e = s.boundary(ctx, "backed_up"); e != nil {
			return e
		}
		candidate, e := s.db.PrepareGeneration(id, revision, profiledb.KernelPin{Family: p.Family, Version: v.Tag, KernelDigest: v.Ref.SHA256})
		if e != nil {
			return e
		}
		defer s.db.DiscardGeneration(candidate)
		if e = s.boundary(ctx, "candidate_reserved"); e != nil {
			return e
		}
		var proof *profilebackup.CandidateProof
		if older {
			proof, e = tx.PopulateStagedRestore(candidate, *receipt.Stage)
		} else {
			proof, e = tx.PopulateSnapshot(candidate, receipt.Backup)
		}
		if e != nil {
			return e
		}
		if e = s.boundary(ctx, "candidate_populated"); e != nil {
			return e
		}
		// Verify immutable installed generations once more before metadata commit;
		// process admission re-verifies independently at launch.
		again, err := s.target(ctx, p, target, acceptPrerelease, older)
		if err != nil {
			return err
		}
		if again.Ref != v.Ref || again.Tag != v.Tag || again.Prerelease != v.Prerelease || again.PrereleaseKnown != v.PrereleaseKnown {
			return ErrInvalid
		}
		if e = s.boundary(ctx, "before_publish"); e != nil {
			return e
		}
		var proofErr error
		next, e := s.db.CommitGeneration(candidate, func(dir string) error { proofErr = proof.Validate(dir); return proofErr })
		if errors.Is(e, profiledb.ErrPublicationUnconfirmed) {
			// A transaction may have crossed the metadata rename boundary but
			// no authoritative visible state receipt could be established.
			receipt.State = "publication_unconfirmed"
			return e
		}
		if e != nil && !errors.Is(e, profiledb.ErrDurabilityUncertain) {
			if proofErr != nil {
				return errors.Join(e, proofErr)
			}
			return e
		}
		receipt.After = next
		receipt.State = "published"
		if e != nil {
			receipt.State = "published_unconfirmed"
			return e
		}
		// Do not convert cancellation after atomic commit into a failed activation.
		if s.fault != nil {
			return s.fault("after_publish")
		}
		return nil
	})
	return receipt, err
}
