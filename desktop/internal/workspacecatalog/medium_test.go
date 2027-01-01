package workspacecatalog

import (
	"context"
	"fmt"
	"testing"
	"time"
)

// A bounded real SQL fixture: one transaction and one serialized publication
// seed the medium catalog, avoiding 1,000 whole-image rewrites. The measured
// operations are real catalog read, one user-tag publish, and reopening.
func TestWorkspaceCatalogModerateDataset(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	dir := privateFixture(t)
	c := mustOpen(t, dir)
	const rows = 1000
	ids := make([]string, rows)
	seedStart := time.Now()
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
		for i := range ids {
			id := fmt.Sprintf("%032x", i+1)
			ids[i] = id
			if _, e = tx.ExecContext(ctx, "INSERT INTO profiles(id,tag_revision,last_opened_utc) VALUES(?,1,?)", id, "2027-01-01T00:00:00Z"); e != nil {
				t.Fatal(e)
			}
			if _, e = tx.ExecContext(ctx, "INSERT INTO tags(profile_id,position,value) VALUES(?,0,?),(?,1,?)", id, "fixture-alpha", id, "fixture-beta"); e != nil {
				t.Fatal(e)
			}
		}
		if e = tx.Commit(); e != nil {
			t.Fatal(e)
		}
		entries, e := db.validate(ctx)
		if e != nil || len(entries) != rows {
			t.Fatal("seed count", len(entries), e)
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
	seedElapsed := time.Since(seedStart)
	initialBytes := len(fixtureBytes(t, dir))
	readStart := time.Now()
	result, e := c.Read(ids)
	readElapsed := time.Since(readStart)
	if e != nil || len(result) != rows {
		t.Fatal("read complete 1000", e, len(result))
	}
	for _, id := range ids {
		r := result[id]
		if r.TagRevision != 1 || len(r.Tags) != 2 || r.Tags[0] != "fixture-alpha" || r.Tags[1] != "fixture-beta" || r.LastOpenedUTC != "2027-01-01T00:00:00Z" {
			t.Fatal("medium dataset row mismatch")
		}
	}
	publishStart := time.Now()
	updated, e := c.SetTagsContext(ctx, ids[500], 1, []string{"updated-fixture"})
	publishElapsed := time.Since(publishStart)
	if e != nil || updated.TagRevision != 2 || len(updated.Tags) != 1 {
		t.Fatal("medium CAS update", e, updated)
	}
	reopenStart := time.Now()
	if e = c.Close(); e != nil {
		t.Fatal(e)
	}
	c = mustOpen(t, dir)
	result, e = c.Read(ids)
	reopenElapsed := time.Since(reopenStart)
	if e != nil || len(result) != rows {
		t.Fatal("reopen complete 1000", e, len(result))
	}
	for i, id := range ids {
		r := result[id]
		if i == 500 {
			if r.TagRevision != 2 || len(r.Tags) != 1 || r.Tags[0] != "updated-fixture" {
				t.Fatal("updated row lost")
			}
		} else if r.TagRevision != 1 || len(r.Tags) != 2 || r.Tags[0] != "fixture-alpha" || r.Tags[1] != "fixture-beta" {
			t.Fatal("unselected row changed")
		}
		if r.LastOpenedUTC != "2027-01-01T00:00:00Z" {
			t.Fatal("start timestamp changed")
		}
	}
	t.Logf("real SQLite medium fixture: profiles=%d initialTags=%d initialFileBytes=%d finalFileBytes=%d seedTransactionAndPublish=%s readAll=%s singleTagMutationAndPublish=%s closeReopenReadAll=%s; not old/new comparative performance", rows, rows*2, initialBytes, len(fixtureBytes(t, dir)), seedElapsed.Round(time.Microsecond), readElapsed.Round(time.Microsecond), publishElapsed.Round(time.Microsecond), reopenElapsed.Round(time.Microsecond))
}
