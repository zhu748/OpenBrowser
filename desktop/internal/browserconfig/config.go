package browserconfig

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
)

const SchemaVersion = 1
const Unchanged = "unchanged"

// Config is deliberately separate from OpenBrowser workbench settings.
// Unchanged preserves the browser profile's own preference, which may or may
// not be the operating system default. It does not write defaults over it.
type Config struct {
	Schema     int    `json:"schema"`
	UILanguage string `json:"uiLanguage"`
	UITheme    string `json:"uiTheme"`
}

func Default() Config {
	return Config{Schema: SchemaVersion, UILanguage: Unchanged, UITheme: Unchanged}
}
func (c Config) Validate() error {
	if c.Schema != SchemaVersion {
		return fmt.Errorf("%w: schema", ErrInvalid)
	}
	switch c.UILanguage {
	case Unchanged, "en", "zh-CN", "ru":
	default:
		return fmt.Errorf("%w: uiLanguage", ErrInvalid)
	}
	switch c.UITheme {
	case Unchanged, "system", "light", "dark":
	default:
		return fmt.Errorf("%w: uiTheme", ErrInvalid)
	}
	return nil
}

// ValidateFor checks request semantics against the reviewed capabilities.
// A successful unchanged configuration is a no-op, not launch certification.
// Callers must still resolve the exact executable and owned profile directory
// through the existing native store and supervisor.
func (c Config) ValidateFor(t Target) error {
	if e := c.Validate(); e != nil {
		return e
	}
	if !t.Valid() {
		return fmt.Errorf("%w: malformed target", ErrInvalid)
	}
	r := Lookup(t)
	if c.UILanguage != Unchanged && !r.UILanguage.Supported {
		return fmt.Errorf("%w: uiLanguage", ErrUnsupported)
	}
	if c.UITheme != Unchanged && !r.UITheme.Supported {
		return fmt.Errorf("%w: uiTheme", ErrUnsupported)
	}
	return nil
}

// Decode is a strict JSON boundary: unknown, duplicate, case-variant, omitted,
// null or trailing fields are invalid. There are no extension maps for arbitrary
// browser flags, preference keys or paths. Input is bounded before parsing.
func Decode(b []byte) (Config, error) {
	var c Config
	if len(b) > 512 {
		return c, ErrInvalid
	}
	d := json.NewDecoder(bytes.NewReader(b))
	t, e := d.Token()
	if e != nil || t != json.Delim('{') {
		return c, ErrInvalid
	}
	seen := map[string]bool{}
	for d.More() {
		t, e = d.Token()
		if e != nil {
			return Config{}, ErrInvalid
		}
		key, ok := t.(string)
		if !ok || seen[key] {
			return Config{}, ErrInvalid
		}
		seen[key] = true
		switch key {
		case "schema":
			e = d.Decode(&c.Schema)
		case "uiLanguage":
			e = d.Decode(&c.UILanguage)
		case "uiTheme":
			e = d.Decode(&c.UITheme)
		default:
			return Config{}, ErrInvalid
		}
		if e != nil {
			return Config{}, ErrInvalid
		}
	}
	if t, e = d.Token(); e != nil || t != json.Delim('}') || len(seen) != 3 {
		return Config{}, ErrInvalid
	}
	if _, e = d.Token(); e != io.EOF {
		return Config{}, ErrInvalid
	}
	if e = c.Validate(); e != nil {
		return Config{}, e
	}
	return c, nil
}
