package extensions

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

const maxPermissions = 512
const maxPermissionBytes = 1024

// Permissions are declarations for display/review only. These are not grants,
// a comprehensive permissions audit, or a browser compatibility verdict.
type PermissionSummary struct {
	Permissions             []string `json:"permissions"`
	OptionalPermissions     []string `json:"optionalPermissions"`
	HostPermissions         []string `json:"hostPermissions"`
	OptionalHostPermissions []string `json:"optionalHostPermissions"`
	ContentScriptMatches    []string `json:"contentScriptMatches"`
}
type Metadata struct {
	Name                   string            `json:"name"`
	Version                string            `json:"version"`
	VersionName            string            `json:"versionName,omitempty"`
	Description            string            `json:"description,omitempty"`
	ManifestVersion        int               `json:"manifestVersion"`
	LocalizationUnresolved bool              `json:"localizationUnresolved,omitempty"`
	DeclaredPermissions    PermissionSummary `json:"declaredPermissions"`
}

func validText(v string, max int, emptyAllowed, multiline bool) bool {
	if !utf8.ValidString(v) || len(v) > max || (!emptyAllowed && strings.TrimSpace(v) == "") {
		return false
	}
	for _, r := range v {
		if unicode.Is(unicode.Bidi_Control, r) || (unicode.IsControl(r) && !(multiline && (r == '\n' || r == '\r' || r == '\t'))) {
			return false
		}
	}
	return true
}

// Supported cross-browser numeric subset. Legacy Firefox prerelease versions
// outside this subset are not represented as validated current versions.
func validVersion(v string) bool {
	parts := strings.Split(v, ".")
	if len(parts) < 1 || len(parts) > 4 {
		return false
	}
	nonzero := false
	for _, part := range parts {
		if len(part) == 0 || len(part) > 5 || len(part) > 1 && part[0] == '0' {
			return false
		}
		for _, c := range part {
			if c < '0' || c > '9' {
				return false
			}
		}
		n, err := strconv.ParseUint(part, 10, 16)
		if err != nil {
			return false
		}
		nonzero = nonzero || n != 0
	}
	return nonzero
}
func readBoundedFile(root *os.Root, name string, max int64) ([]byte, error) {
	info, err := root.Lstat(name)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, ErrUnsafePackage
	}
	if info.Size() < 0 || info.Size() > max {
		return nil, ErrPackageLimit
	}
	f, err := openRegular(root, name, info)
	if err != nil {
		return nil, err
	}
	content, readErr := io.ReadAll(io.LimitReader(f, max+1))
	if readErr == nil && (int64(len(content)) > max || int64(len(content)) != info.Size()) {
		readErr = ErrPackageLimit
	}
	if readErr == nil {
		readErr = checkFileIdentity(root, name, info, f)
	}
	return content, errors.Join(readErr, f.Close())
}

// Reject duplicate JSON keys and excessive depth rather than allowing a
// malicious manifest to present different metadata to different parsers.
func scanValue(d *json.Decoder, depth int) error {
	if depth > 64 {
		return ErrInvalidManifest
	}
	t, err := d.Token()
	if err != nil {
		return err
	}
	delim, ok := t.(json.Delim)
	if !ok {
		return nil
	}
	switch delim {
	case '{':
		keys := map[string]bool{}
		for d.More() {
			key, err := d.Token()
			if err != nil {
				return err
			}
			s, ok := key.(string)
			if !ok || keys[s] {
				return ErrInvalidManifest
			}
			keys[s] = true
			if err := scanValue(d, depth+1); err != nil {
				return err
			}
		}
	case '[':
		for d.More() {
			if err := scanValue(d, depth+1); err != nil {
				return err
			}
		}
	default:
		return ErrInvalidManifest
	}
	_, err = d.Token()
	return err
}
func strictObject(raw []byte) (map[string]json.RawMessage, error) {
	if !utf8.Valid(raw) {
		return nil, ErrInvalidManifest
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	d.UseNumber()
	if err := scanValue(d, 0); err != nil {
		return nil, errors.Join(ErrInvalidManifest, err)
	}
	if _, err := d.Token(); !errors.Is(err, io.EOF) {
		return nil, ErrInvalidManifest
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil || fields == nil {
		return nil, ErrInvalidManifest
	}
	return fields, nil
}
func readString(fields map[string]json.RawMessage, key string, required bool, max int, multiline bool) (string, error) {
	raw, ok := fields[key]
	if !ok {
		if required {
			return "", ErrInvalidManifest
		}
		return "", nil
	}
	var v string
	if len(raw) == 0 || raw[0] != '"' || json.Unmarshal(raw, &v) != nil || !validText(v, max, !required, multiline) {
		return "", ErrInvalidManifest
	}
	return v, nil
}
func stringList(raw json.RawMessage, required bool) ([]string, error) {
	if raw == nil {
		if required {
			return nil, ErrInvalidManifest
		}
		return []string{}, nil
	}
	var rows []string
	if len(raw) == 0 || raw[0] != '[' || json.Unmarshal(raw, &rows) != nil || len(rows) > maxPermissions {
		return nil, ErrInvalidManifest
	}
	for _, v := range rows {
		if !validText(v, maxPermissionBytes, false, false) {
			return nil, ErrInvalidManifest
		}
	}
	if rows == nil {
		return []string{}, nil
	}
	return rows, nil
}

func readMetadata(root *os.Root) (Metadata, error) {
	raw, err := readBoundedFile(root, "manifest.json", maxManifestBytes)
	if err != nil {
		return Metadata{}, errors.Join(ErrInvalidManifest, err)
	}
	fields, err := strictObject(raw)
	if err != nil {
		return Metadata{}, err
	}
	var out Metadata
	if json.Unmarshal(fields["manifest_version"], &out.ManifestVersion) != nil || !(out.ManifestVersion == 2 || out.ManifestVersion == 3) {
		return out, ErrInvalidManifest
	}
	if out.Name, err = readString(fields, "name", true, 256, false); err != nil {
		return out, err
	}
	if out.Version, err = readString(fields, "version", true, 64, false); err != nil || !validVersion(out.Version) {
		return out, ErrInvalidManifest
	}
	if out.VersionName, err = readString(fields, "version_name", false, 256, false); err != nil {
		return out, err
	}
	if out.Description, err = readString(fields, "description", false, 4096, true); err != nil {
		return out, err
	}
	s := &out.DeclaredPermissions
	for _, field := range []struct {
		name string
		dest *[]string
	}{
		{"permissions", &s.Permissions}, {"optional_permissions", &s.OptionalPermissions}, {"host_permissions", &s.HostPermissions}, {"optional_host_permissions", &s.OptionalHostPermissions},
	} {
		if *field.dest, err = stringList(fields[field.name], false); err != nil {
			return out, err
		}
	}
	s.ContentScriptMatches = []string{}
	if value, ok := fields["content_scripts"]; ok {
		var scripts []map[string]json.RawMessage
		if len(value) == 0 || value[0] != '[' || json.Unmarshal(value, &scripts) != nil || len(scripts) > maxPermissions {
			return out, ErrInvalidManifest
		}
		for _, script := range scripts {
			rows, err := stringList(script["matches"], true)
			if err != nil {
				return out, err
			}
			if len(rows) > maxPermissions-len(s.ContentScriptMatches) {
				return out, ErrPackageLimit
			}
			s.ContentScriptMatches = append(s.ContentScriptMatches, rows...)
		}
	}
	if err := validateMetadata(out); err != nil {
		return out, err
	}
	// A deliberately narrow default-locale lookup; unresolved text stays
	// visible as a manifest placeholder, never fabricated.
	locale, err := readString(fields, "default_locale", false, 32, false)
	if err != nil {
		return out, err
	}
	out.Name, out.Description, out.VersionName, out.LocalizationUnresolved = resolveLocalized(root, locale, out.Name, out.Description, out.VersionName)
	if err := validateMetadata(out); err != nil {
		return out, err
	}
	return out, nil
}
func validateMetadata(m Metadata) error {
	if !(m.ManifestVersion == 2 || m.ManifestVersion == 3) || !validVersion(m.Version) || !validText(m.Name, 256, false, false) || !validText(m.Description, 4096, true, true) || !validText(m.VersionName, 256, true, false) {
		return ErrInvalidManifest
	}
	total := 0
	for _, list := range [][]string{m.DeclaredPermissions.Permissions, m.DeclaredPermissions.OptionalPermissions, m.DeclaredPermissions.HostPermissions, m.DeclaredPermissions.OptionalHostPermissions, m.DeclaredPermissions.ContentScriptMatches} {
		total += len(list)
		if total > maxPermissions {
			return ErrPackageLimit
		}
		for _, v := range list {
			if !validText(v, maxPermissionBytes, false, false) {
				return ErrInvalidManifest
			}
		}
	}
	return nil
}
func msgKey(v string) string {
	if len(v) > 8 && strings.HasPrefix(strings.ToLower(v), "__msg_") && strings.HasSuffix(v, "__") {
		return v[6 : len(v)-2]
	}
	return ""
}
func safeLocale(locale string) bool {
	if locale == "" || len(locale) > 32 {
		return false
	}
	for _, r := range locale {
		if !((r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '-') {
			return false
		}
	}
	return true
}
func resolveLocalized(root *os.Root, locale, name, desc, versionName string) (string, string, string, bool) {
	if msgKey(name) == "" && msgKey(desc) == "" && msgKey(versionName) == "" {
		return name, desc, versionName, false
	}
	var messages map[string]json.RawMessage
	if safeLocale(locale) {
		if raw, err := readBoundedFile(root, "_locales/"+locale+"/messages.json", maxManifestBytes); err == nil {
			messages, _ = strictObject(raw)
		}
	}
	lookup := map[string]json.RawMessage{}
	ambiguous := map[string]bool{}
	for k, v := range messages {
		low := strings.ToLower(k)
		if _, exists := lookup[low]; exists {
			ambiguous[low] = true
		}
		lookup[low] = v
	}
	unresolved := false
	resolve := func(v string, max int, multi bool) string {
		k := msgKey(v)
		if k == "" {
			return v
		}
		k = strings.ToLower(k)
		if !ambiguous[k] {
			var message map[string]json.RawMessage
			if json.Unmarshal(lookup[k], &message) == nil {
				if value, err := readString(message, "message", true, max, multi); err == nil {
					return value
				}
			}
		}
		unresolved = true
		return v
	}
	name = resolve(name, 256, false)
	desc = resolve(desc, 4096, true)
	versionName = resolve(versionName, 256, false)
	return name, desc, versionName, unresolved
}
