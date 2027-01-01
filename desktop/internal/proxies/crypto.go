package proxies

import (
	"crypto/aes"
	"crypto/cipher"
	"encoding/json"
	"strconv"
)

const (
	// NewGCMWithRandomNonce prepends a cryptographically random 96-bit nonce.
	// Its overhead is 12 nonce + 16 tag bytes. JSON escaping can expand
	// allowed credential input, hence the conservative sealed size bound.
	maxSealed = 6*8192 + 256
)

func credentialCipher(key []byte) (cipher.AEAD, error) {
	if len(key) == 0 {
		return nil, nil
	}
	if len(key) != 32 {
		return nil, ErrInvalid
	}
	allZero := true
	for _, b := range key {
		if b != 0 {
			allZero = false
		}
	}
	if allZero {
		return nil, ErrInvalid
	}
	block, e := aes.NewCipher(key)
	if e != nil {
		return nil, ErrInvalid
	}
	return cipher.NewGCMWithRandomNonce(block)
}

type credentialPair struct {
	Username string `json:"u"`
	Password string `json:"p"`
}

func aad(storeID, id string, d Draft) []byte {
	// Fixed prefix and fields with NUL delimiters, validated not to contain
	// NUL. Ciphertext cannot be reassigned to another endpoint, record or store.
	return []byte("openbrowser-preview-proxy-credentials-v1\x00" + storeID + "\x00" + id + "\x00" + string(d.Protocol) + "\x00" + d.Host + "\x00" + strconv.Itoa(d.Port))
}
func seal(c cipher.AEAD, storeID, id string, d Draft, a AuthChange) ([]byte, error) {
	if c == nil {
		return nil, ErrKeyRequired
	}
	b, e := json.Marshal(credentialPair{a.user, a.password})
	if e != nil {
		return nil, ErrInvalid
	}
	defer clear(b)
	out := c.Seal(nil, nil, b, aad(storeID, id, d))
	if len(out) > maxSealed {
		return nil, ErrCapacity
	}
	return out, nil
}
func authenticate(c cipher.AEAD, storeID string, r stored) error {
	if len(r.Sealed) == 0 {
		return nil
	}
	if c == nil {
		return ErrKeyRequired
	}
	if len(r.Sealed) < c.Overhead() || len(r.Sealed) > maxSealed {
		return ErrCorrupt
	}
	body, e := c.Open(nil, nil, r.Sealed, aad(storeID, r.ID, r.Draft))
	if e != nil {
		return ErrCorrupt
	}
	defer clear(body)
	// Only this format is written, and authentication binds it to the record.
	// Do not expose a decrypt or credential-read method. A trusted key holder
	// may verify the payload as part of opening the catalog.
	var pair credentialPair
	if json.Unmarshal(body, &pair) != nil || !credentialsValid(r.Protocol, SetAuth(pair.Username, pair.Password)) {
		return ErrCorrupt
	}
	return nil
}
