package legacymigration

import (
	"context"
	"strings"
)

var legacyPrimaryKeys = map[string][]string{
	"meta":                    {"key"},
	"groups":                  {"id"},
	"profiles":                {"id"},
	"extensions":              {"id"},
	"extension_assignments":   {"profile_id", "extension_id"},
	"profile_decode_failures": {"id"},
	"record_decode_failures":  {"kind", "id"},
}

var legacyIntegerColumns = map[string]map[string]bool{
	"groups": {"sort": true}, "profiles": {"number": true, "trashed": true}, "extensions": {"built_in": true},
}

func expectedColumnType(table, col string) string {
	if legacyIntegerColumns[table][col] {
		return "INTEGER"
	}
	if col == "raw_data" && (table == "profile_decode_failures" || table == "record_decode_failures") {
		return "BLOB"
	}
	return "TEXT"
}

// The backup inspector permits archival of unknown extra columns, but a
// planning row locator requires the actual current primary-key/rowid schema.
// Refuse schema lookalikes that could contain duplicate IDs or shadow rowid.
func plannerSchema(ctx context.Context, db readQueries) (int64, error) {
	tables, e := db.QueryContext(ctx, "PRAGMA main.table_list")
	if e != nil {
		return 0, sqlFailure(ctx, ErrSchema)
	}
	for tables.Next() {
		var schema, name, kind string
		var cols, withoutRowID, strict int64
		if e = tables.Scan(&schema, &name, &kind, &cols, &withoutRowID, &strict); e != nil {
			tables.Close()
			return 0, ErrSchema
		}
		if schema == "main" {
			if _, ok := legacyPrimaryKeys[name]; ok && (kind != "table" || withoutRowID != 0) {
				tables.Close()
				return 0, ErrSchema
			}
		}
	}
	e = tables.Err()
	tables.Close()
	if e != nil {
		return 0, sqlFailure(ctx, ErrSchema)
	}
	var extra int64
	for name, keys := range legacyPrimaryKeys {
		rows, e := db.QueryContext(ctx, "SELECT name, type, pk, hidden FROM pragma_table_xinfo(?, 'main')", name)
		if e != nil {
			return 0, sqlFailure(ctx, ErrSchema)
		}
		expected := map[string]int{}
		for i, key := range keys {
			expected[key] = i + 1
		}
		have := map[string]bool{}
		required := map[string]bool{}
		for _, col := range requiredColumns[name] {
			required[col] = true
		}
		for rows.Next() {
			var col, declaredType string
			var pk, hidden int
			if e = rows.Scan(&col, &declaredType, &pk, &hidden); e != nil || hidden != 0 {
				rows.Close()
				return 0, ErrSchema
			}
			switch strings.ToLower(col) {
			case "rowid", "_rowid_", "oid":
				rows.Close()
				return 0, ErrSchema
			}
			if pk != expected[col] {
				rows.Close()
				return 0, ErrSchema
			}
			if !required[col] {
				extra++
			} else if strings.ToUpper(strings.TrimSpace(declaredType)) != expectedColumnType(name, col) {
				rows.Close()
				return 0, ErrSchema
			}
			have[col] = true
		}
		e = rows.Err()
		rows.Close()
		if e != nil {
			return 0, sqlFailure(ctx, ErrSchema)
		}
		for key := range required {
			if !have[key] {
				return 0, ErrSchema
			}
		}
	}
	return extra, nil
}
