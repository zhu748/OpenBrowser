//go:build linux && amd64

package integration

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernelcfg"
	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
)

// Real Camoucat automation through WebDriver BiDi: tabs and cookies on the
// kernel's public endpoint, with the stored identity still observable from a
// page opened through it. Opt-in:
//
//	OPENBROWSER_TEST_FP_CAMOUCAT=/path/to/camoucat (needs DISPLAY like any
//	headful launch; the supervisor never forces headless mode)
//
// Nothing contacts anything but the loopback page.
func TestRealKernelBiDiTabsAndCookies(t *testing.T) {
	camoucat := os.Getenv("OPENBROWSER_TEST_FP_CAMOUCAT")
	if camoucat == "" {
		t.Skip("set OPENBROWSER_TEST_FP_CAMOUCAT to run")
	}
	srv, observed := newIdentityServer(t)
	dataRoot := t.TempDir()
	sup, err := processes.New(filepath.Dir(camoucat), dataRoot)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		sctx, c := context.WithTimeout(context.Background(), 30*time.Second)
		defer c()
		_ = sup.Shutdown(sctx)
	})
	dir := filepath.Join(dataRoot, "profile-bidi")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	cfg := firefoxIdentity(41, "en-US", "UTC")
	plan, err := kernelcfg.Plan(&cfg, "v159.0-beta.54", filepath.Dir(camoucat), nil)
	if err != nil {
		t.Fatal(err)
	}
	id := strings.Repeat("e", 32)
	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
	defer cancel()
	_, err = sup.Start(ctx, processes.LaunchSpec{ProfileID: id, Family: processes.Firefox, Executable: camoucat, DataDir: dir, Automation: true, OpenBlankPage: true,
		KernelArgs: plan.Args, KernelEnv: plan.Env, KernelPrefs: plan.Prefs})
	if err != nil {
		t.Fatal(err)
	}
	waitDebugPort(t, sup, id)
	st, _ := sup.Status(id)
	if st.Family != processes.Firefox || st.DebugPort == 0 {
		t.Fatalf("BiDi port not published: %+v", st)
	}

	// Tabs through the supervisor.
	tabs, err := sup.ListTabs(ctx, id)
	if err != nil || len(tabs) < 1 {
		t.Fatalf("list tabs: %v %+v", err, tabs)
	}
	opened, err := sup.OpenTab(ctx, id, srv.URL+"/")
	if err != nil || opened.ID == "" || !strings.HasPrefix(opened.URL, srv.URL) {
		t.Fatalf("open tab: %v %+v", err, opened)
	}
	if opened.Title != "loopback" {
		t.Fatalf("title not read from the opened page: %+v", opened)
	}
	if tabs, err = sup.ListTabs(ctx, id); err != nil {
		t.Fatal(err)
	}
	t.Logf("tabs after open: %+v", tabs)
	// The page opened through BiDi reports the stored identity to the server.
	select {
	case o := <-observed:
		assertIdentity(t, kernelcfg.Firefox, cfg, o, true)
	case <-ctx.Done():
		t.Fatal("page opened through BiDi produced no loopback receipt")
	}
	if _, err := sup.OpenTab(ctx, id, "file:///etc/passwd"); err == nil {
		t.Fatal("non-http URL accepted")
	}
	if err := sup.CloseTab(ctx, id, opened.ID); err != nil {
		t.Fatalf("close tab: %v", err)
	}
	tabs, err = sup.ListTabs(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	for _, tb := range tabs {
		if tb.ID == opened.ID {
			t.Fatalf("closed tab still listed: %+v", tabs)
		}
	}
	if err := sup.CloseTab(ctx, id, "not a context"); err == nil {
		t.Fatal("invalid context accepted")
	}

	// Cookies through the supervisor: session and persistent cookies with
	// flags, read back exactly; a malformed set changes nothing.
	expires := float64(time.Now().Add(72 * time.Hour).Unix())
	want := []processes.Cookie{
		{Name: "session", Value: "s1", Domain: "example.test", Path: "/", HTTPOnly: true, Secure: true, SameSite: "Lax"},
		{Name: "persistent", Value: "p1", Domain: "example.test", Path: "/app", Expires: expires},
	}
	if err := sup.ImportCookies(ctx, id, want); err != nil {
		t.Fatal(err)
	}
	byName := exportByName(t, sup, ctx, id)
	for _, w := range want {
		g, ok := byName[w.Name]
		switch {
		case !ok:
			t.Fatalf("cookie %s not imported", w.Name)
		case w.Expires == 0 && !g.Session:
			t.Fatalf("session cookie %s came back with expiry %v", w.Name, g.Expires)
		case w.Expires > 0 && (g.Session || g.Expires < w.Expires-600 || g.Expires > w.Expires):
			t.Fatalf("persistent cookie %s came back as %+v", w.Name, g)
		}
		if g.Value != w.Value || g.Path != w.Path || g.HTTPOnly != w.HTTPOnly || g.Secure != w.Secure || g.SameSite != w.SameSite {
			t.Fatalf("cookie %s not round-tripped: %+v", w.Name, g)
		}
	}
	bad := append(append([]processes.Cookie{}, want...), processes.Cookie{Name: "", Domain: "x.test", Value: "v"})
	if err := sup.ImportCookies(ctx, id, bad); err == nil {
		t.Fatal("malformed cookie set accepted")
	}
	if after := exportByName(t, sup, ctx, id); len(after) != len(byName) {
		t.Fatalf("malformed set partially applied: %d -> %d cookies", len(byName), len(after))
	}
	if err := sup.ImportCookies(ctx, "0123456789abcdef0123456789abcdef", want); err == nil {
		t.Fatal("import into a profile without an endpoint accepted")
	}

	// The session stays usable after every operation: one more listing
	// goes through the same WebDriver session.
	if tabs, err = sup.ListTabs(ctx, id); err != nil || len(tabs) != 1 {
		t.Fatalf("session unusable after operations: %v %+v", err, tabs)
	}
	// The loopback receipt was produced while the automation session was
	// open; the page reported the stored identity and webdriver=false.
	t.Logf("Camoucat BiDi: opened %q (%q), cookies %d, tab closed, session still usable", opened.URL, opened.Title, len(byName))
}

func waitDebugPort(t *testing.T, sup *processes.Supervisor, id string) processes.Status {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for {
		st, ok := sup.Status(id)
		if ok && st.DebugPort != 0 {
			return st
		}
		if time.Now().After(deadline) {
			t.Fatalf("automation port not observed: %+v", st)
		}
		time.Sleep(200 * time.Millisecond)
	}
}

func exportByName(t *testing.T, sup *processes.Supervisor, ctx context.Context, id string) map[string]processes.Cookie {
	t.Helper()
	got, err := sup.ExportCookies(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	byName := map[string]processes.Cookie{}
	for _, k := range got {
		byName[k.Name] = k
	}
	return byName
}
