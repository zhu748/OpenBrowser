# Native preview screenshots (isolated QA only)

This harness drives the built Wails process, not a browser fallback or Vite fixture. Its target is **1448 × 960 physical web-document pixels**, at 100% OS scaling, locale **zh-CN**. Output: four sections × light/dark per OS by default. After proxy catalog integration, `--include-proxies` adds two captures for the exact legacy /agent (proxy IP) route, using the native visible “暂无代理 IP” empty-catalog marker. No proxy is configured, tested, contacted or assigned. `--include-extension-migration` adds the inert empty extension catalog (legacy /extensions) and new migration dry-run landing page (no legacy full-page counterpart). No file chooser or mutation is invoked. `--include-catalogs` adds empty local accounts (legacy /account/list) and inert window configuration references (legacy /templates, expressly not automation /agent-console/templates). `--include-local-api` captures the new read-only loopback API view only while explicitly observed **disabled** (no enable or token action, no comparison with legacy /api-keys). If a runner cannot provide this viewport, a separately named run may request a smaller exact viewport. It requires a new matching legacy artifact; never use the original 1448 × 960 artifact for that run. Three sections correspond to old routes: kernels → /kernels, profiles → /browser/list, groups → /projects/list. Appearance has no full-page old counterpart. The other old routes and all modal/hover/edit states are outside this gate. The manifest declares the requested sections; optional captures cannot silently disappear from comparison.

Use a disposable, interactive CI worker (not a personal desktop), a fresh output directory, and the production build from the same checkout. A separate Go test executable seeds only a **new** settings store for each theme. No real profiles, accounts, installed browsers, credentials, network-location lookup, external fetch, downloads, profile launch or browser automation are used. The only UI actions permitted are local section navigation and opening the workspace settings menu. The script never turns on a debug server. Dependency installation/builds below are preparation; an egress-blocked test desktop can perform the actual capture.

On Windows, the shared visual/performance fixture creates only its new synthetic `config` parent with a protected, inheritable ACL for the current token user, SYSTEM and Administrators. It verifies the actual ACL before seeding; the preview and settings leaves use ordinary inheritance, so the production root permission gate remains active. Existing config paths are refused without an ACL change. Native Windows coverage: `go test -count=1 -v ./frontend/scripts/native_visual/fixture` from `desktop`; tests cover a broad synthetic parent and untouched pre-existing config. This is not a repair tool for real `%APPDATA%`.

## Proposed CI steps (working directory: desktop)

After frontend build/bindings and production-tagged Go build, keep the existing startup smoke test separate. Limit the capture job (e.g. 15 minutes); upload the output directory with the job's always condition, including on failure. Never upload the temporary workspace/profile. No release or main-branch changes are required.

**Ubuntu, X11/WebKitGTK.** Use distro Python 3.11+ so GI packages are available. Match legacy runner fonts; if adding a font for CJK coverage, install it for both builds and record the change before drawing conclusions. Packages below are test tooling on the disposable runner.

```sh
sudo apt-get update
sudo apt-get install -y xvfb xauth dbus-x11 openbox wmctrl xdotool x11-apps imagemagick \
  gir1.2-gtk-3.0 gir1.2-atspi-2.0 at-spi2-core libatk-adaptor python3-gi python3-pil
go build -o "$RUNNER_TEMP/visual-fixture" ./frontend/scripts/native_visual/fixture
dbus-run-session -- xvfb-run -a -s '-screen 0 1920x1080x24 -dpi 96' sh -eu -c '
  openbox >/dev/null 2>&1 & wm=$!
  trap "kill $wm 2>/dev/null || true" EXIT
  /usr/bin/python3 frontend/scripts/native_visual/capture.py \
    ./OpenBrowser-preview "$RUNNER_TEMP/visual-fixture" "$RUNNER_TEMP/native-ubuntu"
'
```

**Windows, interactive WebView2.** Use Python 3.12 (x64), a 100%/96 DPI desktop, ideally 1920×1080. Requires WebView2 Runtime and an interactive window station. Use the same runner image as the original comparison. Do not adjust anyone's display settings. The optional temporary mode change is restricted to GitHub-hosted single-monitor Actions workers: it enumerates supported modes, tests them with Win32 before applying, does not persist to the registry, and restores the previous mode in a finally block. Leave that option off on all other machines.

```powershell
python -m pip install pillow pywin32 pywinauto==0.6.9 psutil
go build -o "$env:RUNNER_TEMP/visual-fixture.exe" ./frontend/scripts/native_visual/fixture
python frontend/scripts/native_visual/capture.py .\OpenBrowser-preview.exe "$env:RUNNER_TEMP/visual-fixture.exe" "$env:RUNNER_TEMP/native-windows" --allow-temporary-display-change
```

## Exact-size fallback for constrained Windows CI

The initial Windows runner exposes a maximum observed client/document size of 1028 × 749 at 96 DPI. If enlarging the display through a supported temporary mode fails, run a new capture at **1000 × 700** (or another explicitly selected size that fits) and preserve the failed 1448 × 960 manifest. Do not silently continue a canonical run with a smaller image.

```powershell
python frontend/scripts/native_visual/capture.py .\OpenBrowser-preview.exe "$env:RUNNER_TEMP/visual-fixture.exe" "$env:RUNNER_TEMP/native-windows-1000x700" --viewport 1000x700
# On an identically configured runner, with the verified original old checkout and workbench build:
node frontend/scripts/baseline-legacy.mjs "$env:GITHUB_WORKSPACE/legacy-baseline/Browserapp" "$env:RUNNER_TEMP/legacy-windows-1000x700" 1000x700
# Artifact-consuming verification stage: inspect and verify artifact identity and pin its actual manifest bytes.
$alternateHash="<verified SHA-256 of fresh legacy-windows-1000x700 manifest>"
python frontend/scripts/native_visual/compare.py <same-size-legacy-directory> <same-size-native-directory> <new-report.json> --legacy-manifest-sha256 $alternateHash
```

The canonical manifest fingerprints remain mandatory for 1448 × 960. The alternate manifest pin cannot override them. The alternate artifact must come from the same old source commit, OS, architecture, locale, and dimensions; compare checks all of these. Its report is evidence for that viewport only. Retain the canonical baseline unchanged. CI artifact verification and comparison should use exact byte hashes, not a JSON file that was reserialized.

## What is measured

* Windows: UI Automation inside the exact Wails process HWND; UIA Document bounds and Win32 client/outer sizes at 96 DPI; PrintWindow requests only that window's client pixels.
* Linux: workspace appearance navigation uses the exact accessible “本地工作区菜单” and “设置” names. WebKitGTK may expose an ARIA popup button as AT-SPI ComboBox (only accepted with popup/expandable state and not editable), or as a push/menu button. Invoke a named AT-SPI Action once, wait for the real menu entry, then verify the appearance page's own visible marker. No coordinates, global keyboard fallback, JavaScript or DevTools. Failure records bounded owned-frame accessibility diagnostics (known labels; redacted other names; role/state/action identifiers only, not text/values).
* Linux: PID + title must match the X11 window and AT-SPI frame. X11 xwd captures only the owned drawable; crop uses AT-SPI WebKit document extents, excluding GTK client-side decoration. X11 window-manager frames are never captured.
* On both, resize the window until the **document** fits; do not resize or synthesize pixels. Save the source geometry, crop, binary architecture/SHA, checkout commit, route marker, observed luma, and screenshot SHA in manifest.json. The chrome around the web document is excluded exactly as in the old Electron page screenshots. OS window title bars need another baseline.
* Each page must expose a known visible Chinese marker; lists must finish loading and show the empty-state marker. The requested theme is seeded through the backend; reject blank, wrong-tone, unstable or wrongly sized surfaces. A luma check is not proof that every widget adapted its palette correctly. No fallback to a whole-screen image, DOM rendering, mocked host, guessed coordinates or scaled/partial match. Missing UIA/AT-SPI, clipped/blank accelerated WebView, unsupported scale, startup or other failures remain visible in the manifest and fail the run. Shutdown waits up to 15 seconds, and on Windows psutil observes children of the launched process before requesting close, waits up to 25 seconds for release, then allows bounded retries of isolated workspace deletion. No process is killed by name or arbitrary PID. Only the directly launched Wails process is terminated if necessary. Residual locks or graceful-shutdown failures are recorded in a separate cleanupErrors field and fail the run without invalidating already collected pixels.

## Compare and review

Use unmodified artifacts from the verified old Windows/Ubuntu capture at **229d6b4c08a5bb81076f5db9eed0b0a7a3cd207d**. The original manifest byte hashes are pinned in evidence.py. Run per OS; folders must directly contain their manifest and PNGs.

```sh
python frontend/scripts/native_visual/compare.py /path/to/legacy-same-os /path/to/native-same-os /new/location/comparison.json
go test ./frontend/scripts/native_visual/fixture
python -m unittest discover -s frontend/scripts/native_visual -p 'test_*.py'
```

The comparison refuses platform/architecture/locale/scale/revision/size/hash mismatches and ambiguous route entries. It reports unmasked full-frame mean absolute channel difference (0–255) and fraction of pixels where any RGB channel differs by more than 16. A nonzero number may reflect fonts, rendering engines, known empty-state fixture differences, expected product changes, or genuine UI regressions. A successful exit means evidence was collected and matched, **not** that the UI is equivalent. To include proxies, enable the capture flag on a build containing both the backend and React integration; compare automatically uses the manifest’s declared extra section and its pinned original /agent images. Review the paired original PNGs at native size (sidebar width/alignment, header, controls, table density, typography, color). Report any missing routes/states and unmet parity explicitly; do not count synthetic test images as evidence.
