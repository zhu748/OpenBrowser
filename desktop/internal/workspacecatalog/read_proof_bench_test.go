package workspacecatalog

import (
	"context"
	"crypto/sha256"
	"fmt"
	"os"
	"runtime"
	"runtime/debug"
	"strings"
	"testing"
	"time"
)

// Opt-in, same-host benchmark. A real bounded SQLite fixture is seeded once
// transactionally. Every timed call uses Catalog.Read against exact same
// bytes and admitted entry map; no SQL re-seed inside measurement.
func TestWorkspaceCatalogReadProofBenchmark(t *testing.T) {
	if os.Getenv("OPENBROWSER_WORKSPACE_READ_BENCH") != "1" {
		t.Skip("opt-in synthetic proof benchmark")
	}
	ctx := context.Background()
	for _, setup := range []struct{ rows, tags, tagLength int }{{1000, 2, 16}, {4000, 12, 80}} {
		t.Run(fmt.Sprintf("%drows_%dtags", setup.rows, setup.tags), func(t *testing.T) {
			dir := privateFixture(t)
			c := mustOpen(t, dir)
			body, e := c.state()
			if e != nil {
				t.Fatal(e)
			}
			db, e := openSQLite(ctx, body)
			if e != nil {
				t.Fatal(e)
			}
			func() {
				defer db.close()
				tx, e := db.conn.BeginTx(ctx, nil)
				if e != nil {
					t.Fatal(e)
				}
				defer tx.Rollback()
				// ASCII length is bounded by 48 runes. Use three-byte
				// synthetic CJK characters for larger valid UTF-8 tags.
				for i := 0; i < setup.rows; i++ {
					id := fmt.Sprintf("%032x", i+1)
					if _, e = tx.ExecContext(ctx, "INSERT INTO profiles(id,tag_revision,last_opened_utc) VALUES(?,1,?)", id, "2027-01-01T00:00:00Z"); e != nil {
						t.Fatal(e)
					}
					for j := 0; j < setup.tags; j++ {
						prefix := fmt.Sprintf("%02d-", j)
						n := (setup.tagLength - len(prefix)) / 3
						tag := prefix + strings.Repeat("测", n) + strings.Repeat("x", setup.tagLength-len(prefix)-3*n)
						if _, e = tx.ExecContext(ctx, "INSERT INTO tags(profile_id,position,value) VALUES(?,?,?)", id, j, tag); e != nil {
							t.Fatal(e)
						}
					}
				}
				if e = tx.Commit(); e != nil {
					t.Fatal(e)
				}
				entries, e := db.validate(ctx)
				if e != nil || len(entries) != setup.rows {
					t.Fatal("fixture validate", len(entries), e)
				}
				image, e := db.serialize()
				if e != nil {
					t.Fatal(e)
				}
				if e = c.disk.publish(ctx, image); e != nil {
					t.Fatal(e)
				}
				c.entries = entries
			}()
			ids := make([]string, setup.rows)
			for i := range ids {
				ids[i] = fmt.Sprintf("%032x", i+1)
			}
			image := fixtureBytes(t, dir)
			digest := sha256.Sum256(image)
			t.Logf("fixture rows=%d tags=%d tagBytes=%d sqliteBytes=%d syntheticSHA256=%x Go=%s GOOS=%s GOARCH=%s GOMAXPROCS=%d", setup.rows, setup.rows*setup.tags, setup.tagLength, len(image), digest, runtime.Version(), runtime.GOOS, runtime.GOARCH, runtime.GOMAXPROCS(0))
			image, body = nil, nil
			for _, query := range []struct {
				name string
				ids  []string
			}{{"one", ids[:1]}, {"all", ids}} {
				warm, e := c.Read(query.ids)
				if e != nil || len(warm) != len(query.ids) {
					t.Fatal("warm", e)
				}
				warm = nil
				for sample := range 3 {
					// Isolated one-call heap observation with GC disabled
					// after a forced collection. HeapAlloc delta includes
					// transient allocation (no GC), not C/OS memory or
					// true process RSS/peak.
					runtime.GC()
					old := debug.SetGCPercent(-1)
					var before, after runtime.MemStats
					runtime.ReadMemStats(&before)
					start := time.Now()
					result, e := c.Read(query.ids)
					single := time.Since(start)
					runtime.ReadMemStats(&after)
					runtime.KeepAlive(result)
					debug.SetGCPercent(old)
					if e != nil || len(result) != len(query.ids) {
						t.Fatal(e)
					}
					t.Logf("query=%s sample=%d noGCHeapDeltaB=%d totalAllocDeltaB=%d oneCall=%s", query.name, sample+1, int64(after.HeapAlloc)-int64(before.HeapAlloc), after.TotalAlloc-before.TotalAlloc, single)
				}
				for sample := range 3 {
					res := testing.Benchmark(func(b *testing.B) {
						b.ReportAllocs()
						b.ResetTimer()
						for i := 0; i < b.N; i++ {
							result, e := c.Read(query.ids)
							if e != nil || len(result) != len(query.ids) {
								b.Fatal(e)
							}
						}
					})
					t.Logf("query=%s sample=%d n=%d ns/op=%d B/op=%d allocs/op=%d", query.name, sample+1, res.N, res.NsPerOp(), res.AllocedBytesPerOp(), res.AllocsPerOp())
				}
			}
		})
	}
}
