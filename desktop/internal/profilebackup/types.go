// Package profilebackup snapshots stopped, revision-checked preview profiles.
// It creates only private local copies. It never modifies browser data or
// switches a profile's kernel, and must not be directly bound to the renderer.
package profilebackup

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
	"regexp"
	"time"
)

const schema = 1
const (
	maxEntries               = 100000
	maxFile            int64 = 8 << 30
	maxBytes           int64 = 16 << 30
	maxStore           int64 = 32 << 30
	freeReserve        int64 = 256 << 20
	allocationOverhead int64 = 8192
)

var (
	ErrInvalid                = errors.New("invalid preview backup request")
	ErrUnsafe                 = errors.New("backup source contains an unsafe entry")
	ErrChanged                = errors.New("backup data changed during verification")
	ErrCapacity               = errors.New("profile backup exceeds local storage limits")
	ErrIntegrity              = errors.New("preview backup integrity verification failed")
	ErrDurabilityUncertain    = errors.New("backup copy published; disk durability could not be confirmed")
	ErrPublicationUnconfirmed = errors.New("backup publication could not be confirmed; reconcile before retrying")
	identifier                = regexp.MustCompile(`^[0-9a-f]{32}$`)
	digestPattern             = regexp.MustCompile(`^[0-9a-f]{64}$`)
	versionPattern            = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,119}$`)
)

type Manifest struct {
	ManifestSHA256 string           `json:"manifestSHA256"`
	Schema         int              `json:"schema"`
	ID             string           `json:"id"`
	ProfileID      string           `json:"profileId"`
	DataDirID      string           `json:"dataDirId"`
	Revision       uint64           `json:"revision"`
	Family         profiledb.Family `json:"family"`
	Version        string           `json:"version"`
	KernelDigest   string           `json:"kernelDigest"`
	PayloadSHA256  string           `json:"payloadSHA256"`
	Bytes          int64            `json:"bytes"`
	Entries        int              `json:"entries"`
	CreatedAt      time.Time        `json:"createdAt"`
}

func (m Manifest) valid() bool {
	return digestPattern.MatchString(m.ManifestSHA256) && m.ManifestSHA256 == manifestHash(m) && m.Schema == schema && identifier.MatchString(m.ID) && identifier.MatchString(m.ProfileID) && identifier.MatchString(m.DataDirID) && m.Revision > 0 && m.Revision <= 1<<53-1 && (m.Family == profiledb.Chromium || m.Family == profiledb.Firefox) && versionPattern.MatchString(m.Version) && digestPattern.MatchString(m.KernelDigest) && digestPattern.MatchString(m.PayloadSHA256) && m.Bytes >= 0 && m.Bytes <= maxBytes && m.Entries >= 0 && m.Entries <= maxEntries && !m.CreatedAt.IsZero()
}

// A restore is only a verified staged copy for later, explicit application.
// The caller must not present it as an applied restore or run a browser on it.
type StagedRestore struct {
	ManifestSHA256 string    `json:"manifestSHA256"`
	Schema         int       `json:"schema"`
	ID             string    `json:"id"`
	Backup         Manifest  `json:"backup"`
	TargetRevision uint64    `json:"targetRevision"`
	CreatedAt      time.Time `json:"createdAt"`
}

func (r StagedRestore) valid() bool {
	return digestPattern.MatchString(r.ManifestSHA256) && r.ManifestSHA256 == restoreHash(r) && r.Schema == schema && identifier.MatchString(r.ID) && r.Backup.valid() && r.TargetRevision > 0 && r.TargetRevision <= 1<<53-1 && !r.CreatedAt.IsZero()
}

func hashJSON(v any) string {
	encoded, e := json.Marshal(v)
	if e != nil {
		return ""
	}
	sum := sha256.Sum256(encoded)
	return hex.EncodeToString(sum[:])
}
func manifestHash(m Manifest) string     { m.ManifestSHA256 = ""; return hashJSON(m) }
func restoreHash(r StagedRestore) string { r.ManifestSHA256 = ""; return hashJSON(r) }
