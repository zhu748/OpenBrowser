//go:build linux && amd64

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

func TestMain(m *testing.M) {
	if processes.RunWatchdogIfRequested() {
		return
	}
	os.Exit(m.Run())
}

type localKernelEntry struct {
	installed kernels.Installed
	exe       string
}

type localKernelStore struct {
	byRef map[kernels.InstallRef]localKernelEntry
}

func (s *localKernelStore) Inspect(ref kernels.InstallRef) (kernels.Installed, error) {
	e, ok := s.byRef[ref]
	if !ok {
		return kernels.Installed{}, kernels.ErrNotFound
	}
	return e.installed, nil
}

func (s *localKernelStore) Verify(_ context.Context, ref kernels.InstallRef) (kernels.Installed, error) {
	return s.Inspect(ref)
}

func (s *localKernelStore) CheckedExecutable(_ context.Context, ref kernels.InstallRef) (string, error) {
	e, ok := s.byRef[ref]
	if !ok {
		return "", kernels.ErrNotFound
	}
	return e.exe, nil
}

func (s *localKernelStore) Install(_ context.Context, _ kernels.Version, _ kernels.Progress) (kernels.Installed, error) {
	return kernels.Installed{}, kernels.ErrNotFound
}

func (s *localKernelStore) InstalledVersions() ([]kernels.Installed, error) {
	out := make([]kernels.Installed, 0, len(s.byRef))
	for _, e := range s.byRef {
		out = append(out, e.installed)
	}
	return out, nil
}

func (s *localKernelStore) InstalledVersionsContext(_ context.Context) ([]kernels.Installed, error) {
	return s.InstalledVersions()
}

func newRealTestApp(t *testing.T, root string, ks *localKernelStore, kernelRoot string) (*App, *profiledb.Store, *processes.Supervisor) {
	t.Helper()
	store, err := profiledb.Open(root)
	if err != nil {
		t.Fatal(err)
	}
	sup, err := processes.New(kernelRoot, store.DataRoot())
	if err != nil {
		_ = store.Close()
		t.Fatal(err)
	}
	a := NewApp(catalogFixture{})
	a.profiles.store = store
	a.tasks.store = ks
	a.processes.manager = sup
	return a, store, sup
}

func closeRealTestApp(a *App, store *profiledb.Store, sup *processes.Supervisor) {
	a.DisablePreviewLocalAPI()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	_ = sup.Shutdown(ctx)
	a.shutdown(ctx)
	_ = store.Close()
}

func localAPIReq(t *testing.T, client *http.Client, addr, token, method, path string, body any) (int, []byte) {
	t.Helper()
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, "http://"+addr+path, reader)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("%s %s failed: %v", method, path, err)
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, data
}

func waitDebugPortApp(t *testing.T, sup *processes.Supervisor, id string) {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for {
		if st, ok := sup.Status(id); ok && st.DebugPort != 0 {
			return
		}
		if time.Now().After(deadline) {
			st, _ := sup.Status(id)
			t.Fatalf("debug port not ready for %s: %+v", id, st)
		}
		time.Sleep(150 * time.Millisecond)
	}
}

func TestRealAppLocalAPIAndRestartPersistence(t *testing.T) {
	if os.Getenv("OPENBROWSER_TEST_REAL_E2E") != "1" {
		t.Skip("set OPENBROWSER_TEST_REAL_E2E=1 to run")
	}
	chrom := os.Getenv("OPENBROWSER_TEST_FP_CHROMIUM")
	camou := os.Getenv("OPENBROWSER_TEST_FP_CAMOUCAT")
	if chrom == "" || camou == "" {
		t.Skip("set both OPENBROWSER_TEST_FP_CHROMIUM and OPENBROWSER_TEST_FP_CAMOUCAT")
	}
	chromDigest := strings.Repeat("1", 64)
	camouDigest := strings.Repeat("2", 64)
	ks := &localKernelStore{byRef: map[kernels.InstallRef]localKernelEntry{
		{Kernel: kernels.FingerprintChromium, SHA256: chromDigest}: {
			installed: kernels.Installed{Ref: kernels.InstallRef{Kernel: kernels.FingerprintChromium, SHA256: chromDigest}, Tag: "158.0.8127.107", Integrity: "verified", PrereleaseKnown: true, Prerelease: false},
			exe:       chrom,
		},
		{Kernel: kernels.Camoucat, SHA256: camouDigest}: {
			installed: kernels.Installed{Ref: kernels.InstallRef{Kernel: kernels.Camoucat, SHA256: camouDigest}, Tag: "v159.0-beta.54", Integrity: "verified", PrereleaseKnown: true, Prerelease: true},
			exe:       camou,
		},
	}}

	type obs struct {
		UA     string `json:"ua"`
		Hash   string `json:"hash"`
		HTTPUA string `json:"-"`
	}
	receipts := make(chan obs, 16)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/receipt" {
			var o obs
			_ = json.NewDecoder(r.Body).Decode(&o)
			o.HTTPUA = r.UserAgent()
			receipts <- o
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = io.WriteString(w, `<!doctype html><title>localapi-ok</title><script>fetch('/receipt',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ua:navigator.userAgent,hash:location.hash})})</script>`)
	}))
	defer srv.Close()

	// Note: supervisor requires executable inside kernelRoot directory.
	cases := []struct {
		name, family, version, digest, exe string
	}{
		{"chromium", "chromium", "158.0.8127.107", chromDigest, chrom},
		{"camoucat", "firefox", "v159.0-beta.54", camouDigest, camou},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			a, store, sup := newRealTestApp(t, root, ks, filepath.Dir(tc.exe))
			created, err := a.CreatePreviewProfile("E2E-"+tc.name, "", tc.family, tc.version, tc.digest)
			if err != nil {
				closeRealTestApp(a, store, sup)
				t.Fatal(err)
			}
			pid := created.Profile.ID
			savedSeed := created.Profile.Fingerprint.Seed
			if _, err := a.SetPreviewProfileRemark(pid, created.Profile.Revision, "persist-note-"+tc.name); err != nil {
				closeRealTestApp(a, store, sup)
				t.Fatal(err)
			}
			pRec, _ := store.GetProfile(pid)
			blank, err := a.SetPreviewProfileOpenBlankPage(pid, pRec.Revision, true)
			if err != nil {
				closeRealTestApp(a, store, sup)
				t.Fatal(err)
			}
			savedIdentity := created.Profile.Fingerprint.Clone()
			savedIdentity.UserAgent = "OpenBrowser-Local-E2E/1.0 (" + tc.name + ")"
			if _, err := a.SetPreviewProfileFingerprint(pid, blank.Profile.Revision, &savedIdentity); err != nil {
				closeRealTestApp(a, store, sup)
				t.Fatal(err)
			}

			enabled, err := a.EnablePreviewLocalAPI()
			if err != nil {
				closeRealTestApp(a, store, sup)
				t.Fatal(err)
			}
			if !enabled.Status.Enabled || enabled.Status.ReadOnly {
				closeRealTestApp(a, store, sup)
				t.Fatalf("unexpected localapi status: %+v", enabled.Status)
			}
			client := &http.Client{Timeout: 65 * time.Second}
			addr, token := enabled.Status.Address, enabled.Token

			code, body := localAPIReq(t, client, addr, token, http.MethodGet, "/preview/v1/status", nil)
			if code != 200 || !strings.Contains(string(body), `"readOnly":false`) {
				closeRealTestApp(a, store, sup)
				t.Fatalf("status check failed: %d %s", code, body)
			}
			code, body = localAPIReq(t, client, addr, token, http.MethodGet, "/preview/v1/profiles", nil)
			if code != 200 || !strings.Contains(string(body), pid) {
				closeRealTestApp(a, store, sup)
				t.Fatalf("profiles check failed: %d %s", code, body)
			}

			// Start via localapi (exercises WriteTimeout fix).
			code, body = localAPIReq(t, client, addr, token, http.MethodPost, "/preview/v1/profiles/"+pid+"/start", nil)
			if code != 204 {
				closeRealTestApp(a, store, sup)
				t.Fatalf("localapi start failed: %d %s", code, body)
			}
			waitDebugPortApp(t, sup, pid)

			code, body = localAPIReq(t, client, addr, token, http.MethodGet, "/preview/v1/processes", nil)
			if code != 200 || !strings.Contains(string(body), `"running"`) {
				closeRealTestApp(a, store, sup)
				t.Fatalf("processes check failed: %d %s", code, body)
			}
			code, body = localAPIReq(t, client, addr, token, http.MethodPost, "/preview/v1/profiles/"+pid+"/tabs", map[string]string{"url": srv.URL + "/page#localapi"})
			if code != 200 {
				closeRealTestApp(a, store, sup)
				t.Fatalf("open tab failed: %d %s", code, body)
			}
			var opened struct {
				ID string `json:"id"`
			}
			_ = json.Unmarshal(body, &opened)
			if opened.ID == "" {
				closeRealTestApp(a, store, sup)
				t.Fatalf("empty tab id: %s", body)
			}
			select {
			case o := <-receipts:
				if o.Hash != "#localapi" || o.UA != savedIdentity.UserAgent || o.HTTPUA != savedIdentity.UserAgent {
					closeRealTestApp(a, store, sup)
					t.Fatalf("loopback tab did not receive saved UA and fragment: %+v", o)
				}
				t.Logf("%s localapi tab ok: hash=%s ua=%s", tc.name, o.Hash, o.UA)
			case <-time.After(25 * time.Second):
				closeRealTestApp(a, store, sup)
				t.Fatal("no loopback receipt from localapi opened tab")
			}

			// Cookies PUT/GET through localapi.
			expires := float64(time.Now().Add(48 * time.Hour).Unix())
			cookieReq := map[string]any{"cookies": []map[string]any{
				{"name": "api_ck", "value": "val_" + tc.name, "domain": "example.test", "path": "/", "expires": expires, "httpOnly": true, "sameSite": "Lax"},
			}}
			code, body = localAPIReq(t, client, addr, token, http.MethodPut, "/preview/v1/profiles/"+pid+"/cookies", cookieReq)
			if code != 204 {
				closeRealTestApp(a, store, sup)
				t.Fatalf("cookies PUT failed: %d %s", code, body)
			}
			code, body = localAPIReq(t, client, addr, token, http.MethodGet, "/preview/v1/profiles/"+pid+"/cookies", nil)
			if code != 200 || !strings.Contains(string(body), "val_"+tc.name) {
				closeRealTestApp(a, store, sup)
				t.Fatalf("cookies GET failed: %d %s", code, body)
			}

			code, body = localAPIReq(t, client, addr, token, http.MethodPost, "/preview/v1/profiles/"+pid+"/tabs/close", map[string]string{"target": opened.ID})
			if code != 204 {
				closeRealTestApp(a, store, sup)
				t.Fatalf("tab close failed: %d %s", code, body)
			}
			code, body = localAPIReq(t, client, addr, token, http.MethodPost, "/preview/v1/profiles/"+pid+"/stop", nil)
			if code != 204 {
				status, _ := sup.Status(pid)
				closeRealTestApp(a, store, sup)
				t.Fatalf("localapi stop failed: %d %s (supervisor: %+v)", code, body, status)
			}
			// Simulate full app restart: close localapi, supervisor, App, and profiledb, then reopen.
			closeRealTestApp(a, store, sup)

			a2, store2, sup2 := newRealTestApp(t, root, ks, filepath.Dir(tc.exe))
			defer closeRealTestApp(a2, store2, sup2)
			reopened, err := store2.GetProfile(pid)
			if err != nil {
				t.Fatalf("reopen profile failed: %v", err)
			}
			if reopened.Fingerprint == nil || !reopened.Fingerprint.SameIdentity(savedIdentity) || reopened.Remark != "persist-note-"+tc.name || !bool(reopened.OpenBlankPage) {
				t.Fatalf("state drifted across app restart: %+v", reopened)
			}
			if _, err := a2.StartPreviewProfile(pid, reopened.Revision); err != nil {
				t.Fatal(err)
			}
			waitDebugPortApp(t, sup2, pid)
			if _, err := a2.OpenPreviewProfileTab(pid, srv.URL+"/page#reopened"); err != nil {
				t.Fatal(err)
			}
			select {
			case o := <-receipts:
				if o.Hash != "#reopened" || o.UA != savedIdentity.UserAgent || o.HTTPUA != savedIdentity.UserAgent {
					t.Fatalf("loopback tab after restart did not receive saved UA: %+v", o)
				}
			case <-time.After(12 * time.Second):
				t.Fatal("no loopback receipt after restart")
			}
			if err := a2.StopPreviewProfile(pid); err != nil {
				t.Fatal(err)
			}
			t.Logf("%s full app restart persistence verified: seed=%d UA=%q", tc.name, savedSeed, savedIdentity.UserAgent)
		})
	}
}

func TestRealKernelVersionUpgradeAndRollback(t *testing.T) {
	if os.Getenv("OPENBROWSER_TEST_REAL_E2E") != "1" {
		t.Skip("set OPENBROWSER_TEST_REAL_E2E=1 to run")
	}
	chromOld := os.Getenv("OPENBROWSER_TEST_FP_CHROMIUM_OLD")
	chromNew := os.Getenv("OPENBROWSER_TEST_FP_CHROMIUM")
	camouOld := os.Getenv("OPENBROWSER_TEST_FP_CAMOUCAT_OLD")
	camouNew := os.Getenv("OPENBROWSER_TEST_FP_CAMOUCAT")
	if chromOld == "" || chromNew == "" || camouOld == "" || camouNew == "" {
		t.Skip("set OLD and new binary env vars for both kernels")
	}

	type pair struct {
		name, family, oldTag, newTag, oldExe, newExe, oldMajor, newMajor string
		kernel                                                           kernels.KernelID
		prerelease                                                       bool
	}
	pairs := []pair{
		{"chromium", "chromium", "150.0.7871.186", "158.0.8127.107", chromOld, chromNew, "150.", "158.", kernels.FingerprintChromium, false},
		{"camoucat", "firefox", "v159.0-beta.48", "v159.0-beta.54", camouOld, camouNew, "159.", "159.", kernels.Camoucat, true},
	}

	// Avoid canvas.getImageData here because Chromium 150.0.7871.186 has a documented upstream hang under default canvas spoofing.
	type probeObs struct {
		UA       string `json:"ua"`
		Language string `json:"language"`
		Platform string `json:"platform"`
		Timezone string `json:"timezone"`
	}
	receipts := make(chan probeObs, 16)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/probe" {
			var o probeObs
			_ = json.NewDecoder(r.Body).Decode(&o)
			receipts <- o
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = io.WriteString(w, `<!doctype html><title>ver</title><script>fetch('/probe',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ua:navigator.userAgent,language:navigator.language,platform:navigator.platform,timezone:Intl.DateTimeFormat().resolvedOptions().timeZone})})</script>`)
	}))
	defer srv.Close()

	for _, pr := range pairs {
		t.Run(pr.name, func(t *testing.T) {
			oldDigest := strings.Repeat("a", 64)
			newDigest := strings.Repeat("b", 64)
			ks := &localKernelStore{byRef: map[kernels.InstallRef]localKernelEntry{
				{Kernel: pr.kernel, SHA256: oldDigest}: {
					installed: kernels.Installed{Ref: kernels.InstallRef{Kernel: pr.kernel, SHA256: oldDigest}, Tag: pr.oldTag, Integrity: "verified", PrereleaseKnown: true, Prerelease: pr.prerelease},
					exe:       pr.oldExe,
				},
				{Kernel: pr.kernel, SHA256: newDigest}: {
					installed: kernels.Installed{Ref: kernels.InstallRef{Kernel: pr.kernel, SHA256: newDigest}, Tag: pr.newTag, Integrity: "verified", PrereleaseKnown: true, Prerelease: pr.prerelease},
					exe:       pr.newExe,
				},
			}}
			root := t.TempDir()
			// Kernel root must cover both extracted siblings (/home/antigravity/.cache/openbrowser-test-kernels).
			kernelRoot := filepath.Dir(filepath.Dir(pr.oldExe))
			a, store, sup := newRealTestApp(t, root, ks, kernelRoot)
			defer closeRealTestApp(a, store, sup)

			created, err := a.CreatePreviewProfile("Ver-"+pr.name, "", pr.family, pr.oldTag, oldDigest)
			if err != nil {
				t.Fatal(err)
			}
			pid := created.Profile.ID
			origSeed := created.Profile.Fingerprint.Seed
			origLang := created.Profile.Fingerprint.Language
			origTZ := created.Profile.Fingerprint.Timezone
			pRec, _ := store.GetProfile(pid)
			if _, err := a.SetPreviewProfileOpenBlankPage(pid, pRec.Revision, true); err != nil {
				t.Fatal(err)
			}

			runAndCheck := func(label, wantMajor string, writeCookie bool) {
				t.Helper()
				cur, err := store.GetProfile(pid)
				if err != nil {
					t.Fatal(err)
				}
				if cur.Fingerprint == nil || cur.Fingerprint.Seed != origSeed || cur.Fingerprint.Language != origLang || cur.Fingerprint.Timezone != origTZ {
					t.Fatalf("%s: stored fingerprint drifted: %+v", label, cur.Fingerprint)
				}
				if _, err := a.StartPreviewProfile(pid, cur.Revision); err != nil {
					t.Fatalf("%s: start failed: %v", label, err)
				}
				waitDebugPortApp(t, sup, pid)
				ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
				defer cancel()
				if _, err := sup.OpenTab(ctx, pid, srv.URL+"/"+label); err != nil {
					t.Fatalf("%s: open tab failed: %v", label, err)
				}
				select {
				case o := <-receipts:
					if !strings.Contains(o.UA, wantMajor) {
						t.Fatalf("%s: expected UA major %q, got %q", label, wantMajor, o.UA)
					}
					if o.Language != origLang || o.Timezone != origTZ {
						t.Fatalf("%s: identity mismatch lang=%q/%q tz=%q/%q", label, o.Language, origLang, o.Timezone, origTZ)
					}
					t.Logf("%s verified: ua=%s lang=%s tz=%s", label, o.UA, o.Language, o.Timezone)
				case <-time.After(25 * time.Second):
					t.Fatalf("%s: no probe receipt", label)
				}
				if writeCookie {
					exp := float64(time.Now().Add(72 * time.Hour).Unix())
					if err := sup.ImportCookies(ctx, pid, []processes.Cookie{{Name: "ver_ck", Value: "survive_ver", Domain: "example.test", Path: "/", Expires: exp}}); err != nil {
						t.Fatalf("%s: write cookie failed: %v", label, err)
					}
					time.Sleep(1000 * time.Millisecond)
				} else {
					cks, err := sup.ExportCookies(ctx, pid)
					if err != nil {
						t.Fatalf("%s: export cookies failed: %v", label, err)
					}
					found := false
					for _, c := range cks {
						if c.Name == "ver_ck" && c.Value == "survive_ver" {
							found = true
						}
					}
					if !found {
						t.Fatalf("%s: cookie missing across version transition: %+v", label, cks)
					}
					t.Logf("%s cookie survived transition!", label)
				}
				if err := a.StopPreviewProfile(pid); err != nil {
					t.Fatalf("%s: stop failed: %v", label, err)
				}
			}

			// Step 1: Boot older version & write cookie.
			runAndCheck("old-initial", pr.oldMajor, true)

			// Step 2: Explicit backup & upgrade to newer version.
			cur, _ := store.GetProfile(pid)
			backupReceipt, err := a.CreatePreviewProfileBackup(pid, cur.Revision)
			if err != nil {
				t.Fatalf("backup failed: %v", err)
			}
			upReceipt, err := a.UpdatePreviewProfileKernel(pid, cur.Revision, string(pr.kernel), newDigest, pr.prerelease)
			if err != nil {
				t.Fatalf("upgrade failed: %v", err)
			}
			if upReceipt.After.Version != pr.newTag || upReceipt.After.KernelDigest != newDigest {
				t.Fatalf("unexpected upgrade receipt: %+v", upReceipt)
			}
			runAndCheck("new-upgraded", pr.newMajor, false)

			// Step 3: Stage & apply rollback to older backup/version.
			cur, _ = store.GetProfile(pid)
			stage, err := a.StagePreviewProfileRollback(pid, cur.Revision, backupReceipt.Backup.ID, string(pr.kernel), oldDigest, pr.prerelease)
			if err != nil {
				t.Fatalf("stage rollback failed: %v", err)
			}
			rbReceipt, err := a.ApplyPreviewProfileRollback(pid, cur.Revision, backupReceipt.Backup.ID, stage.ID, string(pr.kernel), oldDigest, pr.prerelease)
			if err != nil {
				t.Fatalf("apply rollback failed: %v", err)
			}
			if rbReceipt.After.Version != pr.oldTag || rbReceipt.After.KernelDigest != oldDigest {
				t.Fatalf("unexpected rollback receipt: %+v", rbReceipt)
			}
			runAndCheck("old-rolled-back", pr.oldMajor, false)
		})
	}
}
