package legacymigration

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/crypto/scrypt"
)

const (
	obe1Magic      = "OBE1"
	obs1Magic      = "OBS1"
	obe1HeaderLen  = 4
	obe1SaltLen    = 16
	obe1IVLen      = 12
	obe1TagLen     = 16
	obe1KeyLen     = 32
	obe1MinLen     = obe1HeaderLen + obe1SaltLen + obe1IVLen + obe1TagLen
	obe1CostDef    = 0x01
	obe1CostCloud  = 0x02
	defaultScryptN = 16384
	cloudScryptN   = 131072
)

var (
	// ErrSafeStorageRequired indicates an OBS1 envelope protected by the
	// original Electron OS keyring (DPAPI/Keychain/libsecret).
	ErrSafeStorageRequired = errors.New("OBS1 envelope requires original Electron safeStorage host")
	// ErrOBE1Format indicates a malformed or non-OBE1 envelope.
	ErrOBE1Format = errors.New("invalid OBE1 envelope")
	// ErrOBE1Decrypt indicates authentication failure (wrong master key or tampered data).
	ErrOBE1Decrypt = errors.New("OBE1 decryption failed")
)

// EnvelopeFormat identifies the header classification of a legacy payload blob.
type EnvelopeFormat string

const (
	FormatOBE1      EnvelopeFormat = "OBE1"
	FormatOBS1      EnvelopeFormat = "OBS1"
	FormatPlaintext EnvelopeFormat = "plaintext"
)

// ClassifyEnvelope inspects only the 4-byte prefix matching Browserapp/credential-crypto.js.
func ClassifyEnvelope(raw []byte) EnvelopeFormat {
	if len(raw) >= obe1HeaderLen {
		switch string(raw[:obe1HeaderLen]) {
		case obs1Magic:
			return FormatOBS1
		case obe1Magic:
			return FormatOBE1
		}
	}
	return FormatPlaintext
}

// DecryptOBE1 decrypts an OBE1 AES-256-GCM envelope produced by
// Browserapp/credential-crypto.js using the supplied master key/passphrase.
// Derived keys are never cached globally or logged.
func DecryptOBE1(buf []byte, passphrase string) ([]byte, error) {
	if passphrase == "" {
		return nil, fmt.Errorf("%w: empty master key", ErrOBE1Decrypt)
	}
	if len(buf) >= obe1HeaderLen && string(buf[:obe1HeaderLen]) == obs1Magic {
		return nil, ErrSafeStorageRequired
	}
	if len(buf) < obe1MinLen {
		return nil, fmt.Errorf("%w: truncated (%d bytes)", ErrOBE1Format, len(buf))
	}
	if string(buf[:obe1HeaderLen]) != obe1Magic {
		return nil, fmt.Errorf("%w: unexpected header", ErrOBE1Format)
	}
	salt := buf[obe1HeaderLen : obe1HeaderLen+obe1SaltLen]
	iv := buf[obe1HeaderLen+obe1SaltLen : obe1HeaderLen+obe1SaltLen+obe1IVLen]
	tag := buf[obe1HeaderLen+obe1SaltLen+obe1IVLen : obe1MinLen]
	ct := buf[obe1MinLen:]

	sealed := make([]byte, len(ct)+len(tag))
	copy(sealed, ct)
	copy(sealed[len(ct):], tag)

	openWithN := func(n int) ([]byte, error) {
		key, err := scrypt.Key([]byte(passphrase), salt, n, 8, 1, obe1KeyLen)
		if err != nil {
			return nil, err
		}
		block, err := aes.NewCipher(key)
		if err != nil {
			return nil, err
		}
		gcm, err := cipher.NewGCM(block)
		if err != nil {
			return nil, err
		}
		return gcm.Open(nil, iv, sealed, nil)
	}

	costTag := salt[obe1SaltLen-1]
	firstN, secondN := defaultScryptN, cloudScryptN
	if costTag == obe1CostCloud {
		firstN, secondN = cloudScryptN, defaultScryptN
	}
	if plain, err := openWithN(firstN); err == nil {
		return plain, nil
	}
	if plain, err := openWithN(secondN); err == nil {
		return plain, nil
	}
	return nil, ErrOBE1Decrypt
}

// OBE1SnapshotSummary reports aggregate decryption readiness of a frozen
// legacy SQLite snapshot without exposing decrypted secrets or record values.
type OBE1SnapshotSummary struct {
	SnapshotSHA256   string `json:"snapshotSha256"`
	ProfilesTotal    int64  `json:"profilesTotal"`
	ProfilesOBE1OK   int64  `json:"profilesObe1Ok"`
	ProfilesOBE1Fail int64  `json:"profilesObe1Fail"`
	ProfilesOBS1     int64  `json:"profilesObs1"`
	ProfilesPlain    int64  `json:"profilesPlain"`
	GroupsOBE1OK     int64  `json:"groupsObe1Ok"`
	GroupsOBE1Fail   int64  `json:"groupsObe1Fail"`
	GroupsOBS1       int64  `json:"groupsObs1"`
}

// InspectSnapshotOBE1 opens a verified snapshot read-only via the existing
// pinned-descriptor VFS and verifies every OBE1 profile/group blob against
// passphrase, returning aggregate counts only (never plaintext contents).
func InspectSnapshotOBE1(ctx context.Context, snapshotDir, expectSHA256, passphrase string) (OBE1SnapshotSummary, error) {
	if passphrase == "" {
		return OBE1SnapshotSummary{}, fmt.Errorf("%w: empty master key", ErrOBE1Decrypt)
	}
	plan, err := PlanFromSnapshotMatchingDigest(ctx, snapshotDir, true, expectSHA256)
	if err != nil {
		return OBE1SnapshotSummary{}, err
	}
	summary := OBE1SnapshotSummary{SnapshotSHA256: plan.SourceSHA256}
	dbPath := filepath.Join(snapshotDir, BackupFilename)
	f, err := os.Open(dbPath)
	if err != nil {
		return OBE1SnapshotSummary{}, err
	}
	defer f.Close()
	sumBytes, err := hashReaderFile(f)
	if err != nil || hex.EncodeToString(sumBytes[:]) != plan.SourceSHA256 {
		return OBE1SnapshotSummary{}, ErrSnapshotDigestMismatch
	}
	slashPath := filepath.ToSlash(dbPath)
	if !strings.HasPrefix(slashPath, "/") {
		slashPath = "/" + slashPath
	}
	u := url.URL{Scheme: "file", Path: slashPath, RawQuery: "mode=ro&_pragma=query_only(ON)"}
	db, err := sql.Open("sqlite", u.String())
	if err != nil {
		return OBE1SnapshotSummary{}, err
	}
	defer db.Close()
	db.SetMaxOpenConns(1)

	keyCache := map[string][]byte{}
	decryptCached := func(raw []byte) error {
		if len(raw) < obe1MinLen {
			return ErrOBE1Format
		}
		salt := raw[obe1HeaderLen : obe1HeaderLen+obe1SaltLen]
		iv := raw[obe1HeaderLen+obe1SaltLen : obe1HeaderLen+obe1SaltLen+obe1IVLen]
		tag := raw[obe1HeaderLen+obe1SaltLen+obe1IVLen : obe1MinLen]
		ct := raw[obe1MinLen:]
		sealed := make([]byte, len(ct)+len(tag))
		copy(sealed, ct)
		copy(sealed[len(ct):], tag)
		tryCost := func(n int) bool {
			ck := fmt.Sprintf("%d:%x", n, salt)
			key, ok := keyCache[ck]
			if !ok {
				k, e := scrypt.Key([]byte(passphrase), salt, n, 8, 1, obe1KeyLen)
				if e != nil {
					return false
				}
				if len(keyCache) < 64 {
					keyCache[ck] = k
				}
				key = k
			}
			block, e := aes.NewCipher(key)
			if e != nil {
				return false
			}
			gcm, e := cipher.NewGCM(block)
			if e != nil {
				return false
			}
			_, e = gcm.Open(nil, iv, sealed, nil)
			return e == nil
		}
		firstN, secondN := defaultScryptN, cloudScryptN
		if salt[obe1SaltLen-1] == obe1CostCloud {
			firstN, secondN = cloudScryptN, defaultScryptN
		}
		if tryCost(firstN) || tryCost(secondN) {
			return nil
		}
		return ErrOBE1Decrypt
	}

	classify := func(table string, okCount, failCount, obs1Count, plainCount *int64) error {
		rows, err := db.QueryContext(ctx, "SELECT CAST(data AS BLOB) FROM main."+table)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			if err := ctx.Err(); err != nil {
				return err
			}
			var raw []byte
			if err := rows.Scan(&raw); err != nil {
				return err
			}
			if table == "profiles" {
				summary.ProfilesTotal++
			}
			switch ClassifyEnvelope(raw) {
			case FormatOBS1:
				*obs1Count++
			case FormatOBE1:
				if err := decryptCached(raw); err == nil {
					*okCount++
				} else {
					*failCount++
				}
			default:
				if plainCount != nil {
					*plainCount++
				}
			}
		}
		return rows.Err()
	}
	if err := classify("profiles", &summary.ProfilesOBE1OK, &summary.ProfilesOBE1Fail, &summary.ProfilesOBS1, &summary.ProfilesPlain); err != nil {
		return OBE1SnapshotSummary{}, err
	}
	if err := classify("groups", &summary.GroupsOBE1OK, &summary.GroupsOBE1Fail, &summary.GroupsOBS1, nil); err != nil {
		return OBE1SnapshotSummary{}, err
	}
	return summary, nil
}

func hashReaderFile(f *os.File) ([32]byte, error) {
	if _, err := f.Seek(0, 0); err != nil {
		return [32]byte{}, err
	}
	h := sha256.New()
	buf := make([]byte, 64<<10)
	for {
		n, err := f.Read(buf)
		if n > 0 {
			_, _ = h.Write(buf[:n])
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			return [32]byte{}, err
		}
	}
	var out [32]byte
	copy(out[:], h.Sum(nil))
	return out, nil
}

// ReadMasterKeyFile reads an existing legacy master key file (~/.openbrowser-master.key)
// without creating or altering it.
func ReadMasterKeyFile(path string) (string, error) {
	fi, err := os.Lstat(path)
	if err != nil {
		return "", err
	}
	if !fi.Mode().IsRegular() || fi.Size() > 4096 {
		return "", errors.New("invalid master key file")
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	trimmed := string(bytes.TrimSpace(b))
	if len(trimmed) < 32 {
		return "", errors.New("master key too short")
	}
	return trimmed, nil
}
