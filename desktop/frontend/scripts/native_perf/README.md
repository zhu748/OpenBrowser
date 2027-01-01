# Paired native idle-workbench performance/stability gate

This measures one narrow, reproducible **empty local workbench** workflow, not a complete-product benchmark. Both the old default Electron Workbench at `229d6b4c08a5bb81076f5db9eed0b0a7a3cd207d` and the current production-tagged Wails preview run sequentially on the **same native x64 runner per OS** (Windows isolated guest or Linux isolated namespaces; see both setups), 96 DPI, 1448 × 960 unscaled WebView content, Simplified Chinese, light theme. No actual browser launch, kernel download, profile import, credentials, local API request, proxy/network-location request, automation or user data is used. No external network access is permitted while either app runs. Legacy startup may itself attempt a background network probe: environment flags alone are **not** an egress isolation mechanism.

## Exact environment required (offline gate)

**Prefer a dedicated Hyper-V host runner and one disposable Windows guest**. Prepare both source checkouts, toolchains, dependency caches, WebView2 Runtime, and native builds while the guest is connected. Use a new local synthetic test account with an active, unlocked interactive desktop; choose English or Chinese Windows with the same fonts/theme and 100% scale for both variants. Configure the 1448×960 content viewport before isolation; the display must accommodate the window chrome as well. Do not use a personal or shared working desktop.

Then physically disconnect **every guest virtual network adapter at the Hyper-V switch**, leaving guest loopback/local UI and process IPC available. The host CI worker stays connected, and can control the guest and retrieve evidence using PowerShell Direct over Hyper-V's virtual machine bus, not the guest IP network. The guest must have ordinary named-switch adapters only; no public network passthrough (DDA/SR-IOV/USB/Wi-Fi), guest-to-host RDP redirection, host network proxy/tunnel, shared credentials or other network-capable redirected device/channel; exclusive control is required for the duration. Do not create new network routes or reconnect other adapters while the benchmark runs. The guest harness reads interface metadata before launch, at each route, throughout settling and resource sampling, and at the end. It refuses all active non-loopback/unknown interfaces. These checks send no network packets. They are a **secondary** guard, not a substitute for hypervisor isolation.

Microsoft references: [disconnect guest network adapter](https://learn.microsoft.com/en-us/powershell/module/hyper-v/disconnect-vmnetworkadapter), [PowerShell Direct without guest networking](https://learn.microsoft.com/en-us/windows-server/virtualization/hyper-v/manage/manage-windows-virtual-machines-with-powershell-direct), [connect original virtual switch](https://learn.microsoft.com/en-us/powershell/module/hyper-v/connect-vmnetworkadapter), [graceful guest shutdown](https://learn.microsoft.com/en-us/powershell/module/hyper-v/stop-vm).

### Guest preparation (before network disconnection)

Expected layout (both Git checkouts are separate, no vendored fake frontend):

```text
C:\OpenBrowserPerf\preview\                      # clean current refactor commit
C:\OpenBrowserPerf\legacy\Browserapp\            # clean pinned legacy checkout
C:\OpenBrowserPerf\bin\OpenBrowser-preview.exe
C:\OpenBrowserPerf\bin\visual-fixture.exe
C:\OpenBrowserPerf\venv\Scripts\python.exe
C:\OpenBrowserPerf\run.ps1                        # copy guest_run.ps1
```

Prepare on the guest, not while offline:

```powershell
Set-Location C:\OpenBrowserPerf\legacy\Browserapp
git checkout --detach 229d6b4c08a5bb81076f5db9eed0b0a7a3cd207d
npm ci --include=dev --ignore-scripts
node node_modules/electron/install.js
npm run rebuild:ui -- --dev
Set-Location C:\OpenBrowserPerf\preview\desktop\frontend
npm ci
npm run build
Set-Location ..
go build -tags desktop,production -ldflags "-s -w -H windowsgui" -o C:\OpenBrowserPerf\bin\OpenBrowser-preview.exe .
go build -o C:\OpenBrowserPerf\bin\visual-fixture.exe ./frontend/scripts/native_visual/fixture
python -m venv C:\OpenBrowserPerf\venv
& C:\OpenBrowserPerf\venv\Scripts\python.exe -m pip install pillow pywin32 pywinauto==0.6.9 psutil
Copy-Item .\frontend\scripts\native_perf\guest_run.ps1 C:\OpenBrowserPerf\run.ps1
```

Create the `bin` directory first. Pin/export Python dependency versions for reproducibility between runs; `performance.json` records actual package versions, Python version, host processor count/RAM, OS/build identity and source/executable hashes. Pre-built Workbench output must correspond to the clean legacy revision; the script refuses changed tracked files, but cannot attest provenance of someone else's ignored generated assets. The Go binaries must embed the same clean current commit and the expected package/target; compile outside the source tree and do not reuse a dirty build. Keep Node, Go, Git available on the synthetic interactive task user's machine PATH. The fixture pre-seeds the actual new settings store (light/zh-CN) and actual old encrypted settings (exit action; local API disabled; data arrays empty) before start time; legacy launch uses a fresh random synthetic encryption key, never real credentials.

Register on-demand, no automatic trigger. Execute this on the **disposable guest**, using the real logged-in synthetic local account (no account passwords in the benchmark artifacts):

```powershell
$syntheticAccount = 'YOUR-DISPOSABLE-GUEST\PerfUser'
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -Argument '-NoProfile -File "C:\OpenBrowserPerf\run.ps1"'
$principal = New-ScheduledTaskPrincipal -UserId $syntheticAccount -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName 'OpenBrowser-Native-Perf-Offline' -Action $action -Principal $principal
```

The task must have no triggers and a single approved action; login/desktop preparation and local script execution-policy configuration happen in the disposable guest before disconnection. Do not force bypass of its execution policy. PowerShell Direct is for starting the **interactive** task and transferring files, not for launching GUI processes in its noninteractive remote session. [Interactive task principal reference](https://learn.microsoft.com/en-us/powershell/module/scheduledtasks/new-scheduledtaskprincipal).

### Host-side offline CI orchestration

On the authorized dedicated Hyper-V host, while the prepared disposable guest is running, call the wrapper:

```powershell
# Secure PSCredential from the CI host's approved guest credential mechanism;
# never put plaintext credentials in the source tree or output.
.\hyperv_offline.ps1 -VMName OpenBrowser-Perf-01 -GuestCredential $guestCredential `
  -Out C:\RunnerTemp\ob-perf-01 -DisposableVMConfirmed -NoAlternateNetworkDevicesConfirmed
```

The wrapper records original adapter IDs/switches, disconnects only the exact guest adapters, repeatedly checks they remain disconnected, starts the pre-registered interactive PowerShell Direct task, copies only `performance.json` to the host even if guest benchmark fails, and records its SHA-256. It then requests a graceful shutdown of the disposable VM and verifies state `Off` **before** reconnecting the original named switches by recorded IDs. It never reconnects a live guest (a previously unobserved broker could still be alive), never uses force shutdown or power-off, never touches host adapters/firewall or another VM, and never auto-boots the guest. If shutdown cannot be confirmed, network stays disconnected and restoration is reported blocked; the operator can inspect/power down the isolated disposable guest before restoring its recorded switch attachments. If host job crashes or is interrupted, the disconnect still physically holds; do not reconnect until the guest is Off. Preserve `isolation.json` and the performance manifest, including failures. Use an outer host CI timeout and upload artifacts from the still-networked host only, never the guest workspace. A status `measured` is eligible only alongside matching host isolation record (`guestStopped:true`, `restored:true`, empty errors, matching performance SHA) and guest pre/postflight passing. Native Hyper-V/session/script behavior still requires a real runner verification; this wrapper is not itself proof of isolation until its receipt is produced.

**Exact current runner blocker:** the ordinary GitHub-hosted `windows-latest` runner is itself the remote CI guest. We do not have its Hyper-V host controls or a pre-provisioned second disposable Windows guest/Direct session. Disabling the runner's own adapters risks losing the Actions control channel, prevents reliable upload, and app-path firewall rules alone cannot prove all Electron/WebView/OS broker descendants are blocked. Do **not** bypass the guard with only the attestation flag or silently use this connected runner. Run offline pure tests there, and schedule actual native performance only once the dedicated isolated guest runner is available. No new infrastructure, network changes or costs have been initiated by this patch. No Windows/macOS result is inferred here; Linux uses the separate namespace plan below.

## Methodology and output

Run at least three paired launches (default 3, up to 10). Alternate run order L/W, W/L, L/W; each uses a distinct fresh private workspace. Both launch their real native application with comparable accessibility/network-disabled Chromium arguments, no headless mode, debug port, renderer injection, or mocked host. Startup timing starts immediately before `Popen`, excludes pre-seeding/compilation, includes native UIA observable marker. Default routes differ (legacy profile list versus Wails kernel manager): initial-ready medians are informational only; **same-route** readiness measures native navigation, 96-DPI geometry and content validation for profiles then kernels. Page ready is visible exact known marker plus genuine unscaled window-owned pixels; two consecutive stable surfaces required. The old legacy kernel empty marker is its actual content text, and the preview marker is its own truthful empty inventory. If the old nav control isn't exposed as a unique invokable native element, fail rather than use guessed coordinates or global input. No screenshots or user data are uploaded by this harness.

After fixed 5-second idle settling, measure 6 seconds at ~0.5s intervals, while not rendering captures or triggering controls. Report median/min/max RSS working-set bytes, per-sample observed summed memory, CPU user+system delta seconds and mean CPU cores (delta/actual seconds), per host, engine child group (legacy Electron children or Wails WebView2), other owned children and observed full tree. Process attribution follows only live proved parent-child identities (PID + OS creation timestamp); previously proved reparented children remain tracked, reused PIDs never counted as old owners. No all-process scans or kill-by-name. Missing children/denials/counter rollback/identity churn invalidate CPU comparison, not zero. Working-set sums may count shared pages twice; broker/unobserved and short-lived-between-poll processes can elude the sample, so even accepted results are *observed process-tree* metrics, not total system memory. If no WebView2 descendant is proved, do not report the Wails tree as a complete comparable run.

Use `performance.json` to inspect each raw run, page metrics, settings/tool versions/commits, failed gates and graceful shutdown/child observation results. On cleanup failure terminate only the exact newly created host handle if necessary, retain private workspace and stop before another launch; outer guest shutdown ensures no test process gets egress later. Summaries require **all** requested pairs, at least three, observed engine children, stable counters and successful cleanup. Report absolute medians, paired observed memory differences and limitations only; no universal speedup percentage or equivalence claim from an incomplete implementation. Repeated start/idle/stop checks assess this narrow stability scenario, not hours-long load, user workloads, installed browsers, resource leaks or complete feature parity.

## Offline validation

```sh
python -m unittest discover -s desktop/frontend/scripts/native_perf -p 'test_*.py'
python -m py_compile desktop/frontend/scripts/native_perf/{benchmark,metrics,ownership,offline}.py
node --check desktop/frontend/scripts/native_perf/seed_legacy.cjs
```

Synthetic tests exercise counter accounting, denial/timing/churn and reused PID handling, observed reparented children, pairing eligibility and loopback-only interface gate. They are **not** native performance evidence. This harness was prepared without a ready native performance desktop; actual run evidence remains pending the Windows or Linux isolation prerequisites.

## Linux native CI route (isolated namespaces, no global host networking)

The same paired harness now supports **Ubuntu x64 with X11/AT-SPI/WebKitGTK 4.1**. Compare only within the same OS/runner; never aggregate Linux and Windows measurements together. Linux Wails child counters identify owned WebKitWebProcess, WebKitNetworkProcess and WebKitGPUProcess executable basenames; legacy child counters identify the actual owned Electron executable, not a rewritable Linux process name. The native driver uses the same real X11 PID/title + AT-SPI exact-marker, document geometry, and content pixel checks on both variants. No Playwright mock, remote debugging, headless Chrome, screenshot resizing or coordinate-based route action fallback.

### CI preparation while connected

On a dedicated Linux runner with authorized noninteractive `sudo` for namespace setup, install prerequisites before benchmarking (example Ubuntu CI preparation):

```sh
sudo apt-get update
sudo apt-get install -y libgtk-3-dev libwebkit2gtk-4.1-dev \
  xvfb xauth dbus-x11 openbox wmctrl xdotool x11-apps imagemagick \
  gir1.2-gtk-3.0 gir1.2-atspi-2.0 at-spi2-core libatk-adaptor \
  python3-gi python3-pil python3-psutil iproute2 util-linux fonts-noto-cjk locales
sudo locale-gen zh_CN.UTF-8
# PREVIEW and LEGACY are separate clean Git checkouts; OUTSIDE points to a
# new runner-owned directory outside both repos and outside /tmp and /run.
(cd "$LEGACY/Browserapp" && git checkout --detach 229d6b4c08a5bb81076f5db9eed0b0a7a3cd207d &&
  npm ci --include=dev --ignore-scripts && node node_modules/electron/install.js && npm run rebuild:ui -- --dev)
(cd "$PREVIEW/desktop" && go run -ldflags '-s -w' -tags bindings . && git diff --exit-code -- frontend/wailsjs/go)
(cd "$PREVIEW/desktop/frontend" && npm ci && npm run build)
mkdir -p "$OUTSIDE/bin"
(cd "$PREVIEW/desktop" &&
  go build -tags desktop,production,webkit2_41 -o "$OUTSIDE/bin/OpenBrowser-preview" . &&
  go build -o "$OUTSIDE/bin/visual-fixture" ./frontend/scripts/native_visual/fixture)
```

Use the committed benchmark revision and binaries with clean embedded Git metadata. These are test preparation installs/builds, not part of the timed samples. Run native app binaries with their ordinary sandbox paths; secure Electron/Chromium and WebKit sandbox prerequisites must already be supported on the test host. Do not use `--no-sandbox`, `--disable-setuid-sandbox`, WebKit sandbox override, AppArmor weakening, root app startup, or unsafe sysctl changes. If native sandbox startup fails (e.g. user namespace denied or trusted SUID helper prerequisites unsatisfied), preserve failure evidence; obtain a properly provisioned runner instead of reducing isolation.

### Native run: ephemeral net + PID + mount namespace

```sh
bash "$PREVIEW/desktop/frontend/scripts/native_perf/linux_namespace.sh" \
  "$LEGACY/Browserapp" "$OUTSIDE/bin/OpenBrowser-preview" "$OUTSIDE/bin/visual-fixture" \
  "$OUTSIDE/result-linux" --pairs 3 --viewport 1448x960
```

The wrapper performs bounded, local isolation only:

- As the original non-root runner, record its current net/PID/mount namespace identities; require `sudo -n` and use `unshare --net --mount --pid --fork --kill-child=KILL --mount-proc --propagation private`. Verify all three namespaces are distinct **before** configuring anything.
- Require exactly one new interface, `lo`; enable only that interface in the private namespace. Reject any default IPv4/IPv6 route; no veth, bridge, physical NIC, proxy or host network firewall modification. The benchmark periodically observes exact `lo` only and checks namespace identity, active effective/inheritable/ambient capabilities are zero, UID nonzero.
- Use namespace-private mount propagation and temporary filesystems for `/tmp` and the entire `/run` (including `/var/run`), hiding the host X11, D-Bus, Docker and systemd-resolved filesystem sockets. In particular, a host DNS broker must not be available just because the benchmark has no default route. Paths to source, binaries, interpreter and output must be durable outside those temporary mount paths (e.g. sibling directories under the GitHub workspace).
- Drop privileges back to the original non-root UID/GID with `setpriv`, clear supplementary groups and inheritable/ambient capabilities; clear the inherited environment, use a fresh private HOME/runtime under the temporary filesystem, create only a new private D-Bus session plus local Xvfb (no TCP listener) and Openbox. The original host display and session bus are not used. Local IPC and loopback remain available. The standard application sandboxes are not disabled, and no OS-wide capability or namespace settings are modified.
- The PID namespace and private mounts disappear after the supervisor exits; only the benchmark's own test processes are affected. If graceful shutdown/observed-child release fails, the run stops and artifacts are labelled incomplete. The namespace-private temporary workspace may exist until the namespace terminates, after which it is not recoverable; only the sanitized JSON report outside private mount paths is exported. No deletion of the host's directories or killing host PIDs. Use an outer CI timeout; killing the namespace supervisor also kills its own namespace init, not other runner processes.

The branch-only `.github/workflows/wails-native-performance.yml` uses a disposable GitHub-hosted Ubuntu 24.04 x64 runner, separate exact-revision checkouts with credentials not persisted, the pinned legacy dependency procedure above, generated binding verification, and three alternating paired runs. It runs the namespace wrapper only, never launches a connected desktop as a fallback, and exports only a bounded `performance.json` (14-day artifact retention). The finalizer annotates CI gate outcomes and creates an explicitly incomplete report with zero runs if preparation/preflight fails before the harness writes any manifest; it cannot fabricate successful native measurements. Test `unshare`/namespace and native sandbox support on actual CI. Linux runtime diagnostics classify bounded, privately inspected errors (sandbox misconfiguration, denied namespace, X11/DBus/WebKit startup) without uploading raw stderr or synthetic credential material. If the wrapper preflight fails before Python starts, inspect its console error and the incomplete report's gate statuses.

**Observed cloud executor blocker:** plain `unshare --net` returned `Operation not permitted`. Combining unprivileged user+network namespaces did allocate a distinct namespace but mapped the user to UID 0 (legacy app rejects root) and every netlink operation, including bringing up its own loopback, failed `Cannot open netlink socket: Operation not permitted`. This executor has no sudo, no Xvfb/Openbox/xdotool, and no GTK3/WebKitGTK development pkg-config entries. Running the wrapper stopped before app launch with `required native isolation/runtime command unavailable: sudo`. Linux native benchmark has therefore not run here. CI on a disposable sudo-capable Ubuntu runner is the next actual test; report any failure as a blocker rather than assume it works. No actual platform benchmark numbers have been established by the synthetic tests.

## Independent Linux Wails-only observations (not paired performance)

The paired native gate remains separate. If the pinned legacy Electron
desktop cannot start with its **ordinary native sandbox**, that paired run is
incomplete. Its failure evidence is not overwritten or converted into a
speedup estimate. Do not disable a sandbox, install or alter a privileged
sandbox helper, or change host policy to obtain measurements.

The opt-in, branch-only
`.github/workflows/wails-native-preview-performance.yml` workflow is a separate
absolute measurement of the current native Wails preview. It checks out only
the exact preview commit; it neither obtains nor builds nor launches the
legacy application. It is triggered only by changes to this separate harness
or workflow and by a manual dispatch on the migration branch, not all
preview source changes. Preparation and the production Wails/fixture build use
the same Ubuntu 24.04 x64 prerequisites described above. No legacy
dependencies or checkout are required for this mode.

On a dedicated, authorized, non-root, sudo-capable **disposable Linux CI
worker**, after preparing those preview binaries from committed clean source:

```sh
bash "$PREVIEW/desktop/frontend/scripts/native_perf/linux_namespace.sh" \
  --wails-only "$OUTSIDE/bin/OpenBrowser-preview" "$OUTSIDE/bin/visual-fixture" \
  "$OUTSIDE/result-wails-only" --runs 3 --viewport 1448x960
```

The **same** wrapper performs the verified private net/PID/mount namespaces,
loopback-only checks, non-root UID/GID, cleared environment, isolated
/tmp and /run, private Xvfb/D-Bus, and bounded shutdown described above. The
preview command has no extra browser flags and the native WebKit sandbox is
not disabled. No connected/local-desktop fallback exists. Native startup,
marker/geometry, child ownership, counter, or isolation failures stop or
invalidate the measurement; no unsafe retry is attempted.

Each of at least three requested fresh runs uses an empty private synthetic
app workspace, Chinese/light settings, scale 1, and the exact physical
**1448×960** content viewport. The default kernel page is observed first,
and then the local profile page. No browser profile is opened, no asset
fetched and no external service is called. The initial visible marker timing
is an observation via native accessibility after host launch and **before**
viewport fitting. Exact-viewport-ready and stable-surface timings additionally
include accessibility/geometry/screenshot observation costs. The profile
launch-to-ready timing includes preceding kernel observation and idle
sampling. Xvfb at 96 DPI with the existing software GL fixture is not a
hardware-rendered user desktop benchmark, and fresh private data is not an
OS cache flush.

The artifact is **`wails-only-performance.json`** with distinct
`ob-native-perf-wails-only-v1` schema, `mode: "wails-only"`,
`comparisonAllowed: false`, and no legacy result. It records raw run
observations, process identity/counter gate results, initial readiness,
viewport/stable-surface timing, graceful exit, and absolute medians only
when **all** requested runs passed and cleaned up. RSS is the sum of sampled
observed owned-process RSS, which can double count shared pages; CPU is the
sampled user+system delta and mean logical cores during the observed interval.
Missing WebKit children, unstable identities, counter denial, incorrect
viewport or unconfirmed cleanup invalidate the aggregate; partial raw
observations remain explicitly incomplete. The CI finalizer revalidates the
exact commit, all gates and recomputes the absolute summary before accepting
a measured report. Only that bounded, sanitized JSON is uploaded, not app
data, screenshots, private stderr, or credentials.

This mode establishes no legacy startup measurement, memory saving, universal
performance or speedup percentage, feature equivalence, long-duration
stability, or Windows/macOS result. Its offline tests include rejection of
incomplete/churned counters, malformed or mismatched receipt, non-exact
viewport, cleanup uncertainty, legacy invocation, and a mock-only namespace
wrapper argument test. They do not constitute native measurement evidence.
Actual independent native results are established only by a validated CI
manifest.

The paired Linux workflow still defaults to explicit manual dispatch after
the actual Ubuntu 24.04 hosted attempt failed normal legacy sandbox startup.
A one-shot, explicitly marked native alternative may run on the standard
GitHub-hosted Ubuntu 22.04 x64 image: push benchmark/workflow changes on the
migration branch with [verify-paired-jammy] in the head commit, or explicitly
choose ubuntu-22.04 in manual dispatch. The image remains available before
its announced 2027-04-17 retirement (see
[runner retirement schedule](https://github.com/actions/runner-images/issues/14254)).
This uses an ordinary nonroot user-namespace capability probe, then the
same pinned unmodified Electron, WebKitGTK 4.1, private namespace wrapper,
three alternating pairs, route/viewport/ownership/counter/cleanup evidence.
No packaged or privileged sandbox helper is replaced, moved, installed
or altered. The first Jammy attempt
([53189112304](https://github.com/zhu748/OpenBrowser/actions/runs/53189112304))
passed ordinary userns, both builds and private loopback preflight, but
recorded zero launches: shared evidence hashing used Python 3.11's
hashlib.file_digest on native Python 3.10. Bounded streaming SHA-256 now
replaces that incompatible API; identical known hashes including a multi-
chunk binary are tested on the native interpreter before the one justified
retry. That failure does not establish legacy sandbox success/failure or
any performance comparison. Failed probe or native sandbox launch is
incomplete, not a waived gate or a reason to retry with reduced security.
The separately named
Wails-only workflow can report absolute native metrics without implying a
comparison.

### Legacy native title provenance

The legacy visual screenshots are Electron-rendered **page** evidence,
not proof of an ordinary sandboxed native X11 window or paired startup.
[Source and artifact review](LEGACY-BASELINE-TITLE-EVIDENCE.md) records
the exact title mismatch and the distinct startup/IPC/data boundaries.
The paired harness validates the source and generated Workbench title and
requires its exact settled native title, unchanged strict ownership and
marker checks. Old D-Bus diagnostic classes cannot establish the cause
or which bus failed. A fresh native run is still required; no comparable
legacy measurement has been established.
