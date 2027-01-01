package profiles

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
)

const fixture = "{\"format\":\"openbrowser-profiles\",\"version\":1,\"profiles\":[{\"id\":\"chrome-1\",\"name\":\"蓝色测试\",\"engine\":\"chromium\",\"cookies\":\"sample-private-token\",\"extensionData\":{\"futureValue\":900719925474099301}},{\"name\":\"Firefox\",\"id\":\"firefox_1\",\"engine\":\"firefox\",\"userAgent\":\"stable-test-UA\"}]}"

func testKey() []byte { return bytes.Repeat([]byte{0x97}, 32) }
func fileWith(t *testing.T, s string) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "profiles.json")
	if err := os.WriteFile(p, []byte(s), 0600); err != nil {
		t.Fatal(err)
	}
	return p
}
func readFile(t *testing.T, p string) []byte {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return b
}
func TestArchiveRoundTrip(t *testing.T) {
	src := fileWith(t, "\xef\xbb\xbf   "+fixture+"\n")
	want := readFile(t, src)
	target := filepath.Join(t.TempDir(), "workspace")
	sum, e := ImportLegacyExport(context.Background(), src, target, testKey())
	if e != nil || sum.Count != 2 {
		t.Fatalf("%v %v", sum, e)
	}
	original, e := ReadOriginal(target, testKey())
	if e != nil || !bytes.Equal(original, want) || !bytes.Equal(want, readFile(t, src)) {
		t.Fatal("source not preserved", e)
	}
	got, e := ReadImported(target, testKey())
	if e != nil || len(got) != 2 || got[0].Name != "蓝色测试" || got[1].Engine != "firefox" || !bytes.Contains(got[0].Raw, []byte("900719925474099301")) || !bytes.Contains(got[1].Raw, []byte("stable-test-UA")) {
		t.Fatal("record mismatch", e)
	}
	presentation, e := json.Marshal(got)
	if e != nil || bytes.Contains(presentation, []byte("sample-private-token")) {
		t.Fatal("raw leaked", e)
	}
	for _, name := range []string{archiveName, backupName} {
		p := filepath.Join(target, name)
		b := readFile(t, p)
		if bytes.Contains(b, []byte("sample-private-token")) || bytes.Contains(b, []byte("stable-test-UA")) {
			t.Fatal("secret stored as plaintext")
		}
		st, e := os.Stat(p)
		if e != nil {
			t.Fatal(e)
		}
		if runtime.GOOS != "windows" && st.Mode().Perm()&0077 != 0 {
			t.Fatalf("unsafe file mode %v", st.Mode())
		}
	}
	a0 := readFile(t, filepath.Join(target, archiveName))
	b0 := readFile(t, filepath.Join(target, backupName))
	if _, e = ImportLegacyExport(context.Background(), src, target, testKey()); !errors.Is(e, ErrDestinationExists) {
		t.Fatal(e)
	}
	if !bytes.Equal(a0, readFile(t, filepath.Join(target, archiveName))) || !bytes.Equal(b0, readFile(t, filepath.Join(target, backupName))) {
		t.Fatal("existing material overwritten")
	}
}
func TestRecoveryFromCommittedBackupOnly(t *testing.T) {
	ctx := context.Background()
	src := fileWith(t, fixture)
	dest := t.TempDir()
	a, e := newAEAD(testKey())
	if e != nil {
		t.Fatal(e)
	}
	if e = publish(ctx, filepath.Join(dest, backupName), seal(a, backupName, []byte(fixture))); e != nil {
		t.Fatal(e)
	}
	if _, e = ImportLegacyExport(ctx, fileWith(t, fixture+"\n"), dest, testKey()); !errors.Is(e, ErrBackupMismatch) {
		t.Fatal(e)
	}
	if _, e = ImportLegacyExport(ctx, src, dest, testKey()); e != nil {
		t.Fatal(e)
	}
}
func TestValidationBeforeAnyWrite(t *testing.T) {
	many := strings.Repeat("{},", maxProfiles) + "{}"
	for _, s := range []string{
		`{}`, `{"format":"openbrowser-profiles","version":1,"profiles":null}`, strings.Replace(fixture, "chrome-1", "../chrome", -1),
		strings.Replace(fixture, "firefox_1", "chrome-1", 1), strings.Replace(fixture, `"version":1`, `"version":2`, 1),
		strings.Replace(fixture, `"id":"chrome-1"`, `"id":"A","id":"B"`, 1),
		strings.Replace(fixture, `"engine":"firefox"`, `"engine":"future"`, 1), fixture + " true",
		strings.Replace(fixture, `"version":1`, `"version":1,"version":1`, 1),
		`{"format":"openbrowser-profiles","version":1,"profiles":[` + many + `]}`,
	} {
		d := filepath.Join(t.TempDir(), "new")
		if _, err := ImportLegacyExport(context.Background(), fileWith(t, s), d, testKey()); !errors.Is(err, ErrInvalidExchange) {
			t.Fatalf("accepted invalid exchange: %v", err)
		}
		if _, err := os.Stat(d); !errors.Is(err, os.ErrNotExist) {
			t.Fatal("touched destination before validation")
		}
	}
}
func TestSizeLimitsAndCancellation(t *testing.T) {
	d := t.TempDir()
	p := fileWith(t, "")
	if err := os.Truncate(p, maxBytes+1); err != nil {
		t.Fatal(err)
	}
	if _, e := ImportLegacyExport(context.Background(), p, d, testKey()); e == nil {
		t.Fatal("accepted oversized file")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, e := ImportLegacyExport(ctx, fileWith(t, fixture), d, testKey()); !errors.Is(e, context.Canceled) {
		t.Fatal(e)
	}
	if _, e := ImportLegacyExport(context.Background(), fileWith(t, fixture), d, nil); e == nil {
		t.Fatal("accepted missing encryption key")
	}
}
func TestConcurrentNoOverwrite(t *testing.T) {
	src := fileWith(t, fixture)
	dst := t.TempDir()
	errs := make(chan error, 12)
	var wg sync.WaitGroup
	for i := 0; i < 12; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, e := ImportLegacyExport(context.Background(), src, dst, testKey())
			errs <- e
		}()
	}
	wg.Wait()
	close(errs)
	n := 0
	for e := range errs {
		if e == nil {
			n++
		} else if !errors.Is(e, ErrDestinationExists) {
			t.Fatal(e)
		}
	}
	if n != 1 {
		t.Fatalf("%d migrations won", n)
	}
}
func TestAuthenticationAndRoleSeparation(t *testing.T) {
	src := fileWith(t, fixture)
	dir := t.TempDir()
	if _, e := ImportLegacyExport(context.Background(), src, dir, testKey()); e != nil {
		t.Fatal(e)
	}
	if _, e := ReadImported(dir, bytes.Repeat([]byte{1}, 32)); e == nil {
		t.Fatal("accepted unrelated key")
	}
	p := filepath.Join(dir, archiveName)
	changed := readFile(t, p)
	changed[len(changed)-1] ^= 1
	if e := os.WriteFile(p, changed, 0600); e != nil {
		t.Fatal(e)
	}
	if _, e := ReadImported(dir, testKey()); e == nil {
		t.Fatal("accepted damaged archive")
	}
	if e := os.WriteFile(p, readFile(t, filepath.Join(dir, backupName)), 0600); e != nil {
		t.Fatal(e)
	}
	if _, e := ReadImported(dir, testKey()); e == nil {
		t.Fatal("accepted original backup as archive")
	}
}

func TestExactly200RecordsAndOneOver(t *testing.T) {
	makeDoc := func(n int) string {
		rows := make([]string, n)
		for i := range rows {
			rows[i] = fmt.Sprintf(`{"id":"p%d","name":"%d"}`, i, i)
		}
		return `{"profiles":[` + strings.Join(rows, ",") + `],"format":"openbrowser-profiles","version":1}`
	}
	rows, e := parseExchange([]byte(makeDoc(200)))
	if e != nil || len(rows) != 200 {
		t.Fatal(len(rows), e)
	}
	rows, e = parseExchange([]byte(makeDoc(201)))
	if !errors.Is(e, ErrInvalidExchange) || rows != nil {
		t.Fatal("accepted 201 rows", e)
	}
}
func TestRejectSourceOrDestinationSymlink(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("creating a Windows symlink is privilege-dependent")
	}
	ctx := context.Background()
	src := fileWith(t, fixture)
	parent := t.TempDir()
	realDest := filepath.Join(parent, "real")
	if e := os.Mkdir(realDest, 0700); e != nil {
		t.Fatal(e)
	}
	symlink := filepath.Join(parent, "source-link")
	if e := os.Symlink(src, symlink); e != nil {
		t.Fatal(e)
	}
	if _, e := ImportLegacyExport(ctx, symlink, realDest, testKey()); e == nil {
		t.Fatal("followed source link")
	}
	dstlink := filepath.Join(parent, "dest-link")
	if e := os.Symlink(realDest, dstlink); e != nil {
		t.Fatal(e)
	}
	if _, e := ImportLegacyExport(ctx, src, dstlink, testKey()); e == nil {
		t.Fatal("used symlinked destination")
	}
	entries, e := os.ReadDir(realDest)
	if e != nil || len(entries) != 0 {
		t.Fatalf("unexpected destination writes: %v %v", entries, e)
	}
}
