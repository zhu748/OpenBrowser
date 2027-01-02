//go:build legacyinterop

package legacymigration

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestDecryptOBE1InteroperatesWithLegacyCredentialCryptoJS(t *testing.T) {
	script := `
const crypto = require('node:crypto');
const cc = require(process.argv[1]);
const key = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
const payload = JSON.stringify({id:'legacy-1',name:'测试环境',cookies:[{name:'sid',value:'v1'}]});
const defaultEnv = cc.encryptAesGcm(Buffer.from(payload, 'utf8'), key);
const obs1 = Buffer.concat([Buffer.from('OBS1', 'ascii'), Buffer.from('dpapi-opaque')]);
// Build a cloud-cost (0x02) envelope using the exact same wire format.
const cloudSalt = Buffer.concat([crypto.randomBytes(15), Buffer.from([0x02])]);
const cloudKey = crypto.scryptSync(key, cloudSalt, 32, {N:131072,r:8,p:1,maxmem:256*1024*1024});
const iv = crypto.randomBytes(12);
const cipher = crypto.createCipheriv('aes-256-gcm', cloudKey, iv);
const enc = Buffer.concat([cipher.update(payload, 'utf8'), cipher.final()]);
const cloudEnv = Buffer.concat([Buffer.from('OBE1', 'ascii'), cloudSalt, iv, cipher.getAuthTag(), enc]);
process.stdout.write(JSON.stringify({
  key,
  payload,
  defaultB64: defaultEnv.toString('base64'),
  cloudB64: cloudEnv.toString('base64'),
  obs1B64: obs1.toString('base64'),
}));
`
	modulePath, err := filepath.Abs(filepath.Join("..", "..", "..", "Browserapp", "credential-crypto.js"))
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("node", "-e", script, modulePath)
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("node credential-crypto.js failed: %v", err)
	}
	var fx struct {
		Key        string `json:"key"`
		Payload    string `json:"payload"`
		DefaultB64 string `json:"defaultB64"`
		CloudB64   string `json:"cloudB64"`
		OBS1B64    string `json:"obs1B64"`
	}
	if err := json.Unmarshal(out, &fx); err != nil {
		t.Fatal(err)
	}
	for _, b64 := range []string{fx.DefaultB64, fx.CloudB64} {
		raw, err := base64.StdEncoding.DecodeString(b64)
		if err != nil {
			t.Fatal(err)
		}
		got, err := DecryptOBE1(raw, fx.Key)
		if err != nil || !bytes.Equal(got, []byte(fx.Payload)) {
			t.Fatalf("interop decrypt failed: %v got=%q", err, got)
		}
	}
	obs1Raw, _ := base64.StdEncoding.DecodeString(fx.OBS1B64)
	if _, err := DecryptOBE1(obs1Raw, fx.Key); !errors.Is(err, ErrSafeStorageRequired) {
		t.Fatalf("OBS1 must require safeStorage, got %v", err)
	}
}
