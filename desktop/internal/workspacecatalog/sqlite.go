package workspacecatalog

import (
	"context"
	"database/sql"
	"encoding/binary"
	"errors"
	"strings"

	_ "modernc.org/sqlite"
)

const (
	appID          = 0x4f425743 // OBWC
	schemaVersion  = 1
	pageSize       = 4096
	profilesSchema = "CREATE TABLE profiles(id TEXT NOT NULL PRIMARY KEY CHECK(length(id)=32 AND id NOT GLOB '*[^0-9a-f]*'), tag_revision INTEGER NOT NULL CHECK(tag_revision>=0 AND tag_revision<=9007199254740991), last_opened_utc TEXT NOT NULL) WITHOUT ROWID, STRICT"
	tagsSchema     = "CREATE TABLE tags(profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE, position INTEGER NOT NULL CHECK(position>=0 AND position<16), value TEXT NOT NULL, PRIMARY KEY(profile_id,position)) WITHOUT ROWID, STRICT"
)

type sqliteDB struct {
	db   *sql.DB
	conn *sql.Conn
}
type serializer interface {
	Serialize() ([]byte, error)
	Deserialize([]byte) error
}

func sqliteError(ctx context.Context, err error) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	// SQLite result code 13 denotes full; do not expose driver errors or row values.
	var coded interface{ Code() int }
	if errors.As(err, &coded) && coded.Code()&255 == 13 {
		return ErrCapacity
	}
	return ErrCorrupt
}
func validSQLiteHeader(b []byte) bool {
	return len(b) >= pageSize && len(b) <= maxDatabaseBytes && len(b)%pageSize == 0 && string(b[:16]) == "SQLite format 3\x00" &&
		binary.BigEndian.Uint16(b[16:18]) == pageSize && b[18] == 1 && b[19] == 1 &&
		binary.BigEndian.Uint32(b[28:32]) == uint32(len(b)/pageSize) && binary.BigEndian.Uint32(b[60:64]) == schemaVersion && binary.BigEndian.Uint32(b[68:72]) == appID
}
func openSQLite(ctx context.Context, body []byte) (*sqliteDB, error) {
	if body != nil && !validSQLiteHeader(body) {
		return nil, ErrCorrupt
	}
	db, e := sql.Open("sqlite", ":memory:")
	if e != nil {
		return nil, ErrCorrupt
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	conn, e := db.Conn(ctx)
	if e != nil {
		_ = db.Close()
		return nil, sqliteError(ctx, e)
	}
	s := &sqliteDB{db, conn}
	fail := func(e error) (*sqliteDB, error) { s.close(); return nil, sqliteError(ctx, e) }
	if _, e = conn.ExecContext(ctx, "PRAGMA trusted_schema=OFF"); e != nil {
		return fail(e)
	}
	if body != nil {
		e = conn.Raw(func(raw any) error {
			d, ok := raw.(serializer)
			if !ok {
				return ErrCorrupt
			}
			return d.Deserialize(body)
		})
		if e != nil {
			return fail(e)
		}
	}
	for _, q := range []string{"PRAGMA trusted_schema=OFF", "PRAGMA foreign_keys=ON", "PRAGMA temp_store=MEMORY", "PRAGMA secure_delete=ON", "PRAGMA page_size=4096", "PRAGMA max_page_count=8192"} {
		if _, e = conn.ExecContext(ctx, q); e != nil {
			return fail(e)
		}
	}
	var fk, trusted, temp, secure, maxPages int
	for _, item := range []struct {
		q string
		p *int
	}{{"PRAGMA foreign_keys", &fk}, {"PRAGMA trusted_schema", &trusted}, {"PRAGMA temp_store", &temp}, {"PRAGMA secure_delete", &secure}, {"PRAGMA max_page_count", &maxPages}} {
		if e = conn.QueryRowContext(ctx, item.q).Scan(item.p); e != nil {
			return fail(e)
		}
	}
	if fk != 1 || trusted != 0 || temp != 2 || secure != 1 || maxPages != maxDatabaseBytes/pageSize {
		return fail(ErrCorrupt)
	}
	if body == nil {
		for _, q := range []string{profilesSchema, tagsSchema, "PRAGMA application_id=1329747779", "PRAGMA user_version=1"} {
			if _, e = conn.ExecContext(ctx, q); e != nil {
				return fail(e)
			}
		}
	}
	return s, nil
}
func (s *sqliteDB) close() { _ = s.conn.Close(); _ = s.db.Close() }
func (s *sqliteDB) serialize() ([]byte, error) {
	var body []byte
	e := s.conn.Raw(func(raw any) error {
		d, ok := raw.(serializer)
		if !ok {
			return ErrCorrupt
		}
		var err error
		body, err = d.Serialize()
		return err
	})
	if e != nil {
		return nil, ErrCorrupt
	}
	if len(body) > maxDatabaseBytes {
		return nil, ErrCapacity
	}
	if !validSQLiteHeader(body) {
		return nil, ErrCorrupt
	}
	return body, nil
}
func (s *sqliteDB) validate(ctx context.Context) (map[string]Entry, error) {
	var version, application int
	if e := s.conn.QueryRowContext(ctx, "PRAGMA user_version").Scan(&version); e != nil || version != schemaVersion {
		return nil, sqliteError(ctx, e)
	}
	if e := s.conn.QueryRowContext(ctx, "PRAGMA application_id").Scan(&application); e != nil || application != appID {
		return nil, sqliteError(ctx, e)
	}
	// Exact schema, including no triggers, views or unexpected indexes. Do
	// not run SQL stored in the database; only compile our fixed statements.
	rows, e := s.conn.QueryContext(ctx, "SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY name LIMIT 3")
	if e != nil {
		return nil, sqliteError(ctx, e)
	}
	i := 0
	want := []string{profilesSchema, tagsSchema}
	for rows.Next() {
		var kind, name, table, definition string
		if e = rows.Scan(&kind, &name, &table, &definition); e != nil || i >= len(want) || kind != "table" || name != table || definition != want[i] {
			rows.Close()
			return nil, ErrCorrupt
		}
		i++
	}
	e = rows.Err()
	rows.Close()
	if e != nil || i != 2 {
		return nil, sqliteError(ctx, e)
	}
	// Check structure and references before admitting any row values.
	rows, e = s.conn.QueryContext(ctx, "PRAGMA quick_check(1)")
	if e != nil {
		return nil, sqliteError(ctx, e)
	}
	ok := rows.Next()
	var integrity string
	if !ok || rows.Scan(&integrity) != nil || integrity != "ok" || rows.Next() {
		rows.Close()
		return nil, ErrCorrupt
	}
	e = rows.Err()
	rows.Close()
	if e != nil {
		return nil, sqliteError(ctx, e)
	}
	rows, e = s.conn.QueryContext(ctx, "PRAGMA foreign_key_check")
	if e != nil {
		return nil, sqliteError(ctx, e)
	}
	if rows.Next() {
		rows.Close()
		return nil, ErrCorrupt
	}
	e = rows.Err()
	rows.Close()
	if e != nil {
		return nil, sqliteError(ctx, e)
	}
	entries := map[string]Entry{}
	rows, e = s.conn.QueryContext(ctx, "SELECT id,tag_revision,last_opened_utc FROM profiles ORDER BY id LIMIT 10001")
	if e != nil {
		return nil, sqliteError(ctx, e)
	}
	for rows.Next() {
		var id string
		var rev int64
		var opened string
		if e = rows.Scan(&id, &rev, &opened); e != nil || !validID(id) || rev < 0 || rev > maxRevision || len(opened) > 35 {
			rows.Close()
			return nil, ErrCorrupt
		}
		if len(entries) >= maxProfiles {
			rows.Close()
			return nil, ErrCapacity
		}
		if _, exists := entries[id]; exists {
			rows.Close()
			return nil, ErrCorrupt
		}
		entries[id] = Entry{Tags: []string{}, TagRevision: uint64(rev), LastOpenedUTC: opened}
	}
	e = rows.Err()
	rows.Close()
	if e != nil {
		return nil, sqliteError(ctx, e)
	}
	rows, e = s.conn.QueryContext(ctx, "SELECT profile_id,position,value FROM tags ORDER BY profile_id,position LIMIT 160001")
	if e != nil {
		return nil, sqliteError(ctx, e)
	}
	count := 0
	for rows.Next() {
		var id, tag string
		var pos int
		if e = rows.Scan(&id, &pos, &tag); e != nil {
			rows.Close()
			return nil, ErrCorrupt
		}
		entry, exists := entries[id]
		count++
		if !exists || pos != len(entry.Tags) || pos >= maxTags || count > maxProfiles*maxTags || len(tag) > maxTagBytes {
			rows.Close()
			return nil, ErrCorrupt
		}
		entry.Tags = append(entry.Tags, tag)
		entries[id] = entry
	}
	e = rows.Err()
	rows.Close()
	if e != nil {
		return nil, sqliteError(ctx, e)
	}
	for _, entry := range entries {
		if !validEntry(entry) {
			return nil, ErrCorrupt
		}
	}
	return entries, nil
}
func (s *sqliteDB) setEntry(ctx context.Context, id string, next Entry, replaceTags bool) error {
	if !validID(id) || !validEntry(next) {
		return ErrInvalid
	}
	tx, e := s.conn.BeginTx(ctx, nil)
	if e != nil {
		return sqliteError(ctx, e)
	}
	defer tx.Rollback()
	_, e = tx.ExecContext(ctx, "INSERT INTO profiles(id,tag_revision,last_opened_utc) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET tag_revision=excluded.tag_revision,last_opened_utc=excluded.last_opened_utc", id, int64(next.TagRevision), next.LastOpenedUTC)
	if e != nil {
		return sqliteError(ctx, e)
	}
	if replaceTags {
		_, e = tx.ExecContext(ctx, "DELETE FROM tags WHERE profile_id=?", id)
		if e != nil {
			return sqliteError(ctx, e)
		}
		for i, tag := range next.Tags {
			if strings.ContainsRune(tag, 0) {
				return ErrInvalid
			}
			if _, e = tx.ExecContext(ctx, "INSERT INTO tags(profile_id,position,value) VALUES(?,?,?)", id, i, tag); e != nil {
				return sqliteError(ctx, e)
			}
		}
	}
	if e = tx.Commit(); e != nil {
		return sqliteError(ctx, e)
	}
	return nil
}
