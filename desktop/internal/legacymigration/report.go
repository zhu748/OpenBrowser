package legacymigration

import (
	"context"
	"database/sql"
)

// Report contains only aggregate counts and opaque encryption-format marker
// counts. OtherPayload includes plaintext, malformed, and unknown formats;
// no record is decoded or claimed migrated, even when markers are recognized.
type Report struct {
	Profiles                int64 `json:"profiles"`
	ActiveProfiles          int64 `json:"activeProfiles"`
	TrashedProfiles         int64 `json:"trashedProfiles"`
	UnclassifiedTrashStatus int64 `json:"unclassifiedTrashStatus"`
	Groups                  int64 `json:"groups"`
	Extensions              int64 `json:"extensions"`
	Assignments             int64 `json:"assignments"`
	MetaRows                int64 `json:"metaRows"`
	ProfileDecodeFailures   int64 `json:"profileDecodeFailures"`
	RecordDecodeFailures    int64 `json:"recordDecodeFailures"`
	SafeStorageHeaders      int64 `json:"safeStorageHeaders"`
	AESHeaders              int64 `json:"aesHeaders"`
	OtherPayload            int64 `json:"otherPayload"`
	ExtraTables             int64 `json:"extraTables"`
}

var requiredColumns = map[string][]string{
	"meta":                    {"key", "value"},
	"groups":                  {"id", "name", "color", "note", "sort", "created_at", "data"},
	"profiles":                {"id", "number", "name", "group_id", "trashed", "trashed_at", "created_at", "updated_at", "data"},
	"extensions":              {"id", "name", "version", "path", "built_in", "added_at", "data"},
	"extension_assignments":   {"profile_id", "extension_id"},
	"profile_decode_failures": {"id", "raw_data", "error", "context", "failed_at"},
	"record_decode_failures":  {"kind", "id", "raw_data", "failed_at"},
}

type readQueries interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

func inspect(ctx context.Context, db readQueries) (Report, error) {
	var report Report
	// Check actual main-schema tables, not views/virtual tables masquerading
	// as known legacy table names. Extra ordinary tables remain backed up.
	tables, e := db.QueryContext(ctx, "PRAGMA main.table_list")
	if e != nil {
		return Report{}, sqlFailure(ctx, ErrSchema)
	}
	seen := map[string]bool{}
	for tables.Next() {
		var schema, name, kind string
		var cols, withoutRowID, strict int64
		if e = tables.Scan(&schema, &name, &kind, &cols, &withoutRowID, &strict); e != nil {
			tables.Close()
			return Report{}, ErrSchema
		}
		if schema != "main" || name == "sqlite_schema" {
			continue
		}
		if _, required := requiredColumns[name]; required {
			if kind != "table" {
				tables.Close()
				return Report{}, ErrSchema
			}
			seen[name] = true
		} else if kind == "table" && name != "sqlite_sequence" {
			report.ExtraTables++
		}
	}
	e = tables.Err()
	tables.Close()
	if e != nil || len(seen) != len(requiredColumns) {
		return Report{}, sqlFailure(ctx, ErrSchema)
	}
	for name, columns := range requiredColumns {
		rr, e := db.QueryContext(ctx, "SELECT name FROM pragma_table_info(?, 'main')", name)
		if e != nil {
			return Report{}, sqlFailure(ctx, ErrSchema)
		}
		have := map[string]bool{}
		for rr.Next() {
			var col string
			if e = rr.Scan(&col); e != nil {
				rr.Close()
				return Report{}, ErrSchema
			}
			have[col] = true
		}
		e = rr.Err()
		rr.Close()
		if e != nil {
			return Report{}, sqlFailure(ctx, ErrSchema)
		}
		for _, col := range columns {
			if !have[col] {
				return Report{}, ErrSchema
			}
		}
	}
	var checked string
	if e = db.QueryRowContext(ctx, "PRAGMA main.integrity_check(1)").Scan(&checked); e != nil || checked != "ok" {
		return Report{}, sqlFailure(ctx, ErrIntegrity)
	}
	e = db.QueryRowContext(ctx, `
	SELECT count(*),
		count(CASE WHEN trashed=0 THEN 1 END),
		count(CASE WHEN trashed=1 THEN 1 END),
		count(CASE WHEN hex(substr(CAST(data AS BLOB),1,4))='4F425331' THEN 1 END),
		count(CASE WHEN hex(substr(CAST(data AS BLOB),1,4))='4F424531' THEN 1 END)
	FROM main.profiles`).Scan(&report.Profiles, &report.ActiveProfiles, &report.TrashedProfiles, &report.SafeStorageHeaders, &report.AESHeaders)
	if e != nil {
		return Report{}, sqlFailure(ctx, ErrSchema)
	}
	report.UnclassifiedTrashStatus = report.Profiles - report.ActiveProfiles - report.TrashedProfiles
	report.OtherPayload = report.Profiles - report.SafeStorageHeaders - report.AESHeaders
	for _, q := range []struct {
		sql  string
		dest *int64
	}{
		{"SELECT count(*) FROM main.groups", &report.Groups},
		{"SELECT count(*) FROM main.extensions", &report.Extensions},
		{"SELECT count(*) FROM main.extension_assignments", &report.Assignments},
		{"SELECT count(*) FROM main.meta", &report.MetaRows},
		{"SELECT count(*) FROM main.profile_decode_failures", &report.ProfileDecodeFailures},
		{"SELECT count(*) FROM main.record_decode_failures", &report.RecordDecodeFailures},
	} {
		if e = db.QueryRowContext(ctx, q.sql).Scan(q.dest); e != nil {
			return Report{}, sqlFailure(ctx, ErrSchema)
		}
	}
	return report, nil
}
