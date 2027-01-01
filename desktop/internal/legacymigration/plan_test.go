package legacymigration

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

const privateSentinel = "SYNTHETIC_ONLY_NEVER_IN_PLAN"

func fixtureObject(t *testing.T, id, name, group, family, version string, trashed bool) string {
	t.Helper()
	// These fake values ensure the SQL allowlist never returns unrelated
	// source payload fields. No real user data participates in any tests.
	v := map[string]any{"id": id, "name": name, "groupId": group, "engine": family, "engineVersion": version, "trashed": trashed,
		"platform": map[string]string{"password": privateSentinel, "username": privateSentinel},
		"cookies":  privateSentinel, "proxy": privateSentinel, "privacy": map[string]string{"custom": privateSentinel}}
	b, e := json.Marshal(v)
	if e != nil {
		t.Fatal(e)
	}
	return string(b)
}
func insertPlanProfile(t *testing.T, db *sql.DB, id, name, group string, trashed int, payload any) {
	t.Helper()
	execSQL(t, db, "INSERT INTO profiles(id,number,name,group_id,trashed,data) VALUES(?,7,?,?,?,?)", id, name, group, trashed, payload)
}
func fixtureSnapshot(t *testing.T, populate func(*sql.DB)) string {
	t.Helper()
	source := privateDir(t)
	db := fixtureDB(t, filepath.Join(source, LegacyDatabase))
	populate(db)
	db.Close()
	dest := privateDir(t)
	if _, e := BackupOfflineCopy(context.Background(), source, dest, true); !backupVisible(e) {
		t.Fatal(e)
	}
	return dest
}
func hasIssue(issues []IssueCode, code IssueCode) bool {
	for _, got := range issues {
		if got == code {
			return true
		}
	}
	return false
}

func TestReadOnlyMigrationPlanRelationshipsAndPrivacy(t *testing.T) {
	dest := fixtureSnapshot(t, func(db *sql.DB) {
		for _, g := range []struct{ id, name, payload string }{
			{"group-1", "项目一", `{"id":"group-1","name":"项目一","note":"SYNTHETIC_ONLY_NEVER_IN_PLAN"}`},
			{"CaseGroup", "upper", `{"id":"CaseGroup","name":"upper"}`},
			{"casegroup", "lower", `{"id":"casegroup","name":"lower"}`},
			{"broken-group", "broken", `{"id":"different-group"}`},
		} {
			execSQL(t, db, "INSERT INTO groups(id,name,data) VALUES(?,?,?)", g.id, g.name, g.payload)
		}
		for _, row := range []struct {
			id, name, group, family, version string
			trash                            int
		}{
			{"chrome", "Chrome 测试", "group-1", "chromium", "158.0.1.2", 0},
			{"fox", "Firefox 测试", "", "firefox", "latest", 0},
			{"untagged", "Untyped version", "", "chromium", "", 0},
			{"recycled", "Recycled", "", "firefox", "128.9.0esr", 1},
			{"unknownfamily", "Unknown", "", "webkit", "18.0", 0},
			{"dangling", "Dangling", "absent-group", "chromium", "150.0", 0},
			{"case-bound", "Case group", "CaseGroup", "chromium", "150.0", 0},
			{"quarantine", "Quarantine", "", "chromium", "150.0", 0},
			{"AProfile", "Case1", "", "chromium", "150.0", 0},
			{"aprofile", "Case2", "", "firefox", "150.0", 0},
			{"weird-version", "Version", "", "chromium", "../" + privateSentinel, 0},
		} {
			insertPlanProfile(t, db, row.id, row.name, row.group, row.trash, fixtureObject(t, row.id, row.name, row.group, row.family, row.version, row.trash == 1))
		}
		insertPlanProfile(t, db, "opaque-aes", "Encrypted AES", "group-1", 0, []byte("OBE1"+privateSentinel))
		insertPlanProfile(t, db, "opaque-system", "Encrypted safeStorage", "", 0, []byte("OBS1"+privateSentinel))
		insertPlanProfile(t, db, "bad-json", "Malformed", "", 0, privateSentinel)
		insertPlanProfile(t, db, "duplicate-json", "Duplicate", "", 0, `{"id":"duplicate-json","name":"Duplicate","groupId":"","trashed":false,"engine":"chromium","engine":"firefox","engineVersion":"150.0","cookies":"SYNTHETIC_ONLY_NEVER_IN_PLAN"}`)
		insertPlanProfile(t, db, "identity-mismatch", "Mismatch", "", 0, fixtureObject(t, "other-id", "Mismatch", "", "chromium", "155.0", false))
		insertPlanProfile(t, db, "group-mismatch", "Group mismatch", "group-1", 0, fixtureObject(t, "group-mismatch", "Group mismatch", "", "chromium", "150.0", false))
		insertPlanProfile(t, db, "name-mismatch", "Column name", "", 0, fixtureObject(t, "name-mismatch", "Other name", "", "chromium", "150.0", false))
		insertPlanProfile(t, db, "../"+privateSentinel, privateSentinel+"\n", "", 0, "{}")
		execSQL(t, db, "INSERT INTO profile_decode_failures(id,raw_data,error) VALUES(?,?,?)", "quarantine", []byte(privateSentinel), privateSentinel)
		execSQL(t, db, "INSERT INTO extensions(id,name,path,data) VALUES(?,?,?,?)", "extension-1", "fixture", privateSentinel, `{"id":"extension-1","path":"SYNTHETIC_ONLY_NEVER_IN_PLAN"}`)
		execSQL(t, db, "INSERT INTO extension_assignments(profile_id,extension_id) VALUES('chrome','extension-1'),('nonexistent','extension-1'),('fox','missing-extension')")
		execSQL(t, db, "INSERT INTO meta(key,value) VALUES('fixture',?)", privateSentinel)
	})
	path := filepath.Join(dest, BackupFilename)
	before := read(t, path)
	ctx := context.Background()
	plan, e := PlanFromSnapshot(ctx, dest, true)
	if e != nil {
		t.Fatal(e)
	}
	if !plan.VerifyDigest() || plan.ApplyAllowed || !plan.RequiresUserApproval || !plan.RequiresExplicitKernelMappings {
		t.Fatal("plan authorization boundary")
	}
	sum := sha256.Sum256(before)
	if plan.SourceSHA256 != hex.EncodeToString(sum[:]) || plan.SourceBytes != int64(len(before)) {
		t.Fatal("wrong source identity")
	}
	if plan.Report.Profiles != int64(len(plan.Profiles)) || plan.Report.Groups != 4 || len(plan.Groups) != 4 || len(plan.Extensions) != 1 || len(plan.Assignments) != 3 {
		t.Fatalf("count mismatch: %+v", plan.Report)
	}
	if plan.Summary.ProfileCandidates != 3 || plan.Summary.ProfileArchived != 1 || plan.Summary.ProfileBlocked != int64(len(plan.Profiles))-4 ||
		plan.Summary.GroupCandidates != 1 || plan.Summary.GroupBlocked != 3 || plan.Summary.OpaqueProfiles != 2 ||
		plan.Summary.DanglingGroupLinks != 1 || plan.Summary.DanglingAssignments != 2 || plan.Summary.ArchivedExtensions != 1 || plan.Summary.ArchivedAssignments != 3 {
		t.Fatalf("summary mismatch: %+v", plan.Summary)
	}
	byID := map[string]ProfilePlan{}
	for _, v := range plan.Profiles {
		byID[v.LegacyID] = v
	}
	if v := byID["chrome"]; v.Disposition != MetadataCandidate || v.FamilyHint != "chromium" || v.VersionHint != "158.0.1.2" || v.VersionRequest != "unverified_label" || v.GroupLink != "linked" || v.LegacyGroupID != "group-1" || v.LegacyNumber == nil || *v.LegacyNumber != 7 {
		t.Fatal(v)
	}
	if v := byID["fox"]; v.Disposition != MetadataCandidate || v.FamilyHint != "firefox" || v.VersionHint != "" || v.VersionRequest != "latest_unpinned" || !hasIssue(v.Issues, VersionLatest) {
		t.Fatal(v)
	}
	if v := byID["untagged"]; v.Disposition != MetadataCandidate || v.VersionRequest != "unspecified" {
		t.Fatal(v)
	}
	if v := byID["recycled"]; v.Disposition != ArchiveOnly || v.Status != "recycled" || !hasIssue(v.Issues, RecycledArchived) {
		t.Fatal(v)
	}
	for id, want := range map[string]IssueCode{
		"opaque-aes": OpaqueRecord, "opaque-system": OpaqueRecord, "unknownfamily": FamilyUnsupported, "dangling": DanglingGroup,
		"case-bound": BlockedGroup, "quarantine": Quarantined, "AProfile": CaseCollision, "aprofile": CaseCollision,
		"weird-version": VersionUnsupported, "bad-json": UnusablePayload, "duplicate-json": DuplicateJSONKeys,
		"identity-mismatch": IdentityMismatch, "group-mismatch": GroupMismatch, "name-mismatch": NameMismatch, "": InvalidID,
	} {
		v := byID[id]
		if v.Disposition != Blocked || !hasIssue(v.Issues, want) {
			t.Fatalf("wrong disposition for %q: %+v", id, v)
		}
	}
	for _, id := range []string{"opaque-aes", "opaque-system", "duplicate-json", "identity-mismatch"} {
		v := byID[id]
		if v.FamilyHint != "" || v.VersionHint != "" {
			t.Fatal("emitted unsupported family or tag hint", id)
		}
	}
	body, e := json.Marshal(plan)
	if e != nil {
		t.Fatal(e)
	}
	if bytes.Contains(body, []byte(privateSentinel)) || bytes.Contains(body, []byte("kernelDigest")) || bytes.Contains(body, []byte("targetId")) {
		t.Fatal("plan exposed non-allowlisted fields or fabricated pin")
	}
	p2, e := PlanFromSnapshot(ctx, dest, true)
	if e != nil || p2.PlanSHA256 != plan.PlanSHA256 {
		t.Fatal("nondeterministic plan", e)
	}
	p2.Profiles[0].Name = "changed"
	if p2.VerifyDigest() {
		t.Fatal("mutated plan checksum accepted")
	}
	if !bytes.Equal(before, read(t, path)) {
		t.Fatal("planner modified snapshot")
	}
	if entries, e := os.ReadDir(dest); e != nil || len(entries) != 1 || entries[0].Name() != BackupFilename {
		t.Fatal("planner wrote sidecars", entries, e)
	}
}

func TestPlannerRejectsUnconfirmedSidecarAndMalformedSource(t *testing.T) {
	ctx := context.Background()
	dest := fixtureSnapshot(t, func(*sql.DB) {})
	path := filepath.Join(dest, BackupFilename)
	before := read(t, path)
	if _, e := PlanFromSnapshot(ctx, dest, false); !errors.Is(e, ErrSnapshotRequired) {
		t.Fatal(e)
	}
	for _, suffix := range []string{"-wal", "-shm", "-journal"} {
		p := path + suffix
		if e := os.WriteFile(p, []byte("private fixture"), 0600); e != nil {
			t.Fatal(e)
		}
		if _, e := PlanFromSnapshot(ctx, dest, true); !errors.Is(e, ErrSnapshotRequired) {
			t.Fatal(suffix, e)
		}
		if e := os.Remove(p); e != nil {
			t.Fatal(e)
		}
	}
	if !bytes.Equal(before, read(t, path)) {
		t.Fatal("sidecar refusal changed snapshot")
	}
	bad := append([]byte(nil), before...)
	bad[18] = 2
	bad[19] = 2
	if e := os.WriteFile(path, bad, 0600); e != nil {
		t.Fatal(e)
	}
	if _, e := PlanFromSnapshot(ctx, dest, true); !errors.Is(e, ErrSnapshotRequired) {
		t.Fatal("WAL mode accepted", e)
	}
	if e := os.WriteFile(path, []byte(strings.Repeat("bad", 100)), 0600); e != nil {
		t.Fatal(e)
	}
	if _, e := PlanFromSnapshot(ctx, dest, true); !errors.Is(e, ErrIntegrity) {
		t.Fatal(e)
	}
	if runtime.GOOS != "windows" {
		if e := os.WriteFile(path, before, 0644); e != nil {
			t.Fatal(e)
		}
		if e := os.Chmod(path, 0644); e != nil {
			t.Fatal(e)
		}
		if _, e := PlanFromSnapshot(ctx, dest, true); !errors.Is(e, ErrSnapshotRequired) {
			t.Fatal("nonprivate source file accepted", e)
		}
	}
}
func TestPlannerRejectsSchemaLookalikesAndDuplicatePrimaryIDs(t *testing.T) {
	ctx := context.Background()
	dest := fixtureSnapshot(t, func(db *sql.DB) {
		// Backup archives this structurally readable lookalike, but it
		// lacks the legacy primary key and contains duplicate source IDs.
		execSQL(t, db, "DROP TABLE groups")
		execSQL(t, db, "CREATE TABLE groups(id TEXT,name TEXT,color TEXT,note TEXT,sort INTEGER, created_at TEXT,data TEXT)")
		execSQL(t, db, "INSERT INTO groups(id,name,data) VALUES('dup','one','{}'),('dup','two','{}')")
	})
	before := read(t, filepath.Join(dest, BackupFilename))
	if _, e := PlanFromSnapshot(ctx, dest, true); !errors.Is(e, ErrSchema) {
		t.Fatal("duplicate schema accepted", e)
	}
	if !bytes.Equal(before, read(t, filepath.Join(dest, BackupFilename))) {
		t.Fatal("duplicate schema overwritten")
	}
	// Schema missing required tables is invalid irrespective of file name.
	missing := privateDir(t)
	db := fixtureDB(t, filepath.Join(missing, BackupFilename))
	execSQL(t, db, "DROP TABLE profiles")
	db.Close()
	if _, e := PlanFromSnapshot(ctx, missing, true); !errors.Is(e, ErrSchema) {
		t.Fatal(e)
	}
}
func TestPlannerArchivesUnknownExtraDataAndOpaqueOversize(t *testing.T) {
	dest := fixtureSnapshot(t, func(db *sql.DB) {
		execSQL(t, db, "ALTER TABLE profiles ADD COLUMN future_setting TEXT")
		execSQL(t, db, "CREATE TABLE future_records(id TEXT PRIMARY KEY, data TEXT)")
		execSQL(t, db, "CREATE VIEW future_view AS SELECT data FROM future_records")
		execSQL(t, db, "INSERT INTO future_records(id,data) VALUES('one',?)", privateSentinel)
		insertPlanProfile(t, db, "large", "Large", "", 0, strings.Repeat("a", maxPlanPayloadBytes+1))
		execSQL(t, db, "UPDATE profiles SET future_setting=?", privateSentinel)
	})
	p, e := PlanFromSnapshot(context.Background(), dest, true)
	if e != nil || p.Report.ExtraTables != 1 || p.Summary.AdditionalColumns != 1 || p.Summary.AdditionalSchemaObjects != 1 || !hasIssue(p.GlobalIssues, OtherSchemaArchived) ||
		len(p.Profiles) != 1 || p.Profiles[0].Payload != OversizedPayload || p.Profiles[0].Disposition != Blocked {
		t.Fatal(p.Report, p.Summary, e)
	}
	b, _ := json.Marshal(p)
	if bytes.Contains(b, []byte(privateSentinel)) || len(b) > 10000 {
		t.Fatal("unknown source fields exposed")
	}
}
func TestPlannerBoundedAndCancelled(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	dest := fixtureSnapshot(t, func(db *sql.DB) {
		execSQL(t, db, `WITH RECURSIVE i(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM i WHERE n<10001)
			INSERT INTO groups(id,name,data) SELECT 'g'||n,'fixture','{}' FROM i`)
	})
	if _, e := PlanFromSnapshot(ctx, dest, true); !errors.Is(e, context.Canceled) {
		t.Fatal(e)
	}
	if _, e := PlanFromSnapshot(context.Background(), dest, true); !errors.Is(e, ErrPlanCapacity) {
		t.Fatal("oversized plan accepted", e)
	}
}

func TestLegacyNumericGroupAndMissingFamilyRemainExplicit(t *testing.T) {
	dest := fixtureSnapshot(t, func(db *sql.DB) {
		execSQL(t, db, `INSERT INTO groups(id,name,data) VALUES('42','Old numeric group','{"id":42}')`)
		insertPlanProfile(t, db, "numeric", "Numeric association", "42", 0, `{"id":"numeric","name":"Numeric association","groupId":42,"engine":"firefox","engineVersion":"128.9.0esr"}`)
		insertPlanProfile(t, db, "missing-family", "Missing family", "", 0, `{"id":"missing-family","name":"Missing family","engineVersion":"150.0"}`)
		insertPlanProfile(t, db, "trash-mismatch", "Trash mismatch", "", 0, `{"id":"trash-mismatch","name":"Trash mismatch","trashed":true,"engine":"chromium"}`)
		insertPlanProfile(t, db, "invalid-trash", "Invalid trash", "", 7, `{"id":"invalid-trash","name":"Invalid trash","trashed":false,"engine":"chromium"}`)
	})
	p, e := PlanFromSnapshot(context.Background(), dest, true)
	if e != nil {
		t.Fatal(e)
	}
	if len(p.Groups) != 1 || p.Groups[0].Disposition != MetadataCandidate || p.Groups[0].LegacyID != "42" {
		t.Fatal(p.Groups)
	}
	v := p.Profiles[0]
	if v.Disposition != MetadataCandidate || v.LegacyGroupID != "42" || v.GroupLink != "linked" || v.FamilyHint != "firefox" || v.VersionHint != "128.9.0esr" {
		t.Fatal(v)
	}
	if v = p.Profiles[1]; v.Disposition != Blocked || v.FamilyHint != "" || !hasIssue(v.Issues, FamilyUnspecified) {
		t.Fatal(v)
	}
	if v = p.Profiles[2]; v.Disposition != Blocked || !hasIssue(v.Issues, TrashMismatch) {
		t.Fatal(v)
	}
	if v = p.Profiles[3]; v.Disposition != Blocked || v.Status != "unknown" || !hasIssue(v.Issues, UnknownTrash) {
		t.Fatal(v)
	}
	if p.Summary.ActiveRows != 3 || p.Summary.UnknownStatusRows != 1 || p.Summary.RecycledRows != 0 {
		t.Fatal(p.Summary)
	}
}
