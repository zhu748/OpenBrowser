package proxies

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

var key = bytes.Repeat([]byte{0x42}, 32)

const (
	userFixture = "synthetic-user-private"
	passFixture = "synthetic-password-private"
)

func draft() Draft {
	return Draft{Name: "Office network", Protocol: HTTP, Host: "Proxy.Example.invalid", Port: 3128, Remark: "Manual local settings"}
}
func openFresh(t *testing.T, k []byte) (*Store, string) {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "preview-proxies")
	s, e := Open(dir, k)
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { _ = s.Close() })
	return s, dir
}
func body(t *testing.T, dir string) []byte {
	t.Helper()
	b, e := os.ReadFile(filepath.Join(dir, stateName))
	if e != nil {
		t.Fatal(e)
	}
	return b
}
func writeBody(t *testing.T, dir string, b []byte) {
	t.Helper()
	if e := os.WriteFile(filepath.Join(dir, stateName), b, 0600); e != nil {
		t.Fatal(e)
	}
}
func TestMetadataCycle(t *testing.T) {
	s, dir := openFresh(t, nil)
	if rows, e := s.List(); e != nil || len(rows) != 0 || rows == nil {
		t.Fatal(rows, e)
	}
	p, e := s.Create(draft(), RetainAuth())
	if e != nil || p.Host != "proxy.example.invalid" || p.Revision != 1 || p.Authenticated {
		t.Fatal(p, e)
	}
	if len(p.ID) != 32 || p.CreatedAt == "" || p.UpdatedAt != p.CreatedAt {
		t.Fatal("missing record metadata")
	}
	initial := body(t, dir)
	current, e := s.Update(p.ID, p.Revision, draft(), RetainAuth())
	if e != nil || current != p || !bytes.Equal(initial, body(t, dir)) {
		t.Fatal("no-op mutated catalog", e)
	}
	d := draft()
	d.Name = "New name"
	d.Host = "[2001:db8::1]"
	d.Port = 8443
	d.Protocol = HTTPS
	next, e := s.Update(p.ID, p.Revision, d, ClearAuth())
	if e != nil || next.ID != p.ID || next.Revision != 2 || next.Host != "2001:db8::1" || next.CreatedAt != p.CreatedAt {
		t.Fatal(next, e)
	}
	updated := body(t, dir)
	stale, e := s.Update(p.ID, p.Revision, draft(), RetainAuth())
	if !errors.Is(e, ErrStale) || stale != next || !bytes.Equal(updated, body(t, dir)) {
		t.Fatal("stale update mutated state", e)
	}
	if e = s.Close(); e != nil {
		t.Fatal(e)
	}
	again, e := Open(dir, nil)
	if e != nil {
		t.Fatal(e)
	}
	defer again.Close()
	if p, e := again.Get(next.ID); e != nil || p != next {
		t.Fatal(p, e)
	}
	if _, e = again.Get(strings.Repeat("f", 32)); !errors.Is(e, ErrNotFound) {
		t.Fatal(e)
	}
	again.Close()
	if _, e = again.List(); !errors.Is(e, ErrClosed) {
		t.Fatal(e)
	}
}
func TestCredentialPolicyAndEncryption(t *testing.T) {
	noKey, dir := openFresh(t, nil)
	initial := body(t, dir)
	if _, e := noKey.Create(draft(), SetAuth(userFixture, passFixture)); !errors.Is(e, ErrKeyRequired) || !bytes.Equal(initial, body(t, dir)) {
		t.Fatal("credential write without key", e)
	}
	noKey.Close()
	if _, e := Open(dir, []byte("weak")); !errors.Is(e, ErrInvalid) {
		t.Fatal("accepted weak key")
	}
	if _, e := Open(dir, make([]byte, 32)); !errors.Is(e, ErrInvalid) {
		t.Fatal("accepted zero key")
	}
	k := bytes.Clone(key)
	s, e := Open(dir, k)
	if e != nil {
		t.Fatal(e)
	}
	clear(k)
	defer s.Close()
	p, e := s.Create(draft(), SetAuth(userFixture, passFixture))
	if e != nil || !p.Authenticated {
		t.Fatal(p, e)
	}
	projection, e := json.Marshal(p)
	if e != nil {
		t.Fatal(e)
	}
	raw := body(t, dir)
	for _, b := range [][]byte{projection, raw, []byte(fmt.Sprintf("%+v %#v", SetAuth(userFixture, passFixture), SetAuth(userFixture, passFixture)))} {
		if bytes.Contains(b, []byte(userFixture)) || bytes.Contains(b, []byte(passFixture)) {
			t.Fatal("plaintext credential escaped")
		}
	}
	if bytes.Contains(projection, []byte("sealed")) || bytes.Contains(projection, []byte("username")) || bytes.Contains(projection, []byte("password")) {
		t.Fatal("unsafe projection")
	}
	change := draft()
	change.Name = "Updated metadata"
	next, e := s.Update(p.ID, p.Revision, change, RetainAuth())
	if e != nil || !next.Authenticated || next.Revision != 2 {
		t.Fatal(next, e)
	}
	oldSnapshot, _ := decodeSnapshot(raw)
	updatedSnapshot, _ := decodeSnapshot(body(t, dir))
	if !bytes.Equal(oldSnapshot.Records[0].Sealed, updatedSnapshot.Records[0].Sealed) {
		t.Fatal("metadata edit changed ciphertext")
	}
	change.Host = "other.example.invalid"
	if out, e := s.Update(p.ID, next.Revision, change, RetainAuth()); !errors.Is(e, ErrAuthAction) || out != next {
		t.Fatal("credentials followed endpoint without explicit permission", e)
	}
	changed, e := s.Update(p.ID, next.Revision, change, SetAuth(userFixture, passFixture))
	if e != nil || !changed.Authenticated || changed.Revision != 3 {
		t.Fatal(changed, e)
	}
	moved, _ := decodeSnapshot(body(t, dir))
	if bytes.Equal(updatedSnapshot.Records[0].Sealed, moved.Records[0].Sealed) {
		t.Fatal("ciphertext reused across endpoint")
	}
	if e = s.Close(); e != nil {
		t.Fatal(e)
	}
	before := body(t, dir)
	if _, e = Open(dir, nil); !errors.Is(e, ErrKeyRequired) || !bytes.Equal(before, body(t, dir)) {
		t.Fatal("authenticated catalog opened without key", e)
	}
	if _, e = Open(dir, bytes.Repeat([]byte{0x19}, 32)); !errors.Is(e, ErrCorrupt) || !bytes.Equal(before, body(t, dir)) {
		t.Fatal("wrong key replaced state", e)
	}
	again, e := Open(dir, key)
	if e != nil {
		t.Fatal(e)
	}
	defer again.Close()
	if got, e := again.Get(p.ID); e != nil || got != changed {
		t.Fatal(got, e)
	}
	change.Host = "third.example.invalid"
	change.Protocol = SOCKS4
	cleared, e := again.Update(p.ID, changed.Revision, change, ClearAuth())
	if e != nil || cleared.Authenticated || cleared.Revision != 4 {
		t.Fatal(cleared, e)
	}
	if bytes.Contains(body(t, dir), []byte("sealed")) {
		t.Fatal("removed secret remains in current file")
	}
	again.Close()
	meta, e := Open(dir, nil)
	if e != nil {
		t.Fatal(e)
	}
	defer meta.Close()
	if got, e := meta.Get(p.ID); e != nil || got != cleared {
		t.Fatal(got, e)
	}
}
func TestFreshNonceAndBinding(t *testing.T) {
	s, dir := openFresh(t, key)
	p, e := s.Create(draft(), SetAuth(userFixture, passFixture))
	if e != nil {
		t.Fatal(e)
	}
	a, _ := decodeSnapshot(body(t, dir))
	if _, e = s.Update(p.ID, 1, draft(), SetAuth(userFixture, passFixture)); e != nil {
		t.Fatal(e)
	}
	b, _ := decodeSnapshot(body(t, dir))
	if bytes.Equal(a.Records[0].Sealed, b.Records[0].Sealed) {
		t.Fatal("nonce was reused")
	}
	if _, e = s.Create(draft(), SetAuth(userFixture, passFixture)); e != nil {
		t.Fatal(e)
	}
	original := body(t, dir)
	s.Close()
	for _, change := range []func(*snapshot){
		func(p *snapshot) { p.Records[0].Sealed, p.Records[1].Sealed = p.Records[1].Sealed, p.Records[0].Sealed },
		func(p *snapshot) { p.Records[0].Host = "other.example.invalid" },
		func(p *snapshot) { p.Records[0].Port = 80 },
		func(p *snapshot) { p.Records[0].Protocol = HTTPS },
		func(p *snapshot) { p.StoreID = strings.Repeat("f", 32) },
		func(p *snapshot) { p.Records[0].Sealed[17] ^= 0x80 },
	} {
		snap, e := decodeSnapshot(original)
		if e != nil {
			t.Fatal(e)
		}
		change(&snap)
		mutated, e := json.Marshal(snap)
		if e != nil {
			t.Fatal(e)
		}
		writeBody(t, dir, mutated)
		if _, e = Open(dir, key); !errors.Is(e, ErrCorrupt) {
			t.Fatal("tampered ciphertext opened", e)
		}
		if !bytes.Equal(mutated, body(t, dir)) {
			t.Fatal("corrupt snapshot changed")
		}
	}
	writeBody(t, dir, original)
	again, e := Open(dir, key)
	if e != nil {
		t.Fatal(e)
	}
	again.Close()
}
func TestValidation(t *testing.T) {
	s, dir := openFresh(t, key)
	before := body(t, dir)
	for _, host := range []string{"", " ", "https://proxy.example.invalid", "user:pass@proxy.example.invalid", "127.0.0.1:80", "[::1]:80", "fe80::1%eth0", "127.0.0.01", "127.1", "0x7f000001", "0x7f.0.0.1", "a..b", "-foo", "abc_underscore", "example.?x", "\nproxy.example.invalid", "K.example.invalid", "[127.0.0.1]", "0.0.0.0", "[::ffff:0.0.0.0]", "ff02::1"} {
		d := draft()
		d.Host = host
		if _, e := s.Create(d, RetainAuth()); !errors.Is(e, ErrInvalid) {
			t.Errorf("accepted invalid host %q", host)
		}
	}
	for _, port := range []int{-1, 0, 65536} {
		d := draft()
		d.Port = port
		if _, e := s.Create(d, RetainAuth()); !errors.Is(e, ErrInvalid) {
			t.Error("accepted invalid port", port)
		}
	}
	for _, protocol := range []Protocol{"", "ftp", "ssh", "socks5h", "https://", "http\n"} {
		d := draft()
		d.Protocol = protocol
		if _, e := s.Create(d, RetainAuth()); !errors.Is(e, ErrInvalid) {
			t.Error("accepted invalid protocol", protocol)
		}
	}
	for _, d := range []Draft{{Name: "", Protocol: HTTP, Host: "host", Port: 1}, {Name: "https://u:p@host", Protocol: HTTP, Host: "host", Port: 1}, {Name: "ok", Remark: "line\ncontrol", Protocol: HTTP, Host: "host", Port: 1}} {
		if _, e := s.Create(d, RetainAuth()); !errors.Is(e, ErrInvalid) {
			t.Fatal("accepted invalid metadata", e)
		}
	}
	for _, proto := range []Protocol{HTTP, HTTPS, SOCKS4, SOCKS5} {
		for _, cred := range []AuthChange{SetAuth("", ""), SetAuth("a\x00", "b"), SetAuth(strings.Repeat("a", 4097), "b")} {
			d := draft()
			d.Protocol = proto
			if _, e := s.Create(d, cred); !errors.Is(e, ErrInvalid) {
				t.Fatal("invalid credential accepted", e)
			}
		}
	}
	d := draft()
	d.Protocol = SOCKS4
	if _, e := s.Create(d, SetAuth("a", "b")); !errors.Is(e, ErrInvalid) {
		t.Fatal("authenticated SOCKS4 accepted", e)
	}
	d.Protocol = SOCKS5
	if _, e := s.Create(d, SetAuth(strings.Repeat("a", 256), "b")); !errors.Is(e, ErrInvalid) {
		t.Fatal("oversize SOCKS5 user accepted", e)
	}
	if !bytes.Equal(before, body(t, dir)) {
		t.Fatal("invalid input changed catalog")
	}
	for _, host := range []string{"localhost", "127.0.0.1", "[::1]", "2001:db8::1", "xn--bcher-kva.example.", "proxy.example.invalid"} {
		d := draft()
		d.Host = host
		if _, e := s.Create(d, RetainAuth()); e != nil {
			t.Fatalf("valid synthetic host %q rejected: %v", host, e)
		}
	}
}
func TestAtomicityAndConcurrentRevisions(t *testing.T) {
	s, dir := openFresh(t, nil)
	p, e := s.Create(draft(), RetainAuth())
	if e != nil {
		t.Fatal(e)
	}
	if _, e = Open(dir, nil); !errors.Is(e, ErrLocked) {
		t.Fatal("duplicate writer allowed", e)
	}
	snapshot := body(t, dir)
	d := draft()
	d.Name = "Candidate"
	rename := s.rename
	s.rename = func(*os.Root, string, string) error { return errors.New("synthetic rename failed") }
	out, e := s.Update(p.ID, p.Revision, d, RetainAuth())
	if !errors.Is(e, ErrIO) || out != p || !bytes.Equal(snapshot, body(t, dir)) {
		t.Fatal("failed replacement changed record", e)
	}
	if _, e = os.Stat(filepath.Join(dir, stageName)); !errors.Is(e, os.ErrNotExist) {
		t.Fatal("unpublished stage left", e)
	}
	s.rename = rename
	syncRoot := s.sync
	s.sync = func(*os.Root) error { return errors.New("synthetic fsync failed") }
	out, e = s.Update(p.ID, p.Revision, d, RetainAuth())
	if !errors.Is(e, ErrDurability) || out.Revision != 2 || out.Name != "Candidate" {
		t.Fatal("uncertain durability hid publication", e)
	}
	if current, e := s.Get(p.ID); e != nil || current != out {
		t.Fatal("publication not visible", e)
	}
	s.sync = syncRoot
	var wg sync.WaitGroup
	results := make(chan error, 2)
	for _, name := range []string{"One", "Two"} {
		wg.Add(1)
		go func(name string) {
			defer wg.Done()
			d := draft()
			d.Name = name
			_, e := s.Update(p.ID, out.Revision, d, RetainAuth())
			results <- e
		}(name)
	}
	wg.Wait()
	close(results)
	success, stale := 0, 0
	for e := range results {
		if e == nil {
			success++
		} else if errors.Is(e, ErrStale) {
			stale++
		} else {
			t.Fatal(e)
		}
	}
	if success != 1 || stale != 1 {
		t.Fatal("optimistic concurrency not serialized", success, stale)
	}
}
func TestUnknownCorruptAndInterruptedStore(t *testing.T) {
	parent := t.TempDir()
	legacy := filepath.Join(parent, "legacy-fixture")
	if e := os.Mkdir(legacy, 0700); e != nil {
		t.Fatal(e)
	}
	marker := filepath.Join(legacy, "proxies.json")
	if e := os.WriteFile(marker, []byte("synthetic legacy"), 0600); e != nil {
		t.Fatal(e)
	}
	if _, e := Open(legacy, nil); !errors.Is(e, ErrCorrupt) {
		t.Fatal("opened unidentified legacy directory", e)
	}
	entries, e := os.ReadDir(legacy)
	if e != nil || len(entries) != 1 {
		t.Fatal("touched legacy directory", e)
	}
	s, dir := openFresh(t, nil)
	original := body(t, dir)
	s.Close()
	stage := filepath.Join(dir, stageName)
	if e = os.WriteFile(stage, []byte("synthetic abandoned stage"), 0600); e != nil {
		t.Fatal(e)
	}
	corrupt := append(bytes.Clone(original), []byte("garbage")...)
	writeBody(t, dir, corrupt)
	if _, e = Open(dir, nil); !errors.Is(e, ErrCorrupt) {
		t.Fatal("corrupt primary accepted", e)
	}
	if !bytes.Equal(body(t, dir), corrupt) {
		t.Fatal("primary altered")
	}
	if b, e := os.ReadFile(stage); e != nil || string(b) != "synthetic abandoned stage" {
		t.Fatal("stage lost after corrupt primary", e)
	}
	writeBody(t, dir, original)
	reopened, e := Open(dir, nil)
	if e != nil {
		t.Fatal(e)
	}
	reopened.Close()
	if _, e = os.Stat(stage); !errors.Is(e, os.ErrNotExist) {
		t.Fatal("interrupted stage retained", e)
	}
	for _, bad := range [][]byte{
		append(bytes.Clone(original), '\n'),
		bytes.Replace(original, []byte(`"schema":1`), []byte(`"schema":1,"schema":1`), 1),
		bytes.Replace(original, []byte(`"records":[]`), []byte(`"records":null`), 1),
		bytes.Replace(original, []byte(`"schema":1`), []byte(`"Schema":1`), 1),
	} {
		writeBody(t, dir, bad)
		if _, e = Open(dir, nil); !errors.Is(e, ErrCorrupt) {
			t.Fatal("noncanonical state accepted", e)
		}
		if !bytes.Equal(bad, body(t, dir)) {
			t.Fatal("state altered")
		}
	}
}

func TestBoundedSnapshotRows(t *testing.T) {
	b := []byte(`{"schema":1,"storeId":"` + strings.Repeat("0", 32) + `","records":[` + strings.Repeat("{},", maxRecords) + `{}]}`)
	if _, e := decodeSnapshot(b); !errors.Is(e, ErrCorrupt) {
		t.Fatal("record cap not enforced before decode", e)
	}
}

func TestFirstCatalogParentSyncBeforeInitializationAndOnEmptyRetry(t *testing.T) {
	parent := t.TempDir()
	dir := filepath.Join(parent, "new-preview-proxies")
	calls := 0
	checkEmpty := func(r *os.Root) error {
		calls++
		sub, e := r.OpenRoot("new-preview-proxies")
		if e != nil {
			return e
		}
		defer sub.Close()
		empty, e := inspectDir(sub)
		if e != nil {
			return e
		}
		if !empty {
			t.Fatal("catalog files existed before parent sync")
		}
		return nil
	}
	s, e := openWithParentSync(dir, nil, func(r *os.Root) error {
		if e := checkEmpty(r); e != nil {
			return e
		}
		return errors.New("synthetic parent flush failure")
	})
	if s != nil || !errors.Is(e, ErrIO) || calls != 1 {
		t.Fatal(s, e, calls)
	}
	entries, e := os.ReadDir(dir)
	if e != nil || len(entries) != 0 {
		t.Fatal("failed parent sync initialized catalog", entries, e)
	}
	s, e = openWithParentSync(dir, nil, func(r *os.Root) error {
		if e := checkEmpty(r); e != nil {
			return e
		}
		return syncRoot(r)
	})
	if e != nil || calls != 2 {
		t.Fatal(e, calls)
	}
	if _, e = s.Create(draft(), RetainAuth()); e != nil {
		t.Fatal(e)
	}
	s.Close()
	// An already-identified valid catalog does not need a first-create sync.
	s, e = openWithParentSync(dir, nil, func(*os.Root) error { t.Fatal("existing catalog unexpectedly executed first-create sync"); return nil })
	if e != nil {
		t.Fatal(e)
	}
	defer s.Close()
}
func TestForeignCanonicalStoreIDNotAdoptedByOpenHandle(t *testing.T) {
	s, dir := openFresh(t, nil)
	first, e := s.Create(draft(), RetainAuth())
	if e != nil {
		t.Fatal(e)
	}
	foreign, foreignDir := openFresh(t, nil)
	d := draft()
	d.Name = "Foreign synthetic"
	if _, e = foreign.Create(d, RetainAuth()); e != nil {
		t.Fatal(e)
	}
	changed := body(t, foreignDir)
	writeBody(t, dir, changed)
	if _, e = s.List(); !errors.Is(e, ErrCorrupt) {
		t.Fatal("adopted foreign catalog", e)
	}
	if _, e = s.Get(first.ID); !errors.Is(e, ErrCorrupt) {
		t.Fatal(e)
	}
	if _, e = s.Create(draft(), RetainAuth()); !errors.Is(e, ErrCorrupt) {
		t.Fatal("mutated foreign catalog", e)
	}
	if !bytes.Equal(body(t, dir), changed) || !bytes.Equal(body(t, foreignDir), changed) {
		t.Fatal("foreign content changed")
	}
}
func TestPriorSnapshotProofRejectsEditAndSameBytesReplacement(t *testing.T) {
	for _, replaceInode := range []bool{false, true} {
		t.Run(fmt.Sprint(replaceInode), func(t *testing.T) {
			s, dir := openFresh(t, nil)
			original, e := s.Create(draft(), RetainAuth())
			if e != nil {
				t.Fatal(e)
			}
			p, proof, e := s.read()
			if e != nil {
				t.Fatal(e)
			}
			primary := filepath.Join(dir, stateName)
			external := body(t, dir)
			if replaceInode {
				detached := filepath.Join(filepath.Dir(dir), "detached-primary")
				if e = os.Rename(primary, detached); e != nil {
					t.Fatal(e)
				}
				writeBody(t, dir, external)
			} else {
				changed := p
				changed.Records = append([]stored(nil), p.Records...)
				changed.Records[0].Name = "Externally changed"
				changed.Records[0].Revision++
				external, e = json.Marshal(changed)
				if e != nil {
					t.Fatal(e)
				}
				writeBody(t, dir, external)
			}
			p.Records[0].Name = "Stale local candidate"
			p.Records[0].Revision = original.Revision + 1
			ok, e := s.write(p, &proof)
			if ok || !errors.Is(e, ErrCorrupt) {
				t.Fatal("prior proof mismatch accepted", ok, e)
			}
			if !bytes.Equal(body(t, dir), external) {
				t.Fatal("changed primary overwritten")
			}
			if _, e = os.Stat(filepath.Join(dir, stageName)); !errors.Is(e, os.ErrNotExist) {
				t.Fatal("own failed stage retained", e)
			}
		})
	}
}
func TestStagingTamperAndSubstitutedStageArePreserved(t *testing.T) {
	s, dir := openFresh(t, nil)
	main := body(t, dir)
	stage := filepath.Join(dir, stageName)
	if e := os.WriteFile(stage, []byte("first"), 0600); e != nil {
		t.Fatal(e)
	}
	identity, e := os.Lstat(stage)
	if e != nil {
		t.Fatal(e)
	}
	if e = os.WriteFile(stage, []byte("other"), 0600); e != nil {
		t.Fatal(e)
	}
	if e = s.verifyStage(identity, []byte("first")); !errors.Is(e, ErrCorrupt) {
		t.Fatal("same-size edit accepted", e)
	}
	detached := filepath.Join(filepath.Dir(dir), "detached-stage")
	if e = os.Rename(stage, detached); e != nil {
		t.Fatal(e)
	}
	if e = os.WriteFile(stage, []byte("first"), 0600); e != nil {
		t.Fatal(e)
	}
	if e = s.verifyStage(identity, []byte("first")); !errors.Is(e, ErrCorrupt) {
		t.Fatal("identity-swapped stage accepted", e)
	}
	if e = s.removeStageIfMatching(identity); !errors.Is(e, ErrCorrupt) {
		t.Fatal("identity-swapped stage erased", e)
	}
	if b, e := os.ReadFile(stage); e != nil || string(b) != "first" {
		t.Fatal(b, e)
	}
	if b, e := os.ReadFile(detached); e != nil || string(b) != "other" {
		t.Fatal(b, e)
	}
	if !bytes.Equal(main, body(t, dir)) {
		t.Fatal("main state changed")
	}
}

func TestPendingCleanupRequiresSamePrimaryProof(t *testing.T) {
	s, dir := openFresh(t, nil)
	if _, e := s.Create(draft(), RetainAuth()); e != nil {
		t.Fatal(e)
	}
	p, proof, e := s.read()
	if e != nil {
		t.Fatal(e)
	}
	pending := filepath.Join(dir, stageName)
	if e = os.WriteFile(pending, []byte("synthetic interrupted stage"), 0600); e != nil {
		t.Fatal(e)
	}
	p.Records[0].Name = "External edit"
	p.Records[0].Revision++
	changed, e := json.Marshal(p)
	if e != nil {
		t.Fatal(e)
	}
	writeBody(t, dir, changed)
	if e = s.removePending(proof); !errors.Is(e, ErrCorrupt) {
		t.Fatal("stage cleanup accepted changed primary", e)
	}
	if b, e := os.ReadFile(pending); e != nil || string(b) != "synthetic interrupted stage" {
		t.Fatal(b, e)
	}
	if !bytes.Equal(body(t, dir), changed) {
		t.Fatal("changed primary overwritten")
	}
}
func TestVisiblePrimaryChangeAfterRenameIsUncertain(t *testing.T) {
	s, dir := openFresh(t, nil)
	row, e := s.Create(draft(), RetainAuth())
	if e != nil {
		t.Fatal(e)
	}
	s.sync = func(r *os.Root) error {
		if e := syncRoot(r); e != nil {
			return e
		}
		p, e := decodeSnapshot(body(t, dir))
		if e != nil {
			return e
		}
		p.Records[0].Name = "External edit after publication"
		p.Records[0].Revision++
		b, e := json.Marshal(p)
		if e != nil {
			return e
		}
		writeBody(t, dir, b)
		return nil
	}
	d := draft()
	d.Name = "Own candidate"
	receipt, e := s.Update(row.ID, row.Revision, d, RetainAuth())
	if !errors.Is(e, ErrDurability) || receipt.Name != d.Name || receipt.Revision != row.Revision+1 {
		t.Fatal(receipt, e)
	}
	got, e := s.Get(row.ID)
	if e != nil || got.Name != "External edit after publication" || got.Revision != row.Revision+2 {
		t.Fatal(got, e)
	}
}
