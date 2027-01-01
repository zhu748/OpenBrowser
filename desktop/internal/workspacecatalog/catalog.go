// Package workspacecatalog stores only explicit window tags and UTC times of
// observed successful starts for the independent preview's profile IDs.
// It never discovers user data or accepts a renderer-supplied filesystem path.
package workspacecatalog

import (
	"context"
	"errors"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"
)

var (
	ErrInvalid                = errors.New("invalid workspace catalog request")
	ErrConflict               = errors.New("stale workspace tag revision")
	ErrBusy                   = errors.New("workspace catalog open elsewhere")
	ErrCorrupt                = errors.New("unavailable or invalid workspace catalog")
	ErrClosed                 = errors.New("workspace catalog closed")
	ErrCapacity               = errors.New("workspace catalog capacity exceeded")
	ErrDurability             = errors.New("workspace catalog published; durability unconfirmed")
	ErrPublicationUnconfirmed = errors.New("workspace catalog publication unconfirmed; reconcile before retry")
)

const (
	maxProfiles      = 10000
	maxTags          = 16
	maxTagRunes      = 48
	maxTagBytes      = 96
	maxRevision      = 1<<53 - 1 // exact over Wails/JavaScript
	maxDatabaseBytes = 32 << 20
)

var profileID = regexp.MustCompile(`^[a-f0-9]{32}$`)

type Entry struct {
	Tags          []string `json:"tags"`
	TagRevision   uint64   `json:"tagRevision"`
	LastOpenedUTC string   `json:"lastOpenedUTC"`
}

func emptyEntry() Entry { return Entry{Tags: []string{}} }
func cloneEntry(e Entry) Entry {
	e.Tags = append([]string{}, e.Tags...)
	return e
}
func validID(id string) bool { return profileID.MatchString(id) }

// ValidTags defines the shared backend tag contract. An empty slice (even
// nil internally) means no tags; Wails callers must reject an unrequested null.
func ValidTags(tags []string) bool {
	if len(tags) > maxTags {
		return false
	}
	seen := map[string]bool{}
	for _, tag := range tags {
		if tag == "" || strings.TrimSpace(tag) != tag || len(tag) > maxTagBytes || !utf8.ValidString(tag) ||
			utf8.RuneCountInString(tag) > maxTagRunes || strings.IndexFunc(tag, unicode.IsControl) >= 0 || seen[tag] {
			return false
		}
		// Allow only internal ZWJ/ZWNJ among format characters (e.g.
		// natural-language joined forms and emoji), not isolated
		// boundary joiners or other format controls, including BOM.
		first, _ := utf8.DecodeRuneInString(tag)
		last, _ := utf8.DecodeLastRuneInString(tag)
		if first == '\u200C' || first == '\u200D' || last == '\u200C' || last == '\u200D' {
			return false
		}
		for _, r := range tag {
			if unicode.Is(unicode.Cs, r) || unicode.Is(unicode.Cf, r) && r != '\u200C' && r != '\u200D' {
				return false
			}
		}
		seen[tag] = true
	}
	return true
}
func canonicalUTC(t time.Time) (string, bool) {
	if t.IsZero() {
		return "", false
	}
	t = t.UTC()
	value := t.Format(time.RFC3339Nano)
	parsed, err := time.Parse(time.RFC3339Nano, value)
	return value, err == nil && parsed.Equal(t) && parsed.Location() == time.UTC
}
func parseUTC(s string) (time.Time, bool) {
	if s == "" {
		return time.Time{}, true
	}
	t, e := time.Parse(time.RFC3339Nano, s)
	if e != nil {
		return time.Time{}, false
	}
	v, ok := canonicalUTC(t)
	return t, ok && v == s
}
func validEntry(e Entry) bool {
	_, ok := parseUTC(e.LastOpenedUTC)
	return ok && e.TagRevision <= maxRevision && (e.TagRevision != 0 || len(e.Tags) == 0) && ValidTags(e.Tags) &&
		(e.TagRevision != 0 || e.LastOpenedUTC != "")
}

type Catalog struct {
	mu              sync.Mutex
	disk            *diskState
	entries         map[string]Entry
	closed, invalid bool
}

// Open requires an existing, dedicated private directory created by the
// application under its trusted preview root. No missing state is silently
// recreated in a previously initialized directory.
func Open(dir string) (*Catalog, error) { return openCatalog(dir, diskHooks{}) }
func openCatalog(dir string, hooks diskHooks) (*Catalog, error) {
	d, fresh, body, e := openDisk(dir, hooks)
	if e != nil {
		return nil, e
	}
	c := &Catalog{disk: d}
	fail := func(e error) (*Catalog, error) { _ = c.Close(); return nil, e }
	ctx := context.Background()
	db, e := openSQLite(ctx, body)
	if e != nil {
		return fail(e)
	}
	defer db.close()
	c.entries, e = db.validate(ctx)
	if e != nil {
		return fail(e)
	}
	if fresh {
		serialized, e := db.serialize()
		if e != nil {
			return fail(e)
		}
		if e = d.publish(ctx, serialized); e != nil {
			return fail(e)
		}
	}
	if e = d.checkStateOnly(""); e != nil {
		return fail(e)
	}
	return c, nil
}

func (c *Catalog) Close() error {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return nil
	}
	c.closed = true
	if c.disk == nil {
		return nil
	}
	return c.disk.close()
}

func (c *Catalog) checkedState(retainBody bool) ([]byte, error) {
	if c.closed || c.disk == nil {
		return nil, ErrClosed
	}
	if c.invalid {
		return nil, ErrCorrupt
	}
	return c.disk.checkState("", retainBody)
}

// state retains verified prior bytes for actual SQLite write transactions.
func (c *Catalog) state() ([]byte, error) { return c.checkedState(true) }

func (c *Catalog) Read(ids []string) (map[string]Entry, error) {
	if c == nil {
		return nil, ErrClosed
	}
	if len(ids) > maxProfiles {
		return nil, ErrInvalid
	}
	seen := map[string]bool{}
	for _, id := range ids {
		if !validID(id) || seen[id] {
			return nil, ErrInvalid
		}
		seen[id] = true
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, e := c.checkedState(false); e != nil {
		return nil, e
	}
	result := make(map[string]Entry, len(ids))
	for _, id := range ids {
		entry, ok := c.entries[id]
		if !ok {
			entry = emptyEntry()
		}
		result[id] = cloneEntry(entry)
	}
	return result, nil
}

func (c *Catalog) SetTagsContext(ctx context.Context, id string, expectedTagRevision uint64, tags []string) (Entry, error) {
	if c == nil {
		return Entry{}, ErrClosed
	}
	if ctx == nil || !validID(id) || expectedTagRevision > maxRevision || !ValidTags(tags) {
		return Entry{}, ErrInvalid
	}
	if e := ctx.Err(); e != nil {
		return Entry{}, e
	}
	tags = append([]string{}, tags...)
	c.mu.Lock()
	defer c.mu.Unlock()
	if e := ctx.Err(); e != nil {
		return Entry{}, e
	}
	body, e := c.state()
	if e != nil {
		return Entry{}, e
	}
	prior, exists := c.entries[id]
	if !exists {
		prior = emptyEntry()
	}
	if prior.TagRevision != expectedTagRevision {
		return Entry{}, ErrConflict
	}
	if slices.Equal(prior.Tags, tags) {
		return cloneEntry(prior), nil
	}
	if prior.TagRevision >= maxRevision || (!exists && len(c.entries) >= maxProfiles) {
		return Entry{}, ErrCapacity
	}
	next := cloneEntry(prior)
	next.TagRevision++
	next.Tags = tags
	e = c.mutate(ctx, body, id, next, true)
	if e != nil && !errors.Is(e, ErrDurability) {
		return Entry{}, e
	}
	return cloneEntry(next), e
}

// RecordObservedStartContext is a trusted backend observation, not a renderer
// command. It records only a caller-observed actual start time, never Now()
// on preview listing or a request to launch. Delayed observations cannot
// regress a later recorded successful start.
func (c *Catalog) RecordObservedStartContext(ctx context.Context, id string, startedAt time.Time) error {
	if c == nil {
		return ErrClosed
	}
	utc, ok := canonicalUTC(startedAt)
	if ctx == nil || !validID(id) || !ok {
		return ErrInvalid
	}
	if e := ctx.Err(); e != nil {
		return e
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if e := ctx.Err(); e != nil {
		return e
	}
	body, e := c.state()
	if e != nil {
		return e
	}
	prior, exists := c.entries[id]
	if !exists {
		if len(c.entries) >= maxProfiles {
			return ErrCapacity
		}
		prior = emptyEntry()
	}
	t, valid := parseUTC(prior.LastOpenedUTC)
	if !valid {
		return ErrCorrupt
	}
	if !t.IsZero() && !startedAt.After(t) {
		return nil
	}
	next := cloneEntry(prior)
	next.LastOpenedUTC = utc
	return c.mutate(ctx, body, id, next, false)
}

func (c *Catalog) mutate(ctx context.Context, body []byte, id string, next Entry, replaceTags bool) error {
	db, e := openSQLite(ctx, body)
	if e != nil {
		return e
	}
	defer db.close()
	if e = db.setEntry(ctx, id, next, replaceTags); e != nil {
		return e
	}
	entries, e := db.validate(ctx)
	if e != nil {
		return e
	}
	actual, ok := entries[id]
	if !ok || actual.TagRevision != next.TagRevision || actual.LastOpenedUTC != next.LastOpenedUTC || !slices.Equal(actual.Tags, next.Tags) {
		return ErrCorrupt
	}
	serialized, e := db.serialize()
	if e != nil {
		return e
	}
	e = c.disk.publish(ctx, serialized)
	if e == nil || errors.Is(e, ErrDurability) {
		c.entries = entries
	}
	if errors.Is(e, ErrPublicationUnconfirmed) {
		c.invalid = true
	}
	return e
}
