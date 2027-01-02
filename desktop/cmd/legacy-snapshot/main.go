// Command legacy-snapshot prepares or rechecks the private, offline SQLite
// recovery point consumed by OpenBrowser's read-only migration chooser. It
// also prepares an inert, explicitly selected group-only staging manifest.
// It never discovers live data, copies profile files, unlocks records, or
// changes the preview profile store. It is a separate operator process, not
// a renderer-invokable command or a migration/cutover tool.
package main

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/legacymigration"
)

const (
	exitOK                 = 0
	exitUsage              = 2
	exitRefused            = 3
	exitDurabilityWarning  = 4
	exitPublicationUnknown = 5
	exitReviewBlocked      = 6
	exitOutputFailure      = 7
	maxOperation           = 10 * time.Minute
)

const help = `OpenBrowser legacy-snapshot (offline SQLite only)
  prepare --source ABSOLUTE_FROZEN_DB_ONLY_DIR --destination ABSOLUTE_PRIVATE_DESTINATION_DIR --confirm-offline-copy
  verify --snapshot ABSOLUTE_PRIVATE_SNAPSHOT_DIR --expect-sha256 LOWERCASE_DIGEST --confirm-private-snapshot
  stage-groups --snapshot ABSOLUTE_PRIVATE_SNAPSHOT_DIR --destination ABSOLUTE_PRIVATE_EMPTY_STAGE_DIR --expect-sha256 LOWERCASE_DIGEST --approved-plan-sha256 LOWERCASE_DIGEST --group-id EXACT_LEGACY_ID [--group-id EXACT_LEGACY_ID ...] --confirm-group-metadata-only
  inspect-obe1 --snapshot ABSOLUTE_PRIVATE_SNAPSHOT_DIR --expect-sha256 LOWERCASE_DIGEST --master-key-file ABSOLUTE_KEY_FILE --confirm-private-snapshot
  stage-data-dir --source ABSOLUTE_STOPPED_PROFILE_DIR --destination ABSOLUTE_NEW_PRIVATE_DIR --family chromium|firefox --confirm-offline-copy

Before prepare: close the old application, browsers and services. Select a
separate offline copy containing only openbrowser-data.db and its optional
-wal/-shm files. Never point this command at the live application data root.
The destination must already exist privately and be separate from the source,
with no previous snapshot or SQLite sidecars.

The database may contain sensitive data; its contents are not encrypted by this
command. Keep the snapshot local/private. JSON stdout contains counts and
hashes only. A verified result permits private read-only review, not migration
or use of credentials, browser data, other stores, or browser settings.
stage-groups only converts explicitly selected reviewed candidate group names
and IDs to a local private inert manifest, never the active preview store.
inspect-obe1 counts OBE1 envelopes decryptable with an existing local master
key without printing any decrypted records. stage-data-dir copies one stopped
family-isolated profile directory verbatim with a SHA-256 manifest.
A warning/nonzero exit after publication means inspect and verify the existing
snapshot; never replace or retry over that destination automatically.
`

type output struct {
	Schema              int                                  `json:"schema"`
	Status              string                               `json:"status"`
	Issue               string                               `json:"issue,omitempty"`
	Receipt             *legacymigration.SnapshotReceipt     `json:"receipt,omitempty"`
	GroupStage          *legacymigration.GroupStageReceipt   `json:"groupStage,omitempty"`
	OBE1Summary         *legacymigration.OBE1SnapshotSummary `json:"obe1Summary,omitempty"`
	DataCopy            *legacymigration.DataCopyManifest    `json:"dataCopy,omitempty"`
	SnapshotSHA256      string                               `json:"snapshotSha256,omitempty"`
	SnapshotBytes       int64                                `json:"snapshotBytes,omitempty"`
	PlanSHA256          string                               `json:"planSha256,omitempty"`
	Summary             *legacymigration.PlanSummary         `json:"summary,omitempty"`
	ReadOnlyReviewReady bool                                 `json:"readOnlyReviewReady"`
	DurabilityConfirmed bool                                 `json:"durabilityConfirmed"`
	ApplyAllowed        bool                                 `json:"applyAllowed"`
}

func result(status, issue string) output {
	return output{Schema: 1, Status: status, Issue: issue}
}

// No raw errors, paths, names, IDs, or SQL content are ever emitted. Even
// unknown errors are reduced to a stable generic category.
func errorCode(err error) string {
	for _, item := range []struct {
		err  error
		code string
	}{
		{context.Canceled, "canceled"}, {context.DeadlineExceeded, "deadline_exceeded"},
		{legacymigration.ErrOfflineRequired, "offline_copy_required"},
		{legacymigration.ErrSourceLayout, "unsupported_source_layout"},
		{legacymigration.ErrSourceChanged, "source_changed"},
		{legacymigration.ErrDestination, "private_separate_destination_required"},
		{legacymigration.ErrDestinationExists, "destination_exists"},
		{legacymigration.ErrBackupCapacity, "backup_capacity"},
		{legacymigration.ErrPlanCapacity, "plan_capacity"},
		{legacymigration.ErrBackup, "backup_failed"},
		{legacymigration.ErrIntegrity, "integrity_failed"},
		{legacymigration.ErrSchema, "unsupported_schema"},
		{legacymigration.ErrDurability, "disk_durability_unconfirmed"},
		{legacymigration.ErrPublicationUnconfirmed, "publication_unconfirmed"},
		{legacymigration.ErrSnapshotRequired, "verified_snapshot_required"},
		{legacymigration.ErrSnapshotDigestMismatch, "snapshot_digest_mismatch"},
		{legacymigration.ErrGroupStageApproval, "group_stage_approval_required"},
		{legacymigration.ErrGroupStageSelection, "group_stage_selection_invalid"},
		{legacymigration.ErrGroupStageConflict, "group_stage_conflict"},
		{legacymigration.ErrSafeStorageRequired, "obs1_safestorage_required"},
		{legacymigration.ErrOBE1Format, "obe1_format_invalid"},
		{legacymigration.ErrOBE1Decrypt, "obe1_decrypt_failed"},
		{legacymigration.ErrFamilyMismatch, "browser_family_mismatch"},
		{legacymigration.ErrUnsafeDataEntry, "unsafe_browser_data_entry"},
		{legacymigration.ErrDataCopyLimit, "browser_data_copy_limit"},
	} {
		if errors.Is(err, item.err) {
			return item.code
		}
	}
	return "operation_failed"
}

func digest(s string) bool {
	decoded, err := hex.DecodeString(s)
	return err == nil && len(decoded) == 32 && s == strings.ToLower(s)
}

func absolute(s string) bool {
	return filepath.IsAbs(s) && filepath.Clean(s) == s && filepath.Dir(s) != s
}

func recheck(ctx context.Context, dir, expected string) (legacymigration.MigrationPlan, string) {
	plan, err := legacymigration.PlanFromSnapshotMatchingDigest(ctx, dir, true, expected)
	if err != nil {
		return legacymigration.MigrationPlan{}, errorCode(err)
	}
	if !plan.VerifyDigest() || plan.ApplyAllowed || !plan.RequiresUserApproval || !plan.RequiresExplicitKernelMappings {
		return legacymigration.MigrationPlan{}, "invalid_read_only_plan"
	}
	if plan.SourceSHA256 != expected {
		return legacymigration.MigrationPlan{}, "snapshot_digest_mismatch"
	}
	return plan, ""
}

func attachPlan(r *output, plan legacymigration.MigrationPlan) {
	r.SnapshotSHA256, r.SnapshotBytes = plan.SourceSHA256, plan.SourceBytes
	r.PlanSHA256, r.Summary = plan.PlanSHA256, &plan.Summary
	r.ReadOnlyReviewReady = true
}

// emit is called only after the backend has returned. A broken stdout cannot
// turn a published snapshot into a safe retry: the caller inspects the target
// rather than automatically attempting another backup.
func emit(out, stderr io.Writer, r output, code int) int {
	if err := json.NewEncoder(out).Encode(r); err != nil {
		_, _ = io.WriteString(stderr, "legacy-snapshot: receipt output failed; inspect the private destination before any retry\n")
		return exitOutputFailure
	}
	return code
}

// FlagSet normally lets a repeated singleton silently replace the earlier
// value. Preserve the standard parser (including bool, =, and one/two-dash
// forms), but count actual Set calls so only --group-id can be repeated.
type singletonFlag struct {
	value flag.Value
	seen  bool
}

func (v *singletonFlag) String() string { return v.value.String() }
func (v *singletonFlag) IsBoolFlag() bool {
	b, ok := v.value.(interface{ IsBoolFlag() bool })
	return ok && b.IsBoolFlag()
}
func (v *singletonFlag) Set(s string) error {
	if v.seen {
		return errors.New("duplicate singleton option")
	}
	v.seen = true
	return v.value.Set(s)
}

func parseFlags(f *flag.FlagSet, args []string) error {
	f.VisitAll(func(option *flag.Flag) {
		if option.Name != "group-id" {
			option.Value = &singletonFlag{value: option.Value}
		}
	})
	return f.Parse(args)
}

func run(ctx context.Context, args []string, out, stderr io.Writer) int {
	if len(args) == 1 && (args[0] == "--help" || args[0] == "-h" || args[0] == "help") {
		_, _ = io.WriteString(out, help)
		return exitOK
	}
	usage := func() int {
		_, _ = io.WriteString(stderr, help)
		return exitUsage
	}
	if len(args) == 0 {
		return usage()
	}
	// The standard flag parser can quote input in errors. Discard its errors
	// and provide fixed usage text instead, with no echoed paths/arguments.
	f := flag.NewFlagSet(args[0], flag.ContinueOnError)
	f.SetOutput(io.Discard)
	switch args[0] {
	case "prepare":
		src := f.String("source", "", "")
		dst := f.String("destination", "", "")
		confirmed := f.Bool("confirm-offline-copy", false, "")
		if err := parseFlags(f, args[1:]); err != nil || f.NArg() != 0 || !*confirmed || !absolute(*src) || !absolute(*dst) {
			return usage()
		}
		receipt, err := legacymigration.BackupOfflineCopyVerified(ctx, *src, *dst, true)
		if err != nil && !errors.Is(err, legacymigration.ErrDurability) {
			if errors.Is(err, legacymigration.ErrPublicationUnconfirmed) {
				return emit(out, stderr, result("publication_unconfirmed", errorCode(err)), exitPublicationUnknown)
			}
			return emit(out, stderr, result("refused", errorCode(err)), exitRefused)
		}
		// Publish already occurred. Independent re-reading must match the
		// immutable receipt exactly. A recheck failure is intentionally not
		// reported as merely "refused", nor is the snapshot deleted.
		r := result("snapshot_verified_for_read_only_review", "")
		r.Receipt = &receipt
		r.DurabilityConfirmed = err == nil
		plan, issue := recheck(ctx, *dst, receipt.SnapshotSHA256)
		if issue == "" && (plan.SourceBytes != receipt.SnapshotBytes || plan.Report != receipt.Report) {
			issue = "snapshot_receipt_mismatch"
		}
		if issue != "" {
			r.Status, r.Issue = "published_snapshot_review_blocked", issue
			return emit(out, stderr, r, exitReviewBlocked)
		}
		attachPlan(&r, plan)
		if err != nil {
			r.Status, r.Issue = "snapshot_verified_durability_unconfirmed", errorCode(err)
			return emit(out, stderr, r, exitDurabilityWarning)
		}
		return emit(out, stderr, r, exitOK)
	case "verify":
		dir := f.String("snapshot", "", "")
		expected := f.String("expect-sha256", "", "")
		confirmed := f.Bool("confirm-private-snapshot", false, "")
		if err := parseFlags(f, args[1:]); err != nil || f.NArg() != 0 || !*confirmed || !absolute(*dir) || !digest(*expected) {
			return usage()
		}
		plan, issue := recheck(ctx, *dir, *expected)
		if issue != "" {
			return emit(out, stderr, result("snapshot_review_blocked", issue), exitReviewBlocked)
		}
		r := result("snapshot_rechecked_for_read_only_review", "")
		// A new read verifies bytes, not earlier directory flush durability
		// or where the original database came from.
		attachPlan(&r, plan)
		return emit(out, stderr, r, exitOK)
	case "stage-groups":
		dir := f.String("snapshot", "", "")
		dst := f.String("destination", "", "")
		expected := f.String("expect-sha256", "", "")
		approved := f.String("approved-plan-sha256", "", "")
		confirmed := f.Bool("confirm-group-metadata-only", false, "")
		var ids []string
		f.Func("group-id", "", func(id string) error {
			if len(ids) >= 10000 || len(id) == 0 || len(id) > 64 {
				return legacymigration.ErrGroupStageSelection
			}
			ids = append(ids, id)
			return nil
		})
		if err := parseFlags(f, args[1:]); err != nil || f.NArg() != 0 || !*confirmed || !absolute(*dir) || !absolute(*dst) ||
			!digest(*expected) || !digest(*approved) || len(ids) == 0 {
			return usage()
		}
		receipt, err := legacymigration.StageGroupMetadata(ctx, *dir, *dst, *expected, *approved, ids, true)
		if err != nil && !errors.Is(err, legacymigration.ErrDurability) {
			if errors.Is(err, legacymigration.ErrPublicationUnconfirmed) {
				return emit(out, stderr, result("publication_unconfirmed", errorCode(err)), exitPublicationUnknown)
			}
			return emit(out, stderr, result("group_stage_refused", errorCode(err)), exitRefused)
		}
		r := result("group_metadata_staged_not_applied", "")
		r.GroupStage = &receipt
		r.DurabilityConfirmed = err == nil
		if err != nil {
			r.Status, r.Issue = "group_metadata_stage_durability_unconfirmed", errorCode(err)
			return emit(out, stderr, r, exitDurabilityWarning)
		}
		return emit(out, stderr, r, exitOK)
	case "inspect-obe1":
		dir := f.String("snapshot", "", "")
		expected := f.String("expect-sha256", "", "")
		keyFile := f.String("master-key-file", "", "")
		confirmed := f.Bool("confirm-private-snapshot", false, "")
		if err := parseFlags(f, args[1:]); err != nil || f.NArg() != 0 || !*confirmed || !absolute(*dir) || !digest(*expected) || !absolute(*keyFile) {
			return usage()
		}
		key, err := legacymigration.ReadMasterKeyFile(*keyFile)
		if err != nil {
			return emit(out, stderr, result("refused", errorCode(err)), exitRefused)
		}
		summary, err := legacymigration.InspectSnapshotOBE1(ctx, *dir, *expected, key)
		if err != nil {
			return emit(out, stderr, result("refused", errorCode(err)), exitRefused)
		}
		r := result("obe1_readiness_inspected", "")
		r.OBE1Summary = &summary
		r.SnapshotSHA256 = summary.SnapshotSHA256
		return emit(out, stderr, r, exitOK)
	case "stage-data-dir":
		src := f.String("source", "", "")
		dst := f.String("destination", "", "")
		family := f.String("family", "", "")
		confirmed := f.Bool("confirm-offline-copy", false, "")
		if err := parseFlags(f, args[1:]); err != nil || f.NArg() != 0 || !*confirmed || !absolute(*src) || !absolute(*dst) || (*family != "chromium" && *family != "firefox") {
			return usage()
		}
		manifest, err := legacymigration.StageBrowserDataDir(ctx, *src, *dst, *family, true)
		if err != nil {
			return emit(out, stderr, result("refused", errorCode(err)), exitRefused)
		}
		r := result("browser_data_staged", "")
		r.DataCopy = &manifest
		return emit(out, stderr, r, exitOK)
	default:
		return usage()
	}
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	ctx, cancel := context.WithTimeout(ctx, maxOperation)
	defer cancel()
	os.Exit(run(ctx, os.Args[1:], os.Stdout, os.Stderr))
}
