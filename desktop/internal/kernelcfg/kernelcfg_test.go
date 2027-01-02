package kernelcfg

import (
	"errors"
	"strings"
	"testing"
	"time"
)

func TestRandomizeProducesValidDistinctIdentities(t *testing.T) {
	g, err := NewGenerator()
	if err != nil {
		t.Fatal(err)
	}
	seen := map[int32]bool{}
	for i := 0; i < 200; i++ {
		cfg, err := g.Randomize(Chromium)
		if err != nil {
			t.Fatal(err)
		}
		if err := Validate(cfg); err != nil {
			t.Fatal(err)
		}
		if seen[cfg.Seed] {
			t.Fatal("duplicate seed")
		}
		seen[cfg.Seed] = true
		if cfg.Brand != "" && !contains([]string{"Chrome", "Edge", "Opera", "Vivaldi"}, cfg.Brand) {
			t.Fatal("unexpected brand", cfg.Brand)
		}
	}
	firefoxUAs := make(map[string]bool)
	g = NewSeededGenerator(42)
	for i := 0; i < 50; i++ {
		cfg, err := g.Randomize(Firefox)
		if err != nil {
			t.Fatal(err)
		}
		if cfg.Screen == nil || cfg.Brand != "" || cfg.UserAgent != "" {
			t.Fatal("incoherent firefox identity", cfg)
		}
		firefoxUAs[FirefoxIdentity(cfg, "159.0")["navigator.userAgent"]] = true
	}
	if len(firefoxUAs) < 2 {
		t.Fatal("Firefox UA generation did not vary the native identity")
	}
}

func TestSeededGeneratorIsDeterministic(t *testing.T) {
	a := NewSeededGenerator(42).Randomize
	b := NewSeededGenerator(42).Randomize
	for _, f := range []Family{Chromium, Firefox} {
		x, _ := a(f)
		y, _ := b(f)
		if x.Seed != y.Seed || x.Platform != y.Platform || x.Language != y.Language || x.Timezone != y.Timezone || x.HardwareConcurrency != y.HardwareConcurrency {
			t.Fatal("non-deterministic generation")
		}
	}
}

func TestEveryLocaleIsValid(t *testing.T) {
	for _, l := range Locales {
		if !languageTagPattern.MatchString(l.Language) {
			t.Fatal("bad language", l.Language)
		}
		if _, err := time.LoadLocation(l.Timezone); err != nil {
			t.Fatal("bad timezone", l.Timezone, err)
		}
		cfg := Config{Schema: Schema, Family: Chromium, Seed: 1, Platform: "windows", Language: l.Language, Timezone: l.Timezone, HardwareConcurrency: 8, WebRTC: WebRTCProxyOnly}
		if err := Validate(cfg); err != nil {
			t.Fatal(l.Language, err)
		}
	}
}

func TestValidateRejectsUnsupportedAndInvalid(t *testing.T) {
	base := Config{Schema: Schema, Family: Chromium, Seed: 1, Platform: "windows", Language: "en-US", HardwareConcurrency: 8}
	if err := Validate(base); err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		mut    func(*Config)
		reason Reason
		unsup  bool
	}{
		{func(c *Config) { c.Schema = 0 }, ReasonSchema, false},
		{func(c *Config) { c.Schema = Schema + 1 }, "", false},
		{func(c *Config) { c.Family = "webkit" }, ReasonFamily, false},
		{func(c *Config) { c.Seed = -1 }, ReasonSeed, false},
		{func(c *Config) { c.Platform = "android" }, ReasonPlatform, true},
		{func(c *Config) { c.Language = "not a language!" }, ReasonLanguage, false},
		{func(c *Config) { c.Timezone = "Mars/Olympus" }, ReasonTimezone, false},
		{func(c *Config) { c.HardwareConcurrency = 100 }, ReasonCores, false},
		{func(c *Config) { c.DisableSpoofing = []string{"gpu", "battery"} }, ReasonDisableSpoofing, true},
		{func(c *Config) { c.WebRTC = "wild" }, ReasonWebRTC, false},
	}
	for _, tc := range cases {
		c := base
		c.DisableSpoofing = nil
		tc.mut(&c)
		err := Validate(c)
		if err == nil {
			t.Fatalf("expected error for %+v", c)
		}
		if tc.reason == "" {
			if !errors.Is(err, ErrFutureSchema) {
				t.Fatal("want future schema", err)
			}
			continue
		}
		r, unsup := FieldReason(err)
		if r != tc.reason || unsup != tc.unsup {
			t.Fatalf("want %s/%v got %s/%v (%v)", tc.reason, tc.unsup, r, unsup, err)
		}
	}
	// Chromium-only fields are unsupported for Firefox.
	ff := Config{Schema: Schema, Family: Firefox, Seed: 1, Platform: "linux", Language: "en-US", HardwareConcurrency: 8, Screen: &Screen{Width: 1920, Height: 1080, AvailWidth: 1920, AvailHeight: 1050, DevicePixelRatio: 1}}
	if err := Validate(ff); err != nil {
		t.Fatal(err)
	}
	ff.Brand = "Chrome"
	if _, unsup := FieldReason(Validate(ff)); !unsup {
		t.Fatal("brand must be unsupported on firefox")
	}
}

func TestChromiumPlanMirrorsDocumentedSwitches(t *testing.T) {
	cfg := Config{Schema: Schema, Family: Chromium, Seed: 12345, Platform: "macos", PlatformVersion: "15.2.0", Brand: "Edge", BrandVersion: "131.0.2903.86",
		HardwareConcurrency: 8, Language: "de-DE", Timezone: "Europe/Berlin", WebRTC: WebRTCProxyOnly, DisableSpoofing: []string{"font", "gpu"}}
	plan, err := Plan(&cfg, "158.0.8127.107", "/k", nil)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"--fingerprint=12345", "--fingerprint-platform=macos", "--fingerprint-platform-version=15.2.0", "--fingerprint-brand=Edge",
		"--fingerprint-brand-version=131.0.2903.86", "--fingerprint-hardware-concurrency=8", "--lang=de-DE", "--accept-lang=de-DE,de",
		"--timezone=Europe/Berlin", "--disable-non-proxied-udp", "--disable-spoofing=font,gpu"}
	if strings.Join(plan.Args, " ") != strings.Join(want, " ") {
		t.Fatalf("args:\n got %v\nwant %v", plan.Args, want)
	}
	if len(plan.Env) != 0 || len(plan.Prefs) != 0 {
		t.Fatal("chromium plan must not carry env or prefs")
	}
	plan, err = Plan(&cfg, "158.0.8127.107", "/k", &Proxy{Scheme: "socks5", Host: "127.0.0.1", Port: 1080})
	if err != nil {
		t.Fatal(err)
	}
	if plan.Args[len(plan.Args)-2] != "--proxy-server=socks5://127.0.0.1:1080" {
		t.Fatal(plan.Args)
	}
	_, err = Plan(&cfg, "158", "/k", &Proxy{Scheme: "http", Host: "h", Port: 1, Username: "u"})
	if !errors.Is(err, ErrUnsupported) {
		t.Fatal("authenticated proxy must be refused", err)
	}
}

func TestFirefoxPlanChunksConfigAndSetsPrefs(t *testing.T) {
	cfg := Config{Schema: Schema, Family: Firefox, Seed: 7, Platform: "windows", HardwareConcurrency: 12, Language: "fr-FR", Timezone: "Europe/Paris",
		Screen: &Screen{Width: 1920, Height: 1080, AvailWidth: 1920, AvailHeight: 1040, DevicePixelRatio: 1}}
	plan, err := Plan(&cfg, "v159.0-beta.54", "/kernel", nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(plan.Env) == 0 || !strings.HasPrefix(plan.Env[0], "CAMOU_CONFIG_1=") {
		t.Fatal(plan.Env)
	}
	for _, e := range plan.Env {
		if !AllowedEnv(strings.SplitN(e, "=", 2)[0]) {
			t.Fatal("unexpected env", e)
		}
	}
	body := strings.TrimPrefix(plan.Env[0], "CAMOU_CONFIG_1=")
	for _, want := range []string{`"navigator.userAgent":"Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:159.0) Gecko/20100101 Firefox/159.0"`,
		`"navigator.platform":"Win32"`, `"navigator.hardwareConcurrency":12`, `"timezone":"Europe/Paris"`, `"screen.width":1920`,
		`"headers.Accept-Language":"fr-FR,fr;q=0.9"`, `"window.innerHeight":952`} {
		if !strings.Contains(body, want) {
			t.Fatalf("missing %s in %s", want, body)
		}
	}
	if strings.Index(body, `"navigator.`) < strings.Index(body, `"headers.`) {
		t.Fatal("keys must be sorted deterministically")
	}
	if plan.Prefs[0] != StrPref("intl.accept_languages", "fr-FR,fr") {
		t.Fatal(plan.Prefs)
	}
	// Long identities are split into numbered chunks that concatenate exactly.
	long := cfg
	long.Language = "de-DE"
	plan, _ = Plan(&long, "v159.0-beta.54", "", nil)
	var joined strings.Builder
	for _, e := range plan.Env {
		if strings.HasPrefix(e, "CAMOU_CONFIG_") {
			joined.WriteString(strings.SplitN(e, "=", 2)[1])
		}
	}
	if !strings.HasPrefix(joined.String(), "{") || !strings.HasSuffix(joined.String(), "}") {
		t.Fatal("chunked config is not a complete JSON object")
	}
	if _, err := Plan(&cfg, "not-a-version", "", nil); err == nil {
		t.Fatal("unreadable version must fail")
	}
}

func TestNilPlanAndMergeGuards(t *testing.T) {
	p, err := Plan(nil, "", "", nil)
	if err != nil || len(p.Args)+len(p.Env)+len(p.Prefs) != 0 {
		t.Fatal(p, err)
	}
	if _, err := Plan(nil, "", "", &Proxy{Scheme: "http", Host: "x", Port: 1}); err == nil {
		t.Fatal("proxy without identity must fail")
	}
	cp, err := PlanForFamily(Chromium, nil, "", "", &Proxy{Scheme: "http", Host: "127.0.0.1", Port: 8080})
	if err != nil || len(cp.Args) != 2 || cp.Args[0] != "--proxy-server=http://127.0.0.1:8080" {
		t.Fatalf("chromium proxy-only plan: %+v %v", cp, err)
	}
	fp, err := PlanForFamily(Firefox, nil, "", "", &Proxy{Scheme: "socks5", Host: "127.0.0.1", Port: 1080})
	if err != nil || len(fp.Prefs) < 4 {
		t.Fatalf("firefox proxy-only plan: %+v %v", fp, err)
	}
	if _, err := MergeArgs([]string{"--user-data-dir=/d"}, []string{"--user-data-dir=/evil"}); err == nil {
		t.Fatal("reserved override accepted")
	}
	if _, err := MergeArgs([]string{"--profile", "/d"}, []string{"--fingerprint=1"}); err != nil {
		t.Fatal(err)
	}
	if AllowedEnv("LD_PRELOAD") || AllowedEnv("CAMOU_CONFIG_x") || !AllowedEnv("CAMOU_PREFS_2") {
		t.Fatal("env allowlist")
	}
}

func TestKernelMajorVersion(t *testing.T) {
	for tag, want := range map[string]string{"v159.0-beta.54": "159.0", "v160.0": "160.0", "159.0.1": "159.0"} {
		got, err := KernelMajorVersion(tag)
		if err != nil || got != want {
			t.Fatal(tag, got, err)
		}
	}
	if _, err := KernelMajorVersion("beta"); err == nil {
		t.Fatal("bad tag accepted")
	}
}

func TestReconcileKeepsSeedAndAlignsDependents(t *testing.T) {
	caps, _ := CapabilitiesFor(Firefox)
	prev := Config{Schema: Schema, Family: Firefox, Seed: 5, Platform: "linux", HardwareConcurrency: 8, Language: "en-US", Timezone: "America/New_York",
		Screen: &Screen{Width: 1920, Height: 1080, AvailWidth: 1920, AvailHeight: 1050, DevicePixelRatio: 1}}
	next := prev
	next.Language = "ja-JP"
	next.Brand = "Chrome"
	out := Reconcile(next, prev, caps)
	if out.Seed != 5 || out.Timezone != "Asia/Tokyo" {
		t.Fatal(out)
	}
	if err := Validate(out); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("unsupported explicit brand should be rejected: %v", err)
	}
	// A deliberately chosen foreign timezone is preserved.
	custom := prev
	custom.Language = "ja-JP"
	custom.Timezone = "Europe/Paris"
	if Reconcile(custom, prev, caps).Timezone != "Europe/Paris" {
		t.Fatal("custom timezone lost")
	}
}

func TestProxyURLIPv6AndThreeLetterLanguage(t *testing.T) {
	for _, host := range []string{"::1", "[::1]", "2001:db8::1"} {
		got := (Proxy{Scheme: "socks5", Host: host, Port: 1080}).URL()
		trimmed := strings.TrimPrefix(strings.TrimSuffix(host, "]"), "[")
		want := "socks5://[" + trimmed + "]:1080"
		if got != want {
			t.Fatalf("Proxy.URL(%q) = %q, want %q", host, got, want)
		}
	}
	cfg := Config{Schema: Schema, Family: Firefox, Seed: 7, Platform: "linux", HardwareConcurrency: 8, Language: "fil-PH", Timezone: "Asia/Manila",
		Screen: &Screen{Width: 1920, Height: 1080, AvailWidth: 1920, AvailHeight: 1050, DevicePixelRatio: 1}}
	if err := Validate(cfg); err != nil {
		t.Fatal(err)
	}
	ident := FirefoxIdentity(cfg, "159.0")
	if ident["locale:language"] != `"fil"` || ident["locale:region"] != `"PH"` {
		t.Fatalf("unexpected locale pair: lang=%s region=%s", ident["locale:language"], ident["locale:region"])
	}
}
