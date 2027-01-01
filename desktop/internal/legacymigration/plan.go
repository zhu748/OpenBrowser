package legacymigration

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	planSchema          = 1
	maxPlanPrimary      = 10000
	maxPlanRows         = 30000
	maxPlanPayloadBytes = 8 << 20
	maxExactNumber      = 1<<53 - 1
)

var (
	ErrSnapshotRequired       = errors.New("explicit selection of a verified private standalone SQLite snapshot required")
	ErrPlanCapacity           = errors.New("migration plan exceeds bounded record limits; original snapshot retained")
	ErrSnapshotDigestMismatch = errors.New("selected snapshot digest differs from expected receipt")
	legacyIDPattern           = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
	legacyExtensionIDPattern  = regexp.MustCompile(`^[A-Za-z0-9_-]{1,100}$`)
	legacyVersionPattern      = regexp.MustCompile(`^[vV]?[0-9]+(?:\.[0-9]+)*(?:[A-Za-z][-A-Za-z0-9._+]*|[-+][A-Za-z0-9._+-]+)?$`)
	legacyNamePathPattern     = regexp.MustCompile(`(^|[\s([{"'])(?:/[\S]+|[A-Za-z]:[\\/][\S]+|\\\\[\S]+|~/[\S]+|\.\./[\S]+)`)
	legacyNameURLPattern      = regexp.MustCompile(`(?i)\b(?:(?:https?|ftp|sftp|file|ssh|socks[45h]?|wss?):/[\S]+|mailto:[\S]+@|www\.[a-z0-9.-]+(?:/|\b)|[a-z0-9.-]+\.[a-z]{2,}/[\S]+|data:[^\s,]+,|javascript:\S+)`)
	legacyNameLoginPattern    = regexp.MustCompile(`(?i)[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}|[^:\s@]+:[^:\s@]+@[^\s@]+`)
	legacyNameSecretPattern   = regexp.MustCompile(`(?i)\b(?:password|passwd|pwd|token|secret|api[-_ ]?key|access[-_ ]?token|session[-_ ]?(?:id|token)|cookie|authorization|totp[-_ ]?secret)\s*[:=]\s*\S+|\bbearer\s+[A-Z0-9._~+/=-]{8,}|\b(?:sk-[A-Z0-9_-]{20,}|ghp_[A-Z0-9]{20,}|github_pat_[A-Z0-9_]{20,}|gh[ours]_[A-Z0-9]{20,}|xox[baprs]-[A-Z0-9-]{16,})\b|\beyJ[A-Z0-9_-]{8,}\.[A-Z0-9_-]{8,}\.[A-Z0-9_-]{8,}\b`)
)

type Disposition string

const (
	MetadataCandidate Disposition = "metadata_candidate"
	Blocked           Disposition = "blocked"
	ArchiveOnly       Disposition = "archive_only"
)

type PayloadKind string

const (
	PlainJSON         PayloadKind = "plaintext_object"
	OpaqueSafeStorage PayloadKind = "opaque_obs1"
	OpaqueAES         PayloadKind = "opaque_obe1"
	UnknownPayload    PayloadKind = "unknown_or_malformed"
	OversizedPayload  PayloadKind = "oversized_uninspected"
)

type IssueCode string

const (
	InvalidID                IssueCode = "invalid_or_unavailable_id"
	InvalidName              IssueCode = "invalid_or_unavailable_name"
	CaseCollision            IssueCode = "case_colliding_legacy_id"
	OpaqueRecord             IssueCode = "encrypted_record_not_unlocked"
	UnusablePayload          IssueCode = "unknown_malformed_or_oversized_payload"
	DuplicateJSONKeys        IssueCode = "duplicate_top_level_json_keys"
	IdentityMismatch         IssueCode = "payload_id_does_not_match_row"
	NameMismatch             IssueCode = "payload_name_does_not_match_row"
	GroupMismatch            IssueCode = "payload_group_does_not_match_row"
	TrashMismatch            IssueCode = "payload_trash_state_does_not_match_row"
	UnknownTrash             IssueCode = "unknown_trash_state"
	RecycledArchived         IssueCode = "recycled_profile_archive_only"
	Quarantined              IssueCode = "legacy_decode_quarantine_present"
	InvalidGroupLink         IssueCode = "invalid_group_reference"
	DanglingGroup            IssueCode = "missing_referenced_group"
	BlockedGroup             IssueCode = "referenced_group_requires_review"
	FamilyUnspecified        IssueCode = "browser_family_unspecified"
	FamilyUnsupported        IssueCode = "browser_family_unsupported"
	VersionUnspecified       IssueCode = "kernel_version_unspecified"
	VersionLatest            IssueCode = "kernel_latest_request_unpinned"
	VersionUnverified        IssueCode = "kernel_version_hint_unverified"
	VersionUnsupported       IssueCode = "kernel_version_label_unrecognized"
	FamilyDataUnverified     IssueCode = "browser_data_family_and_version_compatibility_not_checked"
	OtherFieldsArchived      IssueCode = "unmapped_fields_retained_only_in_snapshot"
	DanglingProfile          IssueCode = "missing_referenced_profile"
	DanglingExtension        IssueCode = "missing_referenced_extension"
	InvalidAssignment        IssueCode = "invalid_extension_assignment_id"
	OtherSchemaArchived      IssueCode = "additional_schema_content_archived"
	ExtensionsArchived       IssueCode = "extensions_and_assignments_archive_only"
	OtherStoresNotInspected  IssueCode = "other_legacy_stores_and_user_data_not_inspected"
	ExplicitApprovalRequired IssueCode = "explicit_approved_plan_and_installed_generation_mapping_required"
)

type GroupPlan struct {
	SourceRow   string      `json:"sourceRow"`
	LegacyID    string      `json:"legacyId,omitempty"`
	Name        string      `json:"name,omitempty"`
	Payload     PayloadKind `json:"payload"`
	Disposition Disposition `json:"disposition"`
	Issues      []IssueCode `json:"issues"`
}
type ProfilePlan struct {
	SourceRow     string      `json:"sourceRow"`
	LegacyID      string      `json:"legacyId,omitempty"`
	Name          string      `json:"name,omitempty"`
	LegacyGroupID string      `json:"legacyGroupId,omitempty"`
	GroupLink     string      `json:"groupLink"`
	LegacyNumber  *int64      `json:"legacyNumber,omitempty"`
	Status        string      `json:"status"`
	Payload       PayloadKind `json:"payload"`
	// Hints only. The legacy payload carries no verified generation digest.
	// Never synthesize one or select a target from these strings.
	FamilyHint                             string      `json:"familyHint,omitempty"`
	VersionHint                            string      `json:"versionHint,omitempty"`
	VersionRequest                         string      `json:"versionRequest"`
	RequiresInstalledGenerationMapping     bool        `json:"requiresInstalledGenerationMapping"`
	RequiresBrowserDataCompatibilityReview bool        `json:"requiresBrowserDataCompatibilityReview"`
	Disposition                            Disposition `json:"disposition"`
	Issues                                 []IssueCode `json:"issues"`
}
type ExtensionPlan struct {
	SourceRow   string      `json:"sourceRow"`
	LegacyID    string      `json:"legacyId,omitempty"`
	Payload     PayloadKind `json:"payload"`
	Disposition Disposition `json:"disposition"`
	Issues      []IssueCode `json:"issues"`
}
type AssignmentPlan struct {
	SourceRow         string      `json:"sourceRow"`
	LegacyProfileID   string      `json:"legacyProfileId,omitempty"`
	LegacyExtensionID string      `json:"legacyExtensionId,omitempty"`
	Link              string      `json:"link"`
	Disposition       Disposition `json:"disposition"`
	Issues            []IssueCode `json:"issues"`
}
type PlanSummary struct {
	GroupCandidates         int64 `json:"groupCandidates"`
	GroupBlocked            int64 `json:"groupBlocked"`
	ProfileCandidates       int64 `json:"profileCandidates"`
	ProfileBlocked          int64 `json:"profileBlocked"`
	ProfileArchived         int64 `json:"profileArchived"`
	OpaqueProfiles          int64 `json:"opaqueProfiles"`
	DanglingGroupLinks      int64 `json:"danglingGroupLinks"`
	ArchivedExtensions      int64 `json:"archivedExtensions"`
	ArchivedAssignments     int64 `json:"archivedAssignments"`
	DanglingAssignments     int64 `json:"danglingAssignments"`
	InvalidAssignments      int64 `json:"invalidAssignments"`
	AdditionalColumns       int64 `json:"additionalColumns"`
	AdditionalSchemaObjects int64 `json:"additionalSchemaObjects"`
	ActiveRows              int64 `json:"activeRows"`
	RecycledRows            int64 `json:"recycledRows"`
	UnknownStatusRows       int64 `json:"unknownStatusRows"`
}

// MigrationPlan is a private, non-executable metadata dry-run. Even candidate
// rows require review, explicit new IDs and installed-generation mapping.
// Neither digest is a signature or proof of user authorization.
type MigrationPlan struct {
	Schema                         int              `json:"schema"`
	SourceSHA256                   string           `json:"sourceSHA256"`
	SourceBytes                    int64            `json:"sourceBytes"`
	PlanSHA256                     string           `json:"planSHA256"`
	Report                         Report           `json:"sourceReport"`
	Summary                        PlanSummary      `json:"summary"`
	Groups                         []GroupPlan      `json:"groups"`
	Profiles                       []ProfilePlan    `json:"profiles"`
	Extensions                     []ExtensionPlan  `json:"extensions"`
	Assignments                    []AssignmentPlan `json:"assignments"`
	GlobalIssues                   []IssueCode      `json:"globalIssues"`
	RequiresUserApproval           bool             `json:"requiresUserApproval"`
	RequiresExplicitKernelMappings bool             `json:"requiresExplicitKernelMappings"`
	ApplyAllowed                   bool             `json:"applyAllowed"`
}

func planDigest(p MigrationPlan) (string, error) {
	p.PlanSHA256 = ""
	b, e := json.Marshal(p)
	if e != nil {
		return "", e
	}
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:]), nil
}

// VerifyDigest checks this plan's contents against its recorded checksum. A
// future applying caller must additionally match a separately user-approved
// digest and still verify the original frozen snapshot and installed kernels.
func (p MigrationPlan) VerifyDigest() bool {
	if p.Schema != planSchema || p.ApplyAllowed || !p.RequiresUserApproval || !p.RequiresExplicitKernelMappings {
		return false
	}
	hash, e := planDigest(p)
	return e == nil && p.PlanSHA256 != "" && hash == p.PlanSHA256
}

func safeLegacyID(v sql.NullString, extension bool) string {
	pattern := legacyIDPattern
	if extension {
		pattern = legacyExtensionIDPattern
	}
	if !v.Valid || !pattern.MatchString(v.String) {
		return ""
	}
	return v.String
}
func safeLegacyName(v sql.NullString) string {
	if !v.Valid || !utf8.ValidString(v.String) || strings.TrimSpace(v.String) == "" || utf8.RuneCountInString(v.String) > 100 ||
		strings.IndexFunc(v.String, func(r rune) bool {
			return unicode.IsControl(r) || (unicode.Is(unicode.Cf, r) && r != '\u200c' && r != '\u200d') || r == '\u2028' || r == '\u2029'
		}) >= 0 {
		return ""
	}
	// Names are display hints, not a channel to expose a URL, absolute
	// filesystem path, common login/secret syntax, or arbitrary payloads.
	s := v.String
	if strings.Contains(s, "://") || legacyNamePathPattern.MatchString(s) || legacyNameURLPattern.MatchString(s) || legacyNameLoginPattern.MatchString(s) || legacyNameSecretPattern.MatchString(s) {
		return ""
	}
	return s
}
func rowRef(n int64) string { return strconv.FormatInt(n, 10) }
func addIssue(issues []IssueCode, code IssueCode) []IssueCode {
	for _, existing := range issues {
		if existing == code {
			return issues
		}
	}
	return append(issues, code)
}

// PlanFromSnapshot is backend-only. The caller must explicitly select the
// private output of verified offline backup (or a separately verified copy),
// not a live application's database or arbitrary renderer path. No source or
// target files are written. The snapshot's private local checksum is bound
// to this deterministic, review-only plan.
func PlanFromSnapshot(ctx context.Context, privateSnapshotDir string, confirmedSnapshot bool) (MigrationPlan, error) {
	return planFromSnapshot(ctx, privateSnapshotDir, confirmedSnapshot, nil, nil)
}

// The optional private boundary hooks exist only to exercise path swaps and
// in-place changes deterministically in synthetic tests. The public method
// never supplies hooks or accepts callbacks from callers.
func planFromSnapshot(ctx context.Context, privateSnapshotDir string, confirmedSnapshot bool, beforeQuery, afterQuery func()) (MigrationPlan, error) {
	return planFromSnapshotDigest(ctx, privateSnapshotDir, confirmedSnapshot, "", beforeQuery, afterQuery)
}

// PlanFromSnapshotMatchingDigest requires a separately held receipt digest.
// The exact frozen bytes are compared BEFORE SQLite receives any input, so
// a different, valid-looking database cannot silently be parsed as the
// approved snapshot. The digest is a content identity, not authorization or
// proof of origin; a confirmed private snapshot is still required.
func PlanFromSnapshotMatchingDigest(ctx context.Context, privateSnapshotDir string, confirmedSnapshot bool, expectedSHA256 string) (MigrationPlan, error) {
	if !confirmedSnapshot {
		return MigrationPlan{}, ErrSnapshotRequired
	}
	if !validSHA256(expectedSHA256) {
		return MigrationPlan{}, ErrSnapshotDigestMismatch
	}
	return planFromSnapshotDigest(ctx, privateSnapshotDir, confirmedSnapshot, expectedSHA256, nil, nil)
}

func planFromSnapshotDigest(ctx context.Context, privateSnapshotDir string, confirmedSnapshot bool, expectedSHA256 string, beforeQuery, afterQuery func()) (MigrationPlan, error) {
	if !confirmedSnapshot {
		return MigrationPlan{}, ErrSnapshotRequired
	}
	if e := ctx.Err(); e != nil {
		return MigrationPlan{}, e
	}
	source, e := openPlanSource(privateSnapshotDir)
	if e != nil {
		return MigrationPlan{}, e
	}
	defer source.root.Close()
	frozen, e := freezeSnapshot(ctx, source)
	if e != nil {
		return MigrationPlan{}, e
	}
	defer frozen.Close()
	return planFromFrozen(ctx, source, frozen, expectedSHA256, beforeQuery, afterQuery)
}

func validSHA256(value string) bool {
	digest, e := hex.DecodeString(value)
	return e == nil && len(digest) == sha256.Size && value == strings.ToLower(value)
}

func planFromFrozen(ctx context.Context, source *planSource, frozen *frozenSnapshot, expectedSHA256 string, beforeQuery, afterQuery func()) (MigrationPlan, error) {
	if expectedSHA256 != "" && hex.EncodeToString(frozen.digest[:]) != expectedSHA256 {
		return MigrationPlan{}, ErrSnapshotDigestMismatch
	}
	if beforeQuery != nil {
		beforeQuery()
	}
	p, e := queryFrozenPlan(ctx, frozen)
	if afterQuery != nil {
		afterQuery()
	}
	if ctx.Err() != nil {
		return MigrationPlan{}, ctx.Err()
	}
	if frozen.changed.Load() || source.verify() != nil {
		return MigrationPlan{}, ErrSourceChanged
	}
	if e != nil {
		return MigrationPlan{}, e
	}
	if e = frozen.verifySource(ctx, source); e != nil {
		return MigrationPlan{}, e
	}
	p.PlanSHA256, e = planDigest(p)
	if e != nil {
		return MigrationPlan{}, ErrIntegrity
	}
	return p, nil
}

func queryFrozenPlan(ctx context.Context, frozen *frozenSnapshot) (MigrationPlan, error) {
	db, reg, e := openFrozenSQLite(ctx, frozen)
	if e != nil {
		return MigrationPlan{}, e
	}
	defer reg.Close()
	defer db.Close()
	for _, q := range []string{"PRAGMA query_only=ON", "PRAGMA temp_store=MEMORY"} {
		if _, e = db.ExecContext(ctx, q); e != nil {
			return MigrationPlan{}, sqlFailure(ctx, ErrSchema)
		}
	}
	var journal string
	if e = db.QueryRowContext(ctx, "PRAGMA main.journal_mode").Scan(&journal); e != nil || journal != "delete" {
		return MigrationPlan{}, sqlFailure(ctx, ErrSnapshotRequired)
	}
	tx, e := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if e != nil {
		return MigrationPlan{}, sqlFailure(ctx, ErrIntegrity)
	}
	defer tx.Rollback()
	report, e := inspect(ctx, tx)
	if e != nil {
		return MigrationPlan{}, e
	}
	extraColumns, e := plannerSchema(ctx, tx)
	if e != nil {
		return MigrationPlan{}, e
	}
	if report.Profiles > maxPlanPrimary || report.Groups > maxPlanPrimary || report.Extensions > maxPlanRows || report.Assignments > maxPlanRows ||
		report.Profiles+report.Groups+report.Extensions+report.Assignments > maxPlanRows {
		return MigrationPlan{}, ErrPlanCapacity
	}
	p := MigrationPlan{Schema: planSchema, SourceSHA256: hex.EncodeToString(frozen.digest[:]), SourceBytes: frozen.size, Report: report,
		RequiresUserApproval: true, RequiresExplicitKernelMappings: true, ApplyAllowed: false,
		GlobalIssues: []IssueCode{OtherStoresNotInspected, OtherFieldsArchived, ExplicitApprovalRequired}}
	p.Summary.AdditionalColumns = extraColumns
	// Unknown views/triggers are retained in the recovery snapshot only.
	if e = tx.QueryRowContext(ctx, "SELECT (SELECT count(*) FROM main.sqlite_schema WHERE type IN ('view','trigger'))+(SELECT count(*) FROM pragma_table_list WHERE schema='main' AND type IN ('virtual','shadow'))").Scan(&p.Summary.AdditionalSchemaObjects); e != nil {
		return MigrationPlan{}, sqlFailure(ctx, ErrSchema)
	}
	if extraColumns > 0 || report.ExtraTables > 0 || p.Summary.AdditionalSchemaObjects > 0 {
		p.GlobalIssues = append(p.GlobalIssues, OtherSchemaArchived)
	}
	if report.Extensions > 0 || report.Assignments > 0 {
		p.GlobalIssues = append(p.GlobalIssues, ExtensionsArchived)
	}
	if e = buildPlans(ctx, tx, &p); e != nil {
		return MigrationPlan{}, e
	}
	if e = tx.Rollback(); e != nil {
		return MigrationPlan{}, sqlFailure(ctx, ErrIntegrity)
	}
	if e = db.Close(); e != nil {
		return MigrationPlan{}, ErrIntegrity
	}
	if e = reg.Close(); e != nil {
		return MigrationPlan{}, ErrIntegrity
	}
	return p, nil
}

func snapshotFile(s *planSource) (os.FileInfo, error) {
	r := s.root
	for _, suffix := range []string{"-wal", "-shm", "-journal"} {
		if _, e := r.Lstat(BackupFilename + suffix); !errors.Is(e, os.ErrNotExist) {
			return nil, ErrSnapshotRequired
		}
	}
	info, e := r.Lstat(BackupFilename)
	if e != nil || !info.Mode().IsRegular() || info.Size() < 100 || info.Size() > maxCohortBytes {
		return nil, ErrSnapshotRequired
	}
	f, e := openRegular(r, BackupFilename)
	if e != nil {
		return nil, ErrSnapshotRequired
	}
	defer f.Close()
	actual, e := f.Stat()
	if e != nil || !unchanged(info, actual) {
		return nil, ErrSourceChanged
	}
	if !s.privateFile(f, actual) {
		return nil, ErrSnapshotRequired
	}
	var header [100]byte
	if _, e = io.ReadFull(f, header[:]); e != nil || string(header[:16]) != "SQLite format 3\x00" {
		return nil, ErrIntegrity
	}
	if header[18] != 1 || header[19] != 1 {
		return nil, ErrSnapshotRequired
	}
	return info, nil
}
