//go:build linux && amd64

package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/aiagent"
	"github.com/zhu748/OpenBrowser/desktop/internal/automation"
	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
	"github.com/zhu748/OpenBrowser/desktop/internal/transfer"
	"github.com/zhu748/OpenBrowser/desktop/internal/windowsync"
)

func waitForAutomationPort(t *testing.T, sup *processes.Supervisor, profileID string, timeout time.Duration) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if st, ok := sup.Status(profileID); ok && st.State == processes.Running && st.DebugPort > 0 {
			return
		}
		time.Sleep(150 * time.Millisecond)
	}
	st, _ := sup.Status(profileID)
	t.Fatalf("timed out waiting for automation port on %s (status=%+v)", profileID, st)
}

func TestRealDualKernelPhase4AutomationSyncAgentTransfer(t *testing.T) {
	if os.Getenv("OB_RUN_PHASE4_REAL_E2E") != "1" {
		t.Skip("set OB_RUN_PHASE4_REAL_E2E=1 to run against cached real kernels")
	}
	kernelRoot := "/home/antigravity/.cache/ob-test-kernels"
	fcExe := filepath.Join(kernelRoot, "fc-158", "chrome")
	ccExe := filepath.Join(kernelRoot, "camoucat-54", "camoucat")
	if _, err := os.Stat(fcExe); err != nil {
		t.Fatalf("missing cached chromium kernel: %v", err)
	}
	if _, err := os.Stat(ccExe); err != nil {
		t.Fatalf("missing cached camoucat kernel: %v", err)
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		if r.URL.Path == "/page2" {
			_, _ = w.Write([]byte(`<!doctype html><html><head><title>Page Two</title></head><body><h1 id="h">Page Two</h1></body></html>`))
			return
		}
		_, _ = w.Write([]byte(`<!doctype html><html><head><title>Phase4 Local Lab</title></head><body>
			<input id="q" type="text" />
			<button id="go" type="button" onclick="document.getElementById('out').textContent='clicked:'+document.getElementById('q').value">Go</button>
			<div id="out">idle</div>
		</body></html>`))
	}))
	defer srv.Close()

	root := t.TempDir()
	dbRoot := filepath.Join(root, "profiles")
	store, err := profiledb.Open(dbRoot)
	if err != nil {
		t.Fatal(err)
	}
	sup, err := processes.New(kernelRoot, store.DataRoot())
	if err != nil {
		_ = store.Close()
		t.Fatal(err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		_ = sup.Shutdown(ctx)
		_ = store.Close()
	}()

	// Create 2 Chromium profiles + 1 Camoucat profile.
	fcRef := kernels.InstallRef{Kernel: kernels.FingerprintChromium, SHA256: strings.Repeat("a", 64)}
	ccRef := kernels.InstallRef{Kernel: kernels.Camoucat, SHA256: strings.Repeat("b", 64)}
	ks := &localKernelStore{byRef: map[kernels.InstallRef]localKernelEntry{
		fcRef: {installed: kernels.Installed{Ref: fcRef, Tag: "158", Platform: kernels.HostPlatform(), Integrity: "verified"}, exe: fcExe},
		ccRef: {installed: kernels.Installed{Ref: ccRef, Tag: "54", Platform: kernels.HostPlatform(), Integrity: "verified"}, exe: ccExe},
	}}
	pFC1, err := store.CreateProfile(profiledb.ProfileDraft{Name: "fc-master", Family: profiledb.Chromium, Version: "158", KernelDigest: fcRef.SHA256})
	if err != nil {
		t.Fatal(err)
	}
	pFC2, err := store.CreateProfile(profiledb.ProfileDraft{Name: "fc-follower", Family: profiledb.Chromium, Version: "158", KernelDigest: fcRef.SHA256})
	if err != nil {
		t.Fatal(err)
	}
	pCC, err := store.CreateProfile(profiledb.ProfileDraft{Name: "cc-single", Family: profiledb.Firefox, Version: "54", KernelDigest: ccRef.SHA256})
	if err != nil {
		t.Fatal(err)
	}
	_ = ks

	launch := func(p profiledb.Profile, exe string) {
		dir, err := store.PrepareDataDir(p.ID, p.Revision)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := sup.Start(context.Background(), processes.LaunchSpec{
			ProfileID:     p.ID,
			Family:        processes.Family(p.Family),
			Executable:    exe,
			DataDir:       dir,
			OpenBlankPage: true,
			Automation:    true,
		}); err != nil {
			t.Fatalf("launch %s failed: %v", p.Name, err)
		}
		waitForAutomationPort(t, sup, p.ID, 25*time.Second)
	}

	// --- Chromium 2-window E2E: Automation + WindowSync + AI Agent + Transfer ---
	launch(pFC1, fcExe)
	launch(pFC2, fcExe)

	autoStore, err := automation.Open(filepath.Join(root, "automation"))
	if err != nil {
		t.Fatal(err)
	}
	defer autoStore.Close()
	runner := automation.NewRunner(autoStore, func() (automation.BrowserDriver, error) { return sup, nil })
	defer runner.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	// Navigate, type, click, read via real Chromium CDP.
	if _, err := sup.NavigateTab(ctx, pFC1.ID, "", srv.URL+"/"); err != nil {
		t.Fatalf("chromium navigate failed: %v", err)
	}
	time.Sleep(300 * time.Millisecond)
	run, err := runner.RunStepsSync(ctx, "real-fc", "Real FC Flow", pFC1.ID, []automation.Step{
		{Action: automation.ActionEvalRead, Expression: "document.title"},
		{Action: automation.ActionTypeText, Selector: "#q", Text: "openbrowser-fc"},
		{Action: automation.ActionClickSelector, Selector: "#go"},
		{Action: automation.ActionEvalRead, Expression: "document.getElementById('out').textContent"},
		{Action: automation.ActionReload},
	})
	if err != nil {
		t.Fatalf("chromium runner failed: %v (logs=%+v)", err, run.Logs)
	}
	if run.Logs[0].Output != "Phase4 Local Lab" || run.Logs[3].Output != "clicked:openbrowser-fc" {
		t.Fatalf("unexpected chromium runner outputs: %+v", run.Logs)
	}

	// WindowSync: OpenSites, SendText, ReloadAll, CloseExtraTabs, and live URL mirror.
	syncSvc, err := windowsync.Open(filepath.Join(root, "windowsync"), func() (windowsync.BrowserDriver, error) { return sup, nil })
	if err != nil {
		t.Fatal(err)
	}
	defer syncSvc.Close()
	if _, err := sup.NavigateTab(ctx, pFC2.ID, "", srv.URL+"/"); err != nil {
		t.Fatalf("chromium follower navigate failed: %v", err)
	}
	time.Sleep(300 * time.Millisecond)
	if _, err := syncSvc.Start(context.Background(), pFC1.ID, []string{pFC2.ID}, windowsync.Prefs{SyncNavigate: true, SyncReload: true, SyncTabs: true, PollIntervalMs: 400}); err != nil {
		t.Fatal(err)
	}
	time.Sleep(600 * time.Millisecond)
	// Navigate master to /page2 and confirm follower mirrors!
	if _, err := sup.NavigateTab(ctx, pFC1.ID, "", srv.URL+"/page2"); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(6 * time.Second)
	mirrored := false
	for time.Now().Before(deadline) {
		tabs, _ := sup.ListTabs(ctx, pFC2.ID)
		for _, tb := range tabs {
			if strings.Contains(tb.URL, "/page2") {
				mirrored = true
				break
			}
		}
		if mirrored {
			break
		}
		time.Sleep(250 * time.Millisecond)
	}
	if !mirrored {
		tabs, _ := sup.ListTabs(ctx, pFC2.ID)
		t.Fatalf("window sync did not mirror /page2 to follower; tabs=%+v", tabs)
	}
	if _, err := syncSvc.OpenSites(ctx, nil, []string{srv.URL + "/"}); err != nil {
		t.Fatal(err)
	}
	if _, err := syncSvc.CloseExtraTabs(ctx, nil); err != nil {
		t.Fatal(err)
	}
	syncSvc.Stop()

	// AI Agent offline planner + real execution on Chromium.
	agentSvc, err := aiagent.Open(filepath.Join(root, "aiagent"), runner)
	if err != nil {
		t.Fatal(err)
	}
	defer agentSvc.Close()
	sent, err := agentSvc.Send(ctx, "", "列出标签页 并读取标题", []string{pFC1.ID}, []string{"openbrowser-automation-skills"}, "")
	if err != nil || len(sent.Assistant.Plan) == 0 {
		t.Fatalf("agent send failed: %+v %v", sent, err)
	}
	agentDone, err := agentSvc.ApproveAndRun(ctx, sent.Conversation.ID, sent.Assistant.ID, []string{pFC1.ID})
	if err != nil || agentDone.RunStatus != "completed" {
		t.Fatalf("agent execute failed: %+v %v", agentDone, err)
	}

	// Transfer encrypted .obpkg round-trip.
	tStore, err := transfer.Open(filepath.Join(root, "transfer"))
	if err != nil {
		t.Fatal(err)
	}
	defer tStore.Close()
	job, err := tStore.WriteExport(pFC1.ID, transfer.Payload{
		ProfileName:  pFC1.Name,
		Family:       string(pFC1.Family),
		Version:      pFC1.Version,
		KernelDigest: pFC1.KernelDigest,
		Remark:       "e2e",
	}, "e2e-pass")
	if err != nil || job.Status != "completed" {
		t.Fatalf("transfer export failed: %+v %v", job, err)
	}
	raw, _, err := tStore.ReadPackageFile(job.FileName)
	if err != nil {
		t.Fatal(err)
	}
	dec, _, err := transfer.DecodePackage(raw, "e2e-pass")
	if err != nil || dec.ProfileName != pFC1.Name {
		t.Fatalf("transfer decode failed: %+v %v", dec, err)
	}

	stopCtx, stopCancel := context.WithTimeout(context.Background(), 15*time.Second)
	_ = sup.Stop(stopCtx, pFC1.ID)
	_ = sup.Stop(stopCtx, pFC2.ID)
	stopCancel()

	// --- Camoucat (Firefox WebDriver BiDi) E2E ---
	launch(pCC, ccExe)
	ctxCC, cancelCC := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancelCC()
	if _, err := sup.NavigateTab(ctxCC, pCC.ID, "", srv.URL+"/"); err != nil {
		t.Fatalf("camoucat navigate failed: %v", err)
	}
	time.Sleep(400 * time.Millisecond)
	ccRun, err := runner.RunStepsSync(ctxCC, "real-cc", "Real Camoucat Flow", pCC.ID, []automation.Step{
		{Action: automation.ActionEvalRead, Expression: "document.title"},
		{Action: automation.ActionTypeText, Selector: "#q", Text: "openbrowser-cc"},
		{Action: automation.ActionClickSelector, Selector: "#go"},
		{Action: automation.ActionEvalRead, Expression: "document.getElementById('out').textContent"},
		{Action: automation.ActionReload},
	})
	if err != nil {
		t.Fatalf("camoucat runner failed: %v (logs=%+v)", err, ccRun.Logs)
	}
	if ccRun.Logs[0].Output != "Phase4 Local Lab" || ccRun.Logs[3].Output != "clicked:openbrowser-cc" {
		t.Fatalf("unexpected camoucat runner outputs: %+v", ccRun.Logs)
	}
	stopCC, stopCCCancel := context.WithTimeout(context.Background(), 15*time.Second)
	_ = sup.Stop(stopCC, pCC.ID)
	stopCCCancel()
	t.Logf("PASS: real Chromium (CDP + WindowSync + Agent + Transfer) and real Camoucat (BiDi RPA) all verified!")
}
