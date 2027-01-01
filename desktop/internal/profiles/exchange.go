// Package profiles supports explicit import of profile JSON exported by the old
// desktop app. It never opens the live browser or Electron storage directory.
package profiles

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"unicode/utf8"
)

const (
	maxBytes     = 20 << 20 // Browserapp/rebuild/routes/transfer.js
	maxProfiles  = 200
	legacyFormat = "openbrowser-profiles"
)

var (
	validID              = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`) // Browserapp/automation/isolation.js
	ErrInvalidExchange   = errors.New("invalid legacy profile exchange")
	ErrDestinationExists = errors.New("migration destination already contains a profile archive")
	ErrBackupMismatch    = errors.New("existing migration backup does not match the selected source")
)

// Record contains a small identity projection and the complete original object.
// Raw may contain credentials. It is for trusted Go consumers only, never
// marshalled to renderer bindings, and must not be executed as launch options.
type Record struct {
	ID     string          `json:"id"`
	Name   string          `json:"name"`
	Engine string          `json:"engine"`
	Raw    json.RawMessage `json:"-"`
}

type Summary struct {
	Count int `json:"count"`
}

// parseExchange reads the bounded array incrementally: a malformed manifest
// with millions of tiny rows cannot cause an unbounded slice allocation.
func parseExchange(data []byte) ([]Record, error) {
	if len(data) > maxBytes || !utf8.Valid(data) {
		return nil, ErrInvalidExchange
	}
	d := json.NewDecoder(bytes.NewReader(bytes.TrimPrefix(data, []byte{0xef, 0xbb, 0xbf})))
	t, err := d.Token()
	if err != nil || t != json.Delim('{') {
		return nil, ErrInvalidExchange
	}
	seen := map[string]bool{}
	ids := map[string]bool{}
	records := make([]Record, 0)
	for d.More() {
		t, err = d.Token()
		if err != nil {
			return nil, ErrInvalidExchange
		}
		key, ok := t.(string)
		if !ok || seen[key] {
			return nil, ErrInvalidExchange
		}
		seen[key] = true
		switch key {
		case "format":
			var format string
			if d.Decode(&format) != nil || format != legacyFormat {
				return nil, ErrInvalidExchange
			}
		case "version":
			var version int
			if d.Decode(&version) != nil || version != 1 {
				return nil, ErrInvalidExchange
			}
		case "profiles":
			t, err = d.Token()
			if err != nil || t != json.Delim('[') {
				return nil, ErrInvalidExchange
			}
			for d.More() {
				if len(records) >= maxProfiles {
					return nil, ErrInvalidExchange
				}
				var raw json.RawMessage
				if d.Decode(&raw) != nil {
					return nil, ErrInvalidExchange
				}
				r, ok := readRecord(raw)
				if !ok || ids[r.ID] {
					return nil, fmt.Errorf("%w: invalid or duplicate identity at row %d", ErrInvalidExchange, len(records)+1)
				}
				ids[r.ID] = true
				records = append(records, r)
			}
			t, err = d.Token()
			if err != nil || t != json.Delim(']') {
				return nil, ErrInvalidExchange
			}
		default: // future envelope semantics must not silently be treated as v1
			return nil, ErrInvalidExchange
		}
	}
	if t, err = d.Token(); err != nil || t != json.Delim('}') || len(seen) != 3 {
		return nil, ErrInvalidExchange
	}
	if _, err = d.Token(); err != io.EOF {
		return nil, ErrInvalidExchange
	}
	return records, nil
}

func readRecord(raw json.RawMessage) (Record, bool) {
	r := Record{Raw: raw, Engine: "chromium"} // legacy engine default; leave Raw untouched.
	d := json.NewDecoder(bytes.NewReader(raw))
	t, err := d.Token()
	if err != nil || t != json.Delim('{') {
		return Record{}, false
	}
	var gotID, gotName, gotEngine bool
	for d.More() {
		t, err = d.Token()
		if err != nil {
			return Record{}, false
		}
		switch t {
		case "id", "name", "engine":
			var val *string
			if d.Decode(&val) != nil || val == nil {
				return Record{}, false
			}
			switch t {
			case "id":
				if gotID || !validID.MatchString(*val) {
					return Record{}, false
				}
				gotID = true
				r.ID = *val
			case "name":
				if gotName {
					return Record{}, false
				}
				gotName = true
				r.Name = *val
			case "engine":
				if gotEngine || (*val != "chromium" && *val != "firefox") {
					return Record{}, false
				}
				gotEngine = true
				r.Engine = *val
			}
		default:
			var ignored json.RawMessage
			if d.Decode(&ignored) != nil {
				return Record{}, false
			}
		}
	}
	_, err = d.Token()
	return r, err == nil && gotID && gotName
}
