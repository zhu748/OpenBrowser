package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/legacymigration"
	_ "modernc.org/sqlite"
)

const secretFixture = "SYNTHETIC_HIDDEN_DATA_ONLY"

func TestCommandChild(t *testing.T) {
	if os.Getenv("OPENBROWSER_TEST_SNAPSHOT_CHILD") != "1" {
		return
	}
	for i, arg := range os.Args {
		if arg == "--" {
			os.Exit(run(context.Background(), os.Args[i+1:], os.Stdout, os.Stderr))
		}
	}
	os.Exit(91)
}

// Exercise actual CLI argument parsing and result transport in a separate
// process so no SQLite handle, migration state, environment or context is
// shared with the fixture writer. The entry's run function is the same one
// invoked by main.
func invoke(t *testing.T, args ...string) (int, []byte, []byte) {
	t.Helper()
	executable, e := os.Executable()
	if e != nil {
		t.Fatal(e)
	}
	c := exec.Command(executable, append([]string{"-test.run=^TestCommandChild$", "--"}, args...)...)
	c.Env = append(os.Environ(), "OPENBROWSER_TEST_SNAPSHOT_CHILD=1")
	var stderr bytes.Buffer
	c.Stderr = &stderr
	out, e := c.Output()
	code := 0
	if e != nil {
		var exit *exec.ExitError
		if !errors.As(e, &exit) {
			t.Fatal(e)
		}
		code = exit.ExitCode()
	}
	for _, s := range [][]byte{out, stderr.Bytes()} {
		if bytes.Contains(s, []byte(secretFixture)) {
			t.Fatal("fixture data or path echoed in command response")
		}
	}
	return code, out, stderr.Bytes()
}

func read(t *testing.T, path string) []byte {
	t.Helper()
	b, e := os.ReadFile(path)
	if e != nil {
		t.Fatal(e)
	}
	return b
}

func writeDBFixture(t *testing.T, schema string, wal bool) (string, map[string][]byte) {
	t.Helper()
	src := privateDirectory(t)
	working := privateDirectory(t)
	path := filepath.Join(working, legacymigration.LegacyDatabase)
	f, e := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if e != nil {
		t.Fatal(e)
	}
	f.Close()
	db, e := sql.Open("sqlite", path)
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { db.Close() })
	db.SetMaxOpenConns(1)
	execSQL := func(q string, a ...any) {
		t.Helper()
		if _, err := db.Exec(q, a...); err != nil {
			t.Fatal(err)
		}
	}
	execSQL(schema)
	if wal {
		var mode string
		if e := db.QueryRow("PRAGMA journal_mode=WAL").Scan(&mode); e != nil || mode != "wal" {
			t.Fatal(mode, e)
		}
		execSQL("PRAGMA wal_autocheckpoint=0")
		execSQL("PRAGMA wal_checkpoint(TRUNCATE)")
	}
	execSQL("INSERT INTO groups(id,name,data) VALUES(?,?,?)", "group", "Named group", `{"id":"group","name":"Named group"}`)
	execSQL("INSERT INTO profiles(id,name,group_id,trashed,data) VALUES(?,?,?,?,?)", "profile", "Visible name", "group", 0,
		`{"id":"profile","name":"Visible name","groupId":"group","trashed":false,"engine":"chromium","engineVersion":"158.0.1.2","cookies":"`+secretFixture+`"}`)
	execSQL("INSERT INTO profiles(id,name,trashed,data) VALUES(?,?,1,?)", "opaque", "Archive name", []byte("OBS1"+secretFixture))
	// Freeze a separate fixture while the synthetic writer is idle. No
	// process ever opens SQLite directly against the frozen copy.
	files := map[string][]byte{}
	for _, suffix := range []string{"", "-wal", "-shm"} {
		input := path + suffix
		if suffix != "" && !wal {
			continue
		}
		b := read(t, input)
		name := filepath.Base(input)
		if suffix == "-wal" && len(b) <= 32 {
			t.Fatal("fixture failed to preserve committed WAL")
		}
		files[name] = b
		if e := os.WriteFile(filepath.Join(src, name), b, 0600); e != nil {
			t.Fatal(e)
		}
	}
	if e := db.Close(); e != nil {
		t.Fatal(e)
	}
	return src, files
}

func sourceUnchanged(t *testing.T, src string, files map[string][]byte) {
	t.Helper()
	entries, e := os.ReadDir(src)
	if e != nil || len(entries) != len(files) {
		t.Fatalf("frozen source layout changed: %v", e)
	}
	for name, before := range files {
		if !bytes.Equal(read(t, filepath.Join(src, name)), before) {
			t.Fatal("frozen source bytes changed")
		}
	}
}

func parse(t *testing.T, in []byte) output {
	t.Helper()
	var r output
	if e := json.Unmarshal(in, &r); e != nil {
		t.Fatal("invalid result", e, string(in))
	}
	if r.Schema != 1 || r.ApplyAllowed {
		t.Fatal("unexpected or executable receipt")
	}
	// May include aggregates only. No plan's metadata names/IDs should
	// survive this command's output boundary either.
	for _, val := range []string{`"groups": [`, `"legacyId"`, `"sourceRow"`, "Visible name", "Archive name", "Named group", `"targetId"`} {
		if bytes.Contains(in, []byte(val)) {
			t.Fatal("non-aggregate plan details escaped")
		}
	}
	return r
}

func TestRealCommandPreparesWALAndRechecksExactPrivateSnapshot(t *testing.T) {
	schema := string(read(t, "../../internal/legacymigration/testdata/current-schema.sql"))
	src, files := writeDBFixture(t, schema, true)
	dst := privateDirectory(t)
	args := []string{"prepare", "--source", src, "--destination", dst, "--confirm-offline-copy"}
	code, stdout, stderr := invoke(t, args...)
	wantCode := exitOK
	if runtime.GOOS == "windows" {
		wantCode = exitDurabilityWarning
	}
	if code != wantCode || len(stderr) != 0 {
		t.Fatalf("prepare exit %d, expected %d; output %s %s", code, wantCode, stdout, stderr)
	}
	r := parse(t, stdout)
	if !r.ReadOnlyReviewReady || r.DurabilityConfirmed != (runtime.GOOS != "windows") || r.Receipt == nil || r.Summary == nil || r.Receipt.Report.Profiles != 2 || r.Receipt.Report.TrashedProfiles != 1 ||
		r.Summary.ProfileCandidates != 1 || r.Summary.ProfileArchived != 1 || len(r.PlanSHA256) != 64 {
		t.Fatalf("wrong receipt: %+v", r)
	}
	path := filepath.Join(dst, legacymigration.BackupFilename)
	b := read(t, path)
	h := sha256.Sum256(b)
	if hex.EncodeToString(h[:]) != r.SnapshotSHA256 || r.SnapshotSHA256 != r.Receipt.SnapshotSHA256 ||
		r.SnapshotBytes != int64(len(b)) {
		t.Fatal("visible snapshot not bound to receipt")
	}
	entries, e := os.ReadDir(dst)
	if e != nil || len(entries) != 1 || entries[0].Name() != legacymigration.BackupFilename {
		t.Fatal("unexpected destination sidecar", e)
	}
	verify := []string{"verify", "--snapshot", dst, "--expect-sha256", r.SnapshotSHA256, "--confirm-private-snapshot"}
	code, stdout, _ = invoke(t, verify...)
	check := parse(t, stdout)
	if code != exitOK || !check.ReadOnlyReviewReady || check.DurabilityConfirmed || check.PlanSHA256 != r.PlanSHA256 ||
		check.Receipt != nil || check.SnapshotSHA256 != r.SnapshotSHA256 {
		t.Fatalf("independent recheck failed %d %+v", code, check)
	}
	// Non-replacing prepare and wrong expected digest fail closed and do
	// not overwrite the destination or issue a successful plan receipt.
	code, stdout, _ = invoke(t, args...)
	again := parse(t, stdout)
	if code != exitRefused || again.Issue != "destination_exists" || again.Receipt != nil || again.ReadOnlyReviewReady {
		t.Fatalf("did not refuse existing destination: %d %+v", code, again)
	}
	verify[4] = strings.Repeat("0", 64)
	code, stdout, _ = invoke(t, verify...)
	bad := parse(t, stdout)
	if code != exitReviewBlocked || bad.Issue != "snapshot_digest_mismatch" || bad.SnapshotSHA256 != "" || bad.PlanSHA256 != "" || bad.ReadOnlyReviewReady {
		t.Fatalf("accepted different identity %d %+v", code, bad)
	}
	sourceUnchanged(t, src, files)
	if !bytes.Equal(b, read(t, path)) {
		t.Fatal("recheck or retry changed snapshot")
	}
}

func TestPublishedSnapshotWithoutValidPlanIsRetained(t *testing.T) {
	// Backup checks required ordinary tables and columns. The stricter
	// metadata planner must reject a missing group primary key. A receipt
	// for the published recovery point is retained but no plan is offered.
	// Windows Git working trees may contain CRLF in the .sql fixture.
	// Normalize and assert the intended transformation actually occurred;
	// never accidentally test a valid schema on one platform.
	original := strings.ReplaceAll(string(read(t, "../../internal/legacymigration/testdata/current-schema.sql")), "\r\n", "\n")
	for _, lineEnding := range []struct{ name, value string }{{"LF", "\n"}, {"CRLF", "\r\n"}} {
		t.Run(lineEnding.name, func(t *testing.T) {
			supplied := strings.ReplaceAll(original, "\n", lineEnding.value)
			schema := strings.ReplaceAll(supplied, "\r\n", "\n")
			const primary = "groups (\n        id TEXT PRIMARY KEY,"
			if strings.Count(schema, primary) != 1 {
				t.Fatal("legacy schema fixture no longer contains the expected group primary key")
			}
			schema = strings.Replace(schema, primary, "groups (\n        id TEXT,", 1)
			src, files := writeDBFixture(t, schema, false)
			dst := privateDirectory(t)
			code, stdout, _ := invoke(t, "prepare", "--source", src, "--destination", dst, "--confirm-offline-copy")
			r := parse(t, stdout)
			if code != exitReviewBlocked || r.Status != "published_snapshot_review_blocked" || r.Issue != "unsupported_schema" ||
				r.Receipt == nil || r.ReadOnlyReviewReady || r.PlanSHA256 != "" {
				t.Fatalf("published backup disguised as ready or absent: %d %+v", code, r)
			}
			sourceUnchanged(t, src, files)
			b := read(t, filepath.Join(dst, legacymigration.BackupFilename))
			h := sha256.Sum256(b)
			if r.Receipt.SnapshotSHA256 != hex.EncodeToString(h[:]) {
				t.Fatal("retained backup does not match receipt")
			}
		})
	}
}

type failedWriter struct{}

func (failedWriter) Write([]byte) (int, error) { return 0, errors.New(secretFixture) }

func TestCLIRejectsWithoutConsentAndDoesNotEchoPath(t *testing.T) {
	dst := privateDirectory(t)
	for _, args := range [][]string{
		{"prepare", "--source", filepath.Join(dst, secretFixture), "--destination", dst},
		{"prepare", "--unrecognized-" + secretFixture},
		{"prepare", "--source", "relative", "--destination", dst, "--confirm-offline-copy"},
		{"verify", "--snapshot", dst, "--expect-sha256", strings.Repeat("0", 64)},
		{"verify", "--snapshot", dst, "--expect-sha256", secretFixture, "--confirm-private-snapshot"},
	} {
		code, stdout, stderr := invoke(t, args...)
		if code != exitUsage || len(stdout) != 0 || !bytes.Contains(stderr, []byte("offline SQLite only")) {
			t.Fatalf("wrong refusal: exit %d", code)
		}
	}
	if es, _ := os.ReadDir(dst); len(es) != 0 {
		t.Fatal("usage error wrote files")
	}
	var stderr bytes.Buffer
	if code := emit(failedWriter{}, &stderr, result("test", ""), exitOK); code != exitOutputFailure ||
		!strings.Contains(stderr.String(), "before any retry") || strings.Contains(stderr.String(), secretFixture) {
		t.Fatal("receipt transport failure handled incorrectly")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	var out bytes.Buffer
	if code := run(ctx, []string{"prepare", "--source", dst, "--destination", privateDirectory(t), "--confirm-offline-copy"}, &out, io.Discard); code != exitRefused || parse(t, out.Bytes()).Issue != "canceled" {
		t.Fatal("cancellation not surfaced")
	}
}

func TestCommandStagesOnlyReviewedSelectedGroup(t *testing.T) {
	schema := string(read(t, "../../internal/legacymigration/testdata/current-schema.sql"))
	src, _ := writeDBFixture(t, schema, false)
	snapshot := privateDirectory(t)
	code, stdout, _ := invoke(t, "prepare", "--source", src, "--destination", snapshot, "--confirm-offline-copy")
	approved := parse(t, stdout)
	want := exitOK
	if runtime.GOOS == "windows" {
		want = exitDurabilityWarning
	}
	if code != want || approved.PlanSHA256 == "" {
		t.Fatal("fixture prepare failed", code, approved)
	}
	dst := privateDirectory(t)
	args := []string{"stage-groups", "--snapshot", snapshot, "--destination", dst, "--expect-sha256", approved.SnapshotSHA256,
		"--approved-plan-sha256", approved.PlanSHA256, "--group-id", "group", "--confirm-group-metadata-only"}
	code, stdout, _ = invoke(t, args...)
	stage := parse(t, stdout)
	if code != want || stage.GroupStage == nil || stage.GroupStage.GroupCount != 1 || stage.GroupStage.AlreadyPresent || stage.ApplyAllowed {
		t.Fatalf("not staged: %d %+v", code, stage)
	}
	b := read(t, filepath.Join(dst, legacymigration.GroupStageFilename))
	var manifest legacymigration.GroupStageManifest
	if e := json.Unmarshal(b, &manifest); e != nil || manifest.ApplyAllowed || len(manifest.Groups) != 1 || manifest.Groups[0].Name != "Named group" {
		t.Fatal("incorrect manifest", e)
	}
	if bytes.Contains(b, []byte(secretFixture)) || bytes.Contains(b, []byte("Visible name")) {
		t.Fatal("extra details stored")
	}
	code, stdout, _ = invoke(t, args...)
	repeated := parse(t, stdout)
	if code != want || repeated.GroupStage == nil || !repeated.GroupStage.AlreadyPresent || repeated.GroupStage.ManifestSHA256 != stage.GroupStage.ManifestSHA256 {
		t.Fatal("same stage not reconciled", code, repeated)
	}
}

func TestRejectsDuplicateSingletonFlagsBeforeAnyOperation(t *testing.T) {
	src, dst := privateDirectory(t), privateDirectory(t)
	digest := strings.Repeat("0", 64)
	for _, args := range [][]string{
		{"prepare", "--source=" + src, "-source", src, "--destination", dst, "--confirm-offline-copy"},
		{"prepare", "--source", src, "--destination", src, "--destination=" + dst, "--confirm-offline-copy"},
		{"prepare", "--source", src, "--destination", dst, "--confirm-offline-copy=false", "-confirm-offline-copy"},
		{"verify", "--snapshot", src, "--expect-sha256=" + digest, "-expect-sha256", digest, "--confirm-private-snapshot"},
		{"verify", "--snapshot=" + src, "--snapshot", src, "--expect-sha256", digest, "--confirm-private-snapshot"},
		{"stage-groups", "--snapshot", src, "--destination", dst, "--expect-sha256", digest, "--approved-plan-sha256", digest, "--approved-plan-sha256=" + digest, "--group-id", "g", "--confirm-group-metadata-only"},
		{"stage-groups", "--snapshot", src, "--destination", dst, "--expect-sha256", digest, "--approved-plan-sha256", digest, "--group-id", "g", "--confirm-group-metadata-only", "-confirm-group-metadata-only=true"},
	} {
		code, stdout, _ := invoke(t, args...)
		if code != exitUsage || len(stdout) != 0 {
			t.Fatalf("duplicate singleton reached operation: %d %s", code, stdout)
		}
	}
	// Multiple group-id occurrences (including mixed syntax) remain valid
	// parsing: the intentionally empty private snapshot fails at the backend,
	// rather than rejecting the valid multi-selection as malformed arguments.
	args := []string{"stage-groups", "--snapshot", src, "--destination", dst, "--expect-sha256", digest, "--approved-plan-sha256", digest, "--group-id", "g", "-group-id=h", "--confirm-group-metadata-only"}
	code, stdout, _ := invoke(t, args...)
	if code != exitRefused || parse(t, stdout).Issue != "verified_snapshot_required" {
		t.Fatal("explicit multi-group selection did not reach backend", code, string(stdout))
	}
	if entries, _ := os.ReadDir(dst); len(entries) != 0 {
		t.Fatal("bad arguments wrote destination")
	}
}
