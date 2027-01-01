package legacymigration

import (
	"context"
	"database/sql"
	"net/url"
	"path/filepath"
	"strings"
)

// Used exclusively for synthetic fixture creation and independent restore
// verification. The backup implementation itself never opens a host path.
func sqliteURI(path, mode string) string {
	s := filepath.ToSlash(path)
	if !strings.HasPrefix(s, "/") {
		s = "/" + s
	}
	u := url.URL{Scheme: "file", Path: s, RawQuery: "mode=" + mode}
	return u.String()
}
func openSQLite(ctx context.Context, path, mode string) (*sql.DB, error) {
	db, e := sql.Open("sqlite", sqliteURI(path, mode))
	if e != nil {
		return nil, ErrBackup
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	if _, e = db.ExecContext(ctx, "PRAGMA trusted_schema=OFF"); e != nil {
		db.Close()
		return nil, sqlFailure(ctx, ErrBackup)
	}
	return db, nil
}
