// Package accounts is an independent local preview catalog of user-entered
// display metadata. It does not store, import, reveal, or use account
// credentials, session data, URLs, sign-in state, or legacy records.
package accounts

import (
	"errors"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	maxRecords           = 5000
	maxRevision   uint64 = 1<<53 - 1 // exact integer across Go and renderer JS
	maxStateBytes        = 32 << 20
	schemaVersion        = 1
)

var (
	ErrInvalid             = errors.New("invalid local account metadata")
	ErrStale               = errors.New("local account metadata revision is stale")
	ErrNotFound            = errors.New("local account metadata record not found")
	ErrClosed              = errors.New("local account metadata catalog closed")
	ErrLocked              = errors.New("local account metadata catalog already open")
	ErrCorrupt             = errors.New("local account metadata catalog unavailable; files preserved")
	ErrIO                  = errors.New("local account metadata catalog I/O failed")
	ErrCapacity            = errors.New("local account metadata catalog capacity reached")
	ErrDurabilityUncertain = errors.New("account metadata published; disk durability not confirmed")
	idPattern              = regexp.MustCompile(`^[0-9a-f]{32}$`)
	explicitURLPattern     = regexp.MustCompile(`(?i)\b(?:https?|ftp|file|mailto|wss?|data|javascript):`)
	emailLikePattern       = regexp.MustCompile(`(?i)[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}`)
)

// AccountDraft contains only explicitly user-entered text for local display.
// It is not an account username, credential reference or connection target.
type AccountDraft struct {
	Label    string `json:"label"`
	Platform string `json:"platform"`
	Remark   string `json:"remark"`
}

type Account struct {
	ID string `json:"id"`
	AccountDraft
	Revision  uint64 `json:"revision"`
	CreatedAt string `json:"createdAt"`
	UpdatedAt string `json:"updatedAt"`
}

type snapshot struct {
	Schema  int       `json:"schema"`
	StoreID string    `json:"storeId"`
	Records []Account `json:"records"`
}

func validDisplay(s string, limit int, required, multiline bool) bool {
	if !utf8.ValidString(s) || utf8.RuneCountInString(s) > limit || required && strings.TrimSpace(s) == "" {
		return false
	}
	for _, r := range s {
		if multiline && (r == '\n' || r == '\t') {
			continue
		}
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) || !multiline && (r == '\u2028' || r == '\u2029') {
			return false
		}
	}
	return true
}
func validDraft(d AccountDraft) bool {
	if !validDisplay(d.Label, 100, true, false) || !validDisplay(d.Platform, 100, true, false) || !validDisplay(d.Remark, 2000, false, true) {
		return false
	}
	for _, s := range []string{d.Label, d.Platform, d.Remark} {
		if strings.Contains(s, "://") || explicitURLPattern.MatchString(s) {
			return false
		}
	}
	return !emailLikePattern.MatchString(d.Label) && !emailLikePattern.MatchString(d.Platform)
}

func timestamp(s string) (time.Time, bool) {
	t, e := time.Parse(time.RFC3339Nano, s)
	return t, e == nil && !t.IsZero() && t.UTC().Format(time.RFC3339Nano) == s
}
func (p snapshot) valid() bool {
	if p.Schema != schemaVersion || !idPattern.MatchString(p.StoreID) || p.Records == nil || len(p.Records) > maxRecords {
		return false
	}
	seen := map[string]bool{}
	for _, r := range p.Records {
		a, ok1 := timestamp(r.CreatedAt)
		b, ok2 := timestamp(r.UpdatedAt)
		if !idPattern.MatchString(r.ID) || seen[r.ID] || !validDraft(r.AccountDraft) || r.Revision < 1 || r.Revision > maxRevision || !ok1 || !ok2 || b.Before(a) {
			return false
		}
		seen[r.ID] = true
	}
	return true
}
func (p snapshot) find(id string) (int, bool) {
	for i, r := range p.Records {
		if r.ID == id {
			return i, true
		}
	}
	return 0, false
}
