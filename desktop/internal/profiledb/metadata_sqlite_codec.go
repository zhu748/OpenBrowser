package profiledb

// This codec is an inert preview-metadata conversion primitive, not a Store
// backend, recovery entry point, arbitrary SQLite importer, or file writer.
// Its private caller must provide a validated frozen snapshot and its trusted
// source digest. The decoder accepts only candidate bytes from this trusted
// process, never a renderer or unknown database. Connection/page/cache limits
// and context deadlines are not a process-wide memory sandbox.
import (
	"bytes"
	"context"
	"database/sql"
	"encoding/binary"
	"encoding/json"
	"errors"
	"maps"
	"reflect"
	"slices"
	"sort"
	"time"

	"modernc.org/sqlite"
	sqliteLib "modernc.org/sqlite/lib"
)

const metadataSQLiteAppID = 1329746002
const metadataSQLiteTimeout = 30 * time.Second

var metadataSQLiteDDL = []string{
	"CREATE TABLE metadata(singleton INTEGER PRIMARY KEY CHECK(singleton=1), source_schema INTEGER NOT NULL CHECK(source_schema=2), source_sha TEXT NOT NULL, high_water INTEGER NOT NULL CHECK(high_water BETWEEN 0 AND 9007199254740991)) STRICT",
	"CREATE TABLE groups(id TEXT PRIMARY KEY, name TEXT NOT NULL, revision INTEGER NOT NULL) WITHOUT ROWID, STRICT",
	"CREATE TABLE profiles(id TEXT PRIMARY KEY, name TEXT NOT NULL, group_id TEXT REFERENCES groups(id) ON DELETE RESTRICT, family TEXT NOT NULL, version TEXT NOT NULL, kernel_digest TEXT NOT NULL, data_dir TEXT NOT NULL UNIQUE, revision INTEGER NOT NULL, number INTEGER UNIQUE CHECK(number>0), favorite INTEGER NOT NULL CHECK(favorite IN (0,1)), remark TEXT NOT NULL, archived INTEGER NOT NULL CHECK(archived IN (0,1)), blank_page INTEGER NOT NULL CHECK(blank_page IN (0,1))) WITHOUT ROWID, STRICT",
	"CREATE TABLE retired_dirs(id TEXT PRIMARY KEY) WITHOUT ROWID, STRICT",
	"CREATE TABLE group_batches(manifest TEXT PRIMARY KEY, source_sha TEXT NOT NULL, plan_sha TEXT NOT NULL) WITHOUT ROWID, STRICT",
	"CREATE TABLE group_receipts(manifest TEXT NOT NULL REFERENCES group_batches(manifest), target_id TEXT NOT NULL UNIQUE, name_sha TEXT NOT NULL, PRIMARY KEY(manifest,target_id)) WITHOUT ROWID, STRICT",
	"CREATE TABLE profile_receipts(source_key TEXT PRIMARY KEY, source_sha TEXT NOT NULL, plan_sha TEXT NOT NULL, source_row TEXT NOT NULL, review_sha TEXT NOT NULL, tree_sha TEXT NOT NULL, target_id TEXT NOT NULL UNIQUE, initial_dir TEXT NOT NULL UNIQUE, draft_sha TEXT NOT NULL, group_revision INTEGER NOT NULL, number INTEGER UNIQUE CHECK(number>0)) WITHOUT ROWID, STRICT",
}

type metadataSQLiteSerializer interface {
	Serialize() ([]byte, error)
	Deserialize([]byte) error
}

func metadataSQLiteError(ctx context.Context, err error) error {
	if e := ctx.Err(); e != nil {
		return e
	}
	var coded interface{ Code() int }
	if errors.As(err, &coded) && coded.Code()&255 == 13 {
		return ErrCapacity
	}
	return ErrCorrupt
}
func metadataSQLiteConn(ctx context.Context) (*sql.Conn, func(), error) {
	db, e := sql.Open("sqlite", ":memory:")
	if e != nil {
		return nil, nil, metadataSQLiteError(ctx, e)
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	c, e := db.Conn(ctx)
	if e != nil {
		db.Close()
		return nil, nil, metadataSQLiteError(ctx, e)
	}
	close := func() { c.Close(); db.Close() }
	for _, limit := range []struct{ id, value int }{{sqliteLib.SQLITE_LIMIT_LENGTH, 65536}, {sqliteLib.SQLITE_LIMIT_SQL_LENGTH, 8192}, {sqliteLib.SQLITE_LIMIT_ATTACHED, 0}, {sqliteLib.SQLITE_LIMIT_TRIGGER_DEPTH, 0}} {
		if _, e = sqlite.Limit(c, limit.id, limit.value); e != nil {
			close()
			return nil, nil, metadataSQLiteError(ctx, e)
		}
		if got, e := sqlite.Limit(c, limit.id, -1); e != nil || got != limit.value {
			close()
			return nil, nil, ErrCorrupt
		}
	}
	for _, q := range []string{"PRAGMA trusted_schema=OFF", "PRAGMA foreign_keys=ON", "PRAGMA temp_store=MEMORY", "PRAGMA cache_size=-2048"} {
		if _, e = c.ExecContext(ctx, q); e != nil {
			close()
			return nil, nil, metadataSQLiteError(ctx, e)
		}
	}
	return c, close, nil
}
func metadataSQLiteVerifyPragmas(ctx context.Context, c *sql.Conn, readonly bool) error {
	wantRead := 0
	if readonly {
		wantRead = 1
	}
	for _, p := range []struct {
		q    string
		want int
	}{{"PRAGMA trusted_schema", 0}, {"PRAGMA foreign_keys", 1}, {"PRAGMA temp_store", 2}, {"PRAGMA cache_size", -2048}, {"PRAGMA max_page_count", 8192}, {"PRAGMA page_size", 4096}, {"PRAGMA query_only", wantRead}} {
		var got int
		if e := c.QueryRowContext(ctx, p.q).Scan(&got); e != nil || got != p.want {
			return metadataSQLiteError(ctx, ErrCorrupt)
		}
	}
	return nil
}
func validMetadataSQLiteHeader(b []byte) bool {
	return len(b) >= 4096 && len(b) <= maxStateSize && len(b)%4096 == 0 && string(b[:16]) == "SQLite format 3\x00" && binary.BigEndian.Uint16(b[16:18]) == 4096 && b[18] == 1 && b[19] == 1 && binary.BigEndian.Uint32(b[28:32]) == uint32(len(b)/4096) && binary.BigEndian.Uint32(b[60:64]) == 1 && binary.BigEndian.Uint32(b[68:72]) == metadataSQLiteAppID
}
func serializeMetadataSQLite(ctx context.Context, c *sql.Conn) ([]byte, error) {
	var b []byte
	e := c.Raw(func(raw any) error {
		d, ok := raw.(metadataSQLiteSerializer)
		if !ok {
			return ErrCorrupt
		}
		var e error
		b, e = d.Serialize()
		return e
	})
	if e != nil {
		return nil, metadataSQLiteError(ctx, e)
	}
	if len(b) > maxStateSize {
		return nil, ErrCapacity
	}
	if e := ctx.Err(); e != nil {
		return nil, e
	}
	return bytes.Clone(b), nil
}
func metadataSQLiteNull(s string) any {
	if s == "" {
		return nil
	}
	return s
}
func metadataSQLiteNum(n uint64) any {
	if n == 0 {
		return nil
	}
	return n
}
func encodeMetadataSQLite(ctx context.Context, s snapshot, source string) ([]byte, error) {
	if ctx == nil {
		return nil, ErrInvalid
	}
	ctx, cancel := context.WithTimeout(ctx, metadataSQLiteTimeout)
	defer cancel()
	if e := ctx.Err(); e != nil {
		return nil, e
	}
	if !kernelDigestPattern.MatchString(source) || !s.validate() {
		return nil, ErrInvalid
	}
	raw, e := json.Marshal(s)
	if e != nil || len(raw) > maxStateSize {
		return nil, ErrCapacity
	}
	c, close, e := metadataSQLiteConn(ctx)
	if e != nil {
		return nil, e
	}
	defer close()
	for _, q := range []string{"PRAGMA trusted_schema=OFF", "PRAGMA foreign_keys=ON", "PRAGMA temp_store=MEMORY", "PRAGMA page_size=4096", "PRAGMA max_page_count=8192", "PRAGMA user_version=1", "PRAGMA application_id=1329746002"} {
		if _, e := c.ExecContext(ctx, q); e != nil {
			return nil, metadataSQLiteError(ctx, e)
		}
	}
	if e := metadataSQLiteVerifyPragmas(ctx, c, false); e != nil {
		return nil, e
	}
	tx, e := c.BeginTx(ctx, nil)
	if e != nil {
		return nil, metadataSQLiteError(ctx, e)
	}
	defer tx.Rollback()
	for _, q := range metadataSQLiteDDL {
		if _, e := tx.ExecContext(ctx, q); e != nil {
			return nil, metadataSQLiteError(ctx, e)
		}
	}
	if _, e := tx.ExecContext(ctx, "INSERT INTO metadata VALUES(1,?,?,?)", s.Schema, source, s.PreviewNumberHighWater); e != nil {
		return nil, metadataSQLiteError(ctx, e)
	}
	for _, id := range slices.Sorted(maps.Keys(s.Groups)) {
		g := s.Groups[id]
		if _, e := tx.ExecContext(ctx, "INSERT INTO groups VALUES(?,?,?)", id, g.Name, g.Revision); e != nil {
			return nil, metadataSQLiteError(ctx, e)
		}
	}
	for _, id := range slices.Sorted(maps.Keys(s.Profiles)) {
		p := s.Profiles[id]
		if _, e := tx.ExecContext(ctx, "INSERT INTO profiles VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)", id, p.Name, metadataSQLiteNull(p.GroupID), p.Family, p.Version, p.KernelDigest, p.DataDirID, p.Revision, metadataSQLiteNum(p.PreviewNumber), p.Favorite, p.Remark, p.Archived, bool(p.OpenBlankPage)); e != nil {
			return nil, metadataSQLiteError(ctx, e)
		}
	}
	for _, id := range slices.Sorted(maps.Keys(s.RetiredDataDirs)) {
		if _, e := tx.ExecContext(ctx, "INSERT INTO retired_dirs VALUES(?)", id); e != nil {
			return nil, metadataSQLiteError(ctx, e)
		}
	}
	for _, key := range slices.Sorted(maps.Keys(s.GroupImports)) {
		p := s.GroupImports[key]
		if _, e := tx.ExecContext(ctx, "INSERT INTO group_batches VALUES(?,?,?)", key, p.SourceSHA256, p.PlanSHA256); e != nil {
			return nil, metadataSQLiteError(ctx, e)
		}
		for _, r := range p.Groups {
			if _, e := tx.ExecContext(ctx, "INSERT INTO group_receipts VALUES(?,?,?)", key, r.ID, r.NameSHA256); e != nil {
				return nil, metadataSQLiteError(ctx, e)
			}
		}
	}
	for _, key := range slices.Sorted(maps.Keys(s.ProfileImports)) {
		p := s.ProfileImports[key]
		if _, e := tx.ExecContext(ctx, "INSERT INTO profile_receipts VALUES(?,?,?,?,?,?,?,?,?,?,?)", key, p.SourceSHA256, p.PlanSHA256, p.SourceRow, p.ReviewSHA256, p.TargetTreeSHA256, p.TargetProfileID, p.InitialDataDirID, p.InitialDraftSHA256, p.TargetGroupRevision, metadataSQLiteNum(p.PreviewNumber)); e != nil {
			return nil, metadataSQLiteError(ctx, e)
		}
	}
	if e = tx.Commit(); e != nil {
		return nil, metadataSQLiteError(ctx, e)
	}
	b, e := serializeMetadataSQLite(ctx, c)
	if e != nil {
		return nil, e
	}
	if !validMetadataSQLiteHeader(b) {
		return nil, ErrCorrupt
	}
	got, e := decodeMetadataSQLite(ctx, b, source)
	if e != nil {
		return nil, e
	}
	if !reflect.DeepEqual(s, got) {
		return nil, ErrCorrupt
	}
	return b, nil
}
func decodeMetadataSQLite(ctx context.Context, b []byte, source string) (snapshot, error) {
	if ctx == nil {
		return snapshot{}, ErrInvalid
	}
	ctx, cancel := context.WithTimeout(ctx, metadataSQLiteTimeout)
	defer cancel()
	bad := func() (snapshot, error) { return snapshot{}, metadataSQLiteError(ctx, ErrCorrupt) }
	if e := ctx.Err(); e != nil {
		return snapshot{}, e
	}
	if !kernelDigestPattern.MatchString(source) || !validMetadataSQLiteHeader(b) {
		return bad()
	}
	c, close, e := metadataSQLiteConn(ctx)
	if e != nil {
		return snapshot{}, e
	}
	defer close()
	if e = c.Raw(func(raw any) error {
		d, ok := raw.(metadataSQLiteSerializer)
		if !ok {
			return ErrCorrupt
		}
		return d.Deserialize(bytes.Clone(b))
	}); e != nil {
		return bad()
	}
	for _, q := range []string{"PRAGMA trusted_schema=OFF", "PRAGMA foreign_keys=ON", "PRAGMA query_only=ON", "PRAGMA temp_store=MEMORY", "PRAGMA cache_size=-2048", "PRAGMA max_page_count=8192"} {
		if _, e = c.ExecContext(ctx, q); e != nil {
			return bad()
		}
	}
	if e := metadataSQLiteVerifyPragmas(ctx, c, true); e != nil {
		return bad()
	}
	var id, version int
	if c.QueryRowContext(ctx, "PRAGMA application_id").Scan(&id) != nil || id != metadataSQLiteAppID || c.QueryRowContext(ctx, "PRAGMA user_version").Scan(&version) != nil || version != 1 {
		return bad()
	}
	query := func(q string, scan func(*sql.Rows) error) error {
		rows, e := c.QueryContext(ctx, q)
		if e != nil {
			return e
		}
		defer rows.Close()
		count := 0
		for rows.Next() {
			count++
			if count > maxRows {
				return ErrCorrupt
			}
			if e = scan(rows); e != nil {
				return e
			}
		}
		return rows.Err()
	}
	var schema []string
	var indexes []string
	if e := query("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY name", func(r *sql.Rows) error {
		var kind, name, table string
		var q sql.NullString
		if e := r.Scan(&kind, &name, &table, &q); e != nil {
			return e
		}
		if kind == "table" && name == table && q.Valid {
			schema = append(schema, q.String)
			return nil
		}
		if kind == "index" && !q.Valid {
			indexes = append(indexes, table+":"+name)
			return nil
		}
		return ErrCorrupt
	}); e != nil {
		return bad()
	}
	want := append([]string(nil), metadataSQLiteDDL...)
	sort.Strings(want)
	sort.Strings(schema)
	sort.Strings(indexes)
	wantIndexes := []string{"group_receipts:sqlite_autoindex_group_receipts_1", "profile_receipts:sqlite_autoindex_profile_receipts_2", "profile_receipts:sqlite_autoindex_profile_receipts_3", "profile_receipts:sqlite_autoindex_profile_receipts_4", "profiles:sqlite_autoindex_profiles_2", "profiles:sqlite_autoindex_profiles_3"}
	if !reflect.DeepEqual(schema, want) || !reflect.DeepEqual(indexes, wantIndexes) {
		return bad()
	}
	count := 0
	if e := query("PRAGMA integrity_check(1)", func(r *sql.Rows) error {
		count++
		var msg string
		if e := r.Scan(&msg); e != nil || msg != "ok" {
			return ErrCorrupt
		}
		return nil
	}); e != nil || count != 1 {
		return bad()
	}
	if e := query("PRAGMA foreign_key_check", func(*sql.Rows) error { return ErrCorrupt }); e != nil {
		return bad()
	}
	s := emptySnapshot()
	count = 0
	if e := query("SELECT source_schema,source_sha,high_water FROM metadata", func(r *sql.Rows) error {
		count++
		var hash string
		if e := r.Scan(&s.Schema, &hash, &s.PreviewNumberHighWater); e != nil || hash != source {
			return ErrCorrupt
		}
		return nil
	}); e != nil || count != 1 {
		return bad()
	}
	if e := query("SELECT id,name,revision FROM groups", func(r *sql.Rows) error {
		var g Group
		if e := r.Scan(&g.ID, &g.Name, &g.Revision); e != nil {
			return e
		}
		s.Groups[g.ID] = g
		return nil
	}); e != nil {
		return bad()
	}
	if e := query("SELECT id,name,group_id,family,version,kernel_digest,data_dir,revision,number,favorite,remark,archived,blank_page FROM profiles", func(r *sql.Rows) error {
		var p Profile
		var group sql.NullString
		var number sql.NullInt64
		var blank bool
		if e := r.Scan(&p.ID, &p.Name, &group, &p.Family, &p.Version, &p.KernelDigest, &p.DataDirID, &p.Revision, &number, &p.Favorite, &p.Remark, &p.Archived, &blank); e != nil {
			return e
		}
		p.GroupID = group.String
		p.PreviewNumber = uint64(number.Int64)
		p.OpenBlankPage = BlankPagePreference(blank)
		s.Profiles[p.ID] = p
		return nil
	}); e != nil {
		return bad()
	}
	if e := query("SELECT id FROM retired_dirs", func(r *sql.Rows) error {
		var id string
		if e := r.Scan(&id); e != nil {
			return e
		}
		s.RetiredDataDirs[id] = true
		return nil
	}); e != nil {
		return bad()
	}
	if e := query("SELECT manifest,source_sha,plan_sha FROM group_batches", func(r *sql.Rows) error {
		var id string
		var p groupImportProof
		if e := r.Scan(&id, &p.SourceSHA256, &p.PlanSHA256); e != nil {
			return e
		}
		if s.GroupImports == nil {
			s.GroupImports = groupImportLedger{}
		}
		s.GroupImports[id] = p
		return nil
	}); e != nil {
		return bad()
	}
	if e := query("SELECT manifest,target_id,name_sha FROM group_receipts ORDER BY manifest,target_id", func(r *sql.Rows) error {
		var id string
		var p groupImportRowProof
		if e := r.Scan(&id, &p.ID, &p.NameSHA256); e != nil {
			return e
		}
		batch, exists := s.GroupImports[id]
		if !exists {
			return ErrCorrupt
		}
		batch.Groups = append(batch.Groups, p)
		s.GroupImports[id] = batch
		return nil
	}); e != nil {
		return bad()
	}
	if e := query("SELECT source_key,source_sha,plan_sha,source_row,review_sha,tree_sha,target_id,initial_dir,draft_sha,group_revision,number FROM profile_receipts", func(r *sql.Rows) error {
		var id string
		var p profileImportProof
		var number sql.NullInt64
		if e := r.Scan(&id, &p.SourceSHA256, &p.PlanSHA256, &p.SourceRow, &p.ReviewSHA256, &p.TargetTreeSHA256, &p.TargetProfileID, &p.InitialDataDirID, &p.InitialDraftSHA256, &p.TargetGroupRevision, &number); e != nil {
			return e
		}
		p.PreviewNumber = uint64(number.Int64)
		if s.ProfileImports == nil {
			s.ProfileImports = profileImportLedger{}
		}
		s.ProfileImports[id] = p
		return nil
	}); e != nil {
		return bad()
	}
	if !s.validate() {
		return bad()
	}
	if e := ctx.Err(); e != nil {
		return snapshot{}, e
	}
	return s, nil
}
