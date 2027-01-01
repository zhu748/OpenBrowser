package legacymigration

import (
	"context"
	"database/sql"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	"modernc.org/sqlite"
)

// BackupOfflineCopy is a backend-only operation on a user-confirmed frozen
// directory containing ONLY the database cohort (main, optional WAL and SHM).
// Never pass a live application root or infer paths from renderer values. The
// existing private destination must be separate and support hard links.
// It publishes a standalone SQLite database, not a direct main-file copy.
// The backup is source-equivalent sensitive local data, never an attachment.
func BackupOfflineCopy(ctx context.Context, frozenDir, destinationDir string, confirmedOffline bool) (Report, error) {
	if !confirmedOffline {
		return Report{}, ErrOfflineRequired
	}
	if e := ctx.Err(); e != nil {
		return Report{}, e
	}
	src, e := canonicalDir(frozenDir, false)
	if e != nil {
		return Report{}, ErrSourceLayout
	}
	dst, e := canonicalDir(destinationDir, true)
	if e != nil {
		return Report{}, ErrDestination
	}
	if within(src, dst) || within(dst, src) {
		return Report{}, ErrDestination
	}
	r, e := os.OpenRoot(src)
	if e != nil {
		return Report{}, ErrSourceLayout
	}
	defer r.Close()
	initial, e := scan(r)
	if e != nil {
		return Report{}, e
	}
	target := filepath.Join(dst, BackupFilename)
	if _, e = os.Lstat(target); e == nil {
		return Report{}, ErrDestinationExists
	} else if !errors.Is(e, os.ErrNotExist) {
		return Report{}, ErrDestination
	}
	stage, e := os.MkdirTemp(dst, ".legacy-snapshot-")
	if e != nil {
		return Report{}, ErrDestination
	}
	defer os.RemoveAll(stage)
	hashes, e := capture(ctx, r, initial, stage)
	if e != nil {
		return Report{}, e
	}
	backup := filepath.Join(stage, BackupFilename)
	// Pre-create destination privately; SQLite writes only staged paths.
	f, e := os.OpenFile(backup, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
	if e != nil {
		return Report{}, ErrBackup
	}
	if e = f.Close(); e != nil {
		return Report{}, ErrBackup
	}
	stagedSource := filepath.Join(stage, LegacyDatabase)
	// On a frozen coherent copy with physical frames, require SQLite to
	// recognize at least one committed WAL frame and checkpoint it. A
	// nonempty unreadable/wholly uncommitted WAL is not silently discarded.
	if w, ok := initial[walName]; ok && w.Size() > 32 {
		if e = checkpointStaged(ctx, stagedSource); e != nil {
			return Report{}, e
		}
	}
	if e = copySQLite(ctx, stagedSource, backup); e != nil {
		return Report{}, e
	}
	report, e := normalizeAndInspect(ctx, backup)
	if e != nil {
		return Report{}, e
	}
	// Confirm the frozen source didn't change during recovery and backup.
	// Its main/WAL are never opened by SQLite itself.
	if e = verifyCohort(ctx, r, initial, hashes); e != nil {
		return Report{}, e
	}
	f, e = os.OpenFile(backup, os.O_RDWR, 0)
	if e != nil {
		return Report{}, ErrBackup
	}
	if e = errors.Join(f.Sync(), f.Close()); e != nil {
		return Report{}, ErrBackup
	}
	if e = ctx.Err(); e != nil {
		return Report{}, e
	}
	if e = os.Link(backup, target); errors.Is(e, os.ErrExist) {
		return Report{}, ErrDestinationExists
	} else if e != nil {
		return Report{}, ErrBackup
	}
	if e = syncDirectory(dst); e != nil {
		return report, ErrDurability
	}
	return report, nil
}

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
func sqlFailure(ctx context.Context, fallback error) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return fallback
}

func checkpointStaged(ctx context.Context, path string) error {
	db, e := openSQLite(ctx, path, "rw")
	if e != nil {
		return e
	}
	defer db.Close()
	var busy, logged, done int64
	if e = db.QueryRowContext(ctx, "PRAGMA wal_checkpoint(PASSIVE)").Scan(&busy, &logged, &done); e != nil || busy != 0 || logged <= 0 || done != logged {
		return sqlFailure(ctx, ErrIntegrity)
	}
	return nil
}

func copySQLite(ctx context.Context, source, dest string) error {
	src, e := openSQLite(ctx, source, "rw")
	if e != nil {
		return e
	}
	defer src.Close()
	conn, e := src.Conn(ctx)
	if e != nil {
		return sqlFailure(ctx, ErrBackup)
	}
	defer conn.Close()
	e = conn.Raw(func(raw any) error {
		bc, ok := raw.(interface {
			NewBackup(string) (*sqlite.Backup, error)
		})
		if !ok {
			return ErrBackup
		}
		b, e := bc.NewBackup(sqliteURI(dest, "rw"))
		if e != nil {
			return ErrBackup
		}
		for {
			if e = ctx.Err(); e != nil {
				_ = b.Finish()
				return e
			}
			more, stepErr := b.Step(128)
			if stepErr != nil {
				_ = b.Finish()
				return ErrBackup
			}
			if !more {
				break
			}
		}
		if e = b.Finish(); e != nil {
			return ErrBackup
		}
		return nil
	})
	if e != nil {
		return sqlFailure(ctx, ErrBackup)
	}
	return nil
}

// The backup must leave all committed pages in its own main file. Switch to
// DELETE journal mode on the private output (never on the original input).
func normalizeAndInspect(ctx context.Context, path string) (Report, error) {
	db, e := openSQLite(ctx, path, "rw")
	if e != nil {
		return Report{}, e
	}
	fail := func(fallback error) (Report, error) { db.Close(); return Report{}, sqlFailure(ctx, fallback) }
	var busy, logged, checkpointed int64
	if e = db.QueryRowContext(ctx, "PRAGMA wal_checkpoint(TRUNCATE)").Scan(&busy, &logged, &checkpointed); e != nil || busy != 0 {
		return fail(ErrBackup)
	}
	var journal string
	if e = db.QueryRowContext(ctx, "PRAGMA journal_mode=DELETE").Scan(&journal); e != nil || journal != "delete" {
		return fail(ErrBackup)
	}
	if _, e = db.ExecContext(ctx, "PRAGMA query_only=ON"); e != nil {
		return fail(ErrBackup)
	}
	report, e := inspect(ctx, db)
	if e != nil {
		db.Close()
		return Report{}, e
	}
	if e = db.Close(); e != nil {
		return Report{}, ErrBackup
	}
	for _, suffix := range []string{"-wal", "-shm", "-journal"} {
		if _, e = os.Lstat(path + suffix); !errors.Is(e, os.ErrNotExist) {
			return Report{}, ErrBackup
		}
	}
	return report, nil
}
