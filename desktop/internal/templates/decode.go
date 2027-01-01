package templates

import (
	"bytes"
	"encoding/json"
	"io"
	"unicode/utf8"

	"github.com/zhu748/OpenBrowser/desktop/internal/browserconfig"
)

const maxDraftJSON = 16 << 10

// DecodeDraft is an optional strict boundary for a future native JSON caller.
// It does not read legacy content. Extra, omitted, or duplicate keys fail
// rather than suggesting unsupported profile settings have been accepted.
func DecodeDraft(b []byte) (Draft, error) {
	if len(b) > maxDraftJSON || !utf8.Valid(b) {
		return Draft{}, ErrInvalid
	}
	d := json.NewDecoder(bytes.NewReader(b))
	t, e := d.Token()
	if e != nil || t != json.Delim('{') {
		return Draft{}, ErrInvalid
	}
	var draft Draft
	seen := map[string]bool{}
	for d.More() {
		t, e = d.Token()
		key, ok := t.(string)
		if e != nil || !ok || seen[key] {
			return Draft{}, ErrInvalid
		}
		seen[key] = true
		var raw json.RawMessage
		if e = d.Decode(&raw); e != nil || bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
			return Draft{}, ErrInvalid
		}
		switch key {
		case "name":
			e = json.Unmarshal(raw, &draft.Name)
		case "remark":
			e = json.Unmarshal(raw, &draft.Remark)
		case "family":
			e = json.Unmarshal(raw, &draft.Family)
		case "version":
			e = json.Unmarshal(raw, &draft.Version)
		case "kernelDigest":
			e = json.Unmarshal(raw, &draft.KernelDigest)
		case "preferences":
			draft.Preferences, e = browserconfig.Decode(raw)
		default:
			return Draft{}, ErrInvalid
		}
		if e != nil {
			return Draft{}, ErrInvalid
		}
	}
	t, e = d.Token()
	if e != nil || t != json.Delim('}') || len(seen) != 6 {
		return Draft{}, ErrInvalid
	}
	if _, e = d.Token(); e != io.EOF {
		return Draft{}, ErrInvalid
	}
	return normalize(draft)
}
