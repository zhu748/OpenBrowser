package legacymigration

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/crypto/scrypt"
)

func encryptTestOBE1(t *testing.T, plain []byte, passphrase string, cost int, tagByte byte) []byte {
	t.Helper()
	salt := make([]byte, obe1SaltLen)
	if _, err := rand.Read(salt); err != nil {
		t.Fatal(err)
	}
	if tagByte != 0 {
		salt[obe1SaltLen-1] = tagByte
	} else if salt[obe1SaltLen-1] == obe1CostDef || salt[obe1SaltLen-1] == obe1CostCloud {
		salt[obe1SaltLen-1] = 0x55
	}
	key, err := scrypt.Key([]byte(passphrase), salt, cost, 8, 1, obe1KeyLen)
	if err != nil {
		t.Fatal(err)
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		t.Fatal(err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		t.Fatal(err)
	}
	iv := make([]byte, obe1IVLen)
	if _, err := rand.Read(iv); err != nil {
		t.Fatal(err)
	}
	sealed := gcm.Seal(nil, iv, plain, nil)
	ct, tag := sealed[:len(sealed)-obe1TagLen], sealed[len(sealed)-obe1TagLen:]
	var out bytes.Buffer
	out.WriteString(obe1Magic)
	out.Write(salt)
	out.Write(iv)
	out.Write(tag)
	out.Write(ct)
	return out.Bytes()
}

func TestDecryptOBE1VariantsAndRejections(t *testing.T) {
	key := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	plain := []byte(`{"id":"p1","name":"Shop","engine":"chromium"}`)
	for _, tc := range []struct {
		name string
		cost int
		tag  byte
	}{
		{"default_tagged", defaultScryptN, obe1CostDef},
		{"cloud_tagged", cloudScryptN, obe1CostCloud},
		{"untagged_default", defaultScryptN, 0},
		{"untagged_cloud", cloudScryptN, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env := encryptTestOBE1(t, plain, key, tc.cost, tc.tag)
			got, err := DecryptOBE1(env, key)
			if err != nil || !bytes.Equal(got, plain) {
				t.Fatalf("decrypt failed: %v got=%q", err, got)
			}
			if _, err := DecryptOBE1(env, "wrong-key-value-000000000000000000"); !errors.Is(err, ErrOBE1Decrypt) {
				t.Fatalf("wrong key must fail with ErrOBE1Decrypt, got %v", err)
			}
			tampered := append([]byte(nil), env...)
			tampered[len(tampered)-1] ^= 0xff
			if _, err := DecryptOBE1(tampered, key); !errors.Is(err, ErrOBE1Decrypt) {
				t.Fatalf("tampered payload must fail with ErrOBE1Decrypt, got %v", err)
			}
		})
	}
	if _, err := DecryptOBE1(append([]byte("OBS1"), make([]byte, 64)...), key); !errors.Is(err, ErrSafeStorageRequired) {
		t.Fatalf("OBS1 must return ErrSafeStorageRequired, got %v", err)
	}
	if _, err := DecryptOBE1([]byte("OBE1short"), key); !errors.Is(err, ErrOBE1Format) {
		t.Fatalf("truncated OBE1 must return ErrOBE1Format, got %v", err)
	}
	if ClassifyEnvelope([]byte("OBS1xxxx")) != FormatOBS1 || ClassifyEnvelope([]byte("OBE1xxxx")) != FormatOBE1 || ClassifyEnvelope([]byte("{}")) != FormatPlaintext {
		t.Fatal("envelope classification mismatch")
	}
}

func TestInspectSnapshotOBE1Summary(t *testing.T) {
	key := "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789"
	good := encryptTestOBE1(t, []byte(`{"id":"a","name":"A","engine":"chromium"}`), key, defaultScryptN, obe1CostDef)
	bad := encryptTestOBE1(t, []byte(`{"id":"b","name":"B","engine":"firefox"}`), "other-key-0123456789012345678901234567", defaultScryptN, obe1CostDef)
	obs1 := append([]byte("OBS1"), []byte("keyring-blob")...)
	dir := fixtureSnapshot(t, func(db *sql.DB) {
		insertPlanProfile(t, db, "a", "A", "", 0, good)
		insertPlanProfile(t, db, "b", "B", "", 0, bad)
		insertPlanProfile(t, db, "c", "C", "", 0, obs1)
		insertPlanProfile(t, db, "d", "D", "", 0, fixtureObject(t, "d", "D", "", "chromium", "", false))
	})
	raw, err := os.ReadFile(filepath.Join(dir, BackupFilename))
	if err != nil {
		t.Fatal(err)
	}
	sumBytes, err := hashFileBytes(raw)
	if err != nil {
		t.Fatal(err)
	}
	summary, err := InspectSnapshotOBE1(context.Background(), dir, sumBytes, key)
	if err != nil {
		t.Fatal(err)
	}
	if summary.ProfilesTotal != 4 || summary.ProfilesOBE1OK != 1 || summary.ProfilesOBE1Fail != 1 || summary.ProfilesOBS1 != 1 || summary.ProfilesPlain != 1 {
		t.Fatalf("unexpected OBE1 snapshot summary: %+v", summary)
	}
}

func hashFileBytes(b []byte) (string, error) {
	f, err := os.CreateTemp("", "ob-hash-")
	if err != nil {
		return "", err
	}
	defer os.Remove(f.Name())
	defer f.Close()
	if _, err := f.Write(b); err != nil {
		return "", err
	}
	sum, err := hashReaderFile(f)
	return hex.EncodeToString(sum[:]), err
}
