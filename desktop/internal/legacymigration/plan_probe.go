package legacymigration

import (
	"context"
	"database/sql"
	"fmt"
)

// Only these bounded whitelisted JSON scalars can leave SQLite. The payload
// never enters Go memory or a result row. In particular, no credential,
// proxy, fingerprint, notes, path, extension metadata or opaque bytes are
// selected. SQLite temp_store=MEMORY avoids writing JSON parser intermediates
// to a temporary disk file.
type payloadProbe struct {
	kind                                                    PayloadKind
	duplicate                                               bool
	id, name, group, family, version                        sql.NullString
	nameType, groupType, trashType, familyType, versionType string
}

func jsonText(path string, byteLimit int) string {
	return fmt.Sprintf("CASE WHEN json_type(doc,'%[1]s')='text' AND length(CAST(json_extract(doc,'%[1]s') AS BLOB))<=%[2]d THEN json_extract(doc,'%[1]s') END", path, byteLimit)
}
func jsonIdentity(path string, limit int, allowInteger bool) string {
	text := jsonText(path, limit)
	if !allowInteger {
		return text
	}
	return fmt.Sprintf("COALESCE(%s,CASE WHEN json_type(doc,'%[2]s')='integer' AND json_extract(doc,'%[2]s') BETWEEN -9007199254740991 AND 9007199254740991 THEN CAST(json_extract(doc,'%[2]s') AS TEXT) END)", text, path)
}
func jsonKind(path string) string { return "COALESCE(json_type(doc,'" + path + "'),'missing')" }

func probePayload(ctx context.Context, db readQueries, table string, row int64) (payloadProbe, error) {
	// The table name is allowlisted, not passed through arbitrary input.
	switch table {
	case "profiles", "groups", "extensions":
	default:
		return payloadProbe{}, ErrSchema
	}
	q := fmt.Sprintf(`WITH input AS MATERIALIZED (
		SELECT CASE
			WHEN hex(substr(CAST(data AS BLOB),1,4))='4F425331' THEN 'opaque_obs1'
			WHEN hex(substr(CAST(data AS BLOB),1,4))='4F424531' THEN 'opaque_obe1'
			WHEN typeof(data) IN ('text','blob') AND length(CAST(data AS BLOB))>%[1]d THEN 'oversized_uninspected'
			ELSE 'unknown_or_malformed' END AS marker,
			CASE WHEN typeof(data) IN ('text','blob') AND length(CAST(data AS BLOB))<=%[1]d
				AND hex(substr(CAST(data AS BLOB),1,4)) NOT IN ('4F425331','4F424531')
				THEN CAST(data AS TEXT) END AS raw
		FROM main.%[2]s WHERE rowid=?
	), parsed AS MATERIALIZED (
		SELECT marker, CASE WHEN json_valid(raw)=1 THEN CASE WHEN json_type(raw)='object' THEN raw END END AS doc FROM input
	)
	SELECT CASE WHEN doc IS NOT NULL THEN 'plaintext_object' ELSE marker END,
		EXISTS(SELECT 1 FROM json_each(doc) GROUP BY key HAVING count(*)>1),
		%[3]s`, maxPlanPayloadBytes, table, jsonIdentity("$.id", 100, table != "profiles"))
	var result payloadProbe
	dest := []any{&result.kind, &result.duplicate, &result.id}
	if table != "extensions" {
		q += "," + jsonText("$.name", 400) + "," + jsonKind("$.name")
		dest = append(dest, &result.name, &result.nameType)
	}
	if table == "profiles" {
		q += "," + jsonIdentity("$.groupId", 64, true) + "," + jsonKind("$.groupId") + "," + jsonKind("$.trashed") + "," +
			jsonText("$.engine", 32) + "," + jsonKind("$.engine") + "," + jsonText("$.engineVersion", 120) + "," + jsonKind("$.engineVersion")
		dest = append(dest, &result.group, &result.groupType, &result.trashType, &result.family, &result.familyType, &result.version, &result.versionType)
	}
	q += " FROM parsed"
	if e := db.QueryRowContext(ctx, q, row).Scan(dest...); e != nil {
		return payloadProbe{}, sqlFailure(ctx, ErrSchema)
	}
	return result, nil
}

func boundedText(column string, limit int) string {
	return fmt.Sprintf("CASE WHEN typeof(%[1]s)='text' AND length(CAST(%[1]s AS BLOB))<=%[2]d THEN %[1]s END", column, limit)
}
