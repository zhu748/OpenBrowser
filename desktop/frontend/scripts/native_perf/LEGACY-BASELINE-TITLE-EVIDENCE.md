# Legacy page baseline vs. strict native paired measurement

This review distinguishes the **legacy Electron rendered-page image
baseline** from the separate normal-sandbox native desktop measurement.
They are not interchangeable evidence. No legacy settings, authentication,
network policy or sandbox protections are changed by the title correction.

## Rechecked historical evidence

Both local original legacy ZIPs were independently re-read, all 40 PNG
members per platform matched the embedded manifest SHA-256 and were
1448 × 960 pixels, and the manifest bytes matched the repository's
archived evidence. Both identify pinned legacy commit
`229d6b4c08a5bb81076f5db9eed0b0a7a3cd207d`, Electron 43.8.8, synthetic
empty workspace, zh-CN.

| Legacy page artifact | ZIP bytes | ZIP SHA-256 | Manifest SHA-256 | Images |
|---|---:|---|---|---:|
| Ubuntu | 3,371,821 | `9fc2c1d6565ce357536566ece8c842aed2f70fbcff52e98ba887e7739faed876` | `6e6d589eb03d8168661a327a90d756dcf4c238c2cf1ee511b368f019e0a4424f` | 40 |
| Windows | 4,037,160 | `2b2b71f4537ae4b1b5919da5d612ad12f4f189cbd2210887e0a22d6575c45821` | `1a51f1cc749b825ba437b86b076dd1652d1c2e87c1a0122720aa5a0b9e148393` | 40 |

These are genuine Electron-rendered page images. The legacy baseline
does **not** verify an OS-owned visible X11 frame or ordinary Linux browser
sandbox: the pinned
`Browserapp/rebuild/source-visual-selftest-helpers.cjs`
`launchVisualApp` runs Playwright's Electron API and uses headless Ozone,
nonstandard sandbox-disabled and GPU-disabled Linux capture settings. The
baseline then uses `app.firstWindow()`, renderer route navigation, CSS
viewport and Playwright page screenshots. This is a **historical test
limitation**, not a procedure to reuse or an acceptable substitute for
normal native measurement. Neither Windows nor Linux legacy page captures
provide the strict paired measurement's process ownership, counters or
graceful-close proof.

## Differences seen in source

| Boundary | Legacy rendered-page baseline | Strict paired native measurement |
|---|---|---|
| Build/entry | Pinned checkout, ignore arbitrary npm scripts, pinned Electron installer, `rebuild:ui -- --dev`; Playwright launches the real Electron app with workbench renderer | Same pinned build procedure and compiled Workbench; direct native Electron executable with exact app root; separately built clean production Wails |
| Initial data | Fresh temporary directory, isolated key file; workbench creates defaults, route navigation via renderer bridge | Fresh run-specific HOME/XDG/tmp and root, explicit synthetic encrypted defaults using old provider, fixed close=exit and local API disabled; no old data import; Wails fixture independently seeds light theme |
| Display and route | Linux Xvfb wrapper, page-level headless capture with renderer route and viewport directly selected | Namespace-private Xvfb, 96 DPI, software GL, Openbox, actual X11 drawable; exact owned-PID/title window and one corresponding same-PID AT-SPI frame, then visible native navigation/markers; legacy initial /browser/list vs Wails kernel page |
| Network / IPC | Temporary data but no report of strict external-egress or host IPC isolation | Verified separate net/PID/mount, loopback only, private /tmp and /run, no inherited credentials, real nonroot uid, private session D-Bus and display. No host system IPC socket passthrough. |
| Native sandbox | Linux page-capture harness did not exercise ordinary browser sandbox | Native application sandbox remains required; failure must stop, never use the visual harness's sandbox settings |
| Measurement | Page screenshot hashes, not idle RSS, CPU or startup comparison; close/remove fixture without strict ownership receipt | Same scoped native observer, owned descendants, exact geometry and settled pixel/marker gates, bounded idle sampling, cleanup required before any eligible pair |

The pinned `main/user-data-path.js` uses the explicit user-data override;
the paired seed uses the pinned `credential-crypto.js` and
`rebuild/local-store.js` and the same in-process synthetic master-key
configuration for seed and app. Old plain Node seed writes the provider's
ordinary encrypted format, which the old Electron reader recognizes.
This is a source-level compatibility check, not a native startup receipt.
The first screen's root route is /browser/list in the old workbench
(`frontend/src/workbench/routes.mjs` and `bootstrap.mjs`). Both flows use
the same `workbench` entry rather than the standalone source renderer.

## Exact native window-title correction

Pinned `Browserapp/main.js` constructs a native BrowserWindow with initial
title `OpenBrowser v${app.getVersion()}`. It then loads the local
Workbench document; its pinned `Browserapp/frontend/workbench/index.html`
defines the actual title **OpenBrowser 工作台**. The build function
`Browserapp/frontend/build-workbench.cjs:assemble` copies the workbench
directory into `roxy-ui` and edits stylesheet links/HTML head, not this
title. The old window startup presents it after the ready/document gates,
and has no explicit page-title-update prevention in the selected startup
source. The [Electron BaseWindow options documentation](https://www.electronjs.org/docs/latest/api/structures/base-window-options)
specifies that an explicit loaded HTML title overrides the constructor
default. The [BrowserWindow documentation](https://www.electronjs.org/docs/latest/api/browser-window)
also describes the page-title-updated event and default native-title update.

The earlier paired harness expected the constructor default, which is not
the settled document title; its X11 and UIA exact-title lookup could miss a
successfully rendered workbench. The correction validates **both** pinned
source index and actual generated `roxy-ui/index.html` before admission,
requiring a single explicit title in the head matching the exact pinned
literal. Rechecks before each legacy launch reject drift or inconsistent
artifact metadata. The expected title is then passed to the unchanged
strict native adapter on Windows or Linux; **no generic title fallback**.
Wails expected title, exact PID/XID/HWND/AT-SPI selection, route markers,
geometry, egress/sandbox and cleanup proofs are unchanged.

This is a deterministic source/platform mismatch in the observer, not
proof a native window actually existed in the failed Jammy run. The
native branch must still be demonstrated under normal sandbox conditions.

## What the failed reports establish (not inferred)

The earlier Ubuntu 24.04 report
`docs/refactor-wails/evidence/native-performance-linux-attempt1.json`
shows first legacy launch exiting before window (signal 5) with the
bounded SUID sandbox misconfiguration diagnostic. Zero eligible pairs.
Jammy attempt 2 had an earlier Python preparation failure and zero launches.
[Jammy attempt 3](https://github.com/zhu748/OpenBrowser/actions/runs/53190105052),
exact preview `33604adc…`, archived
`docs/refactor-wails/evidence/native-performance-linux-jammy-attempt3-33604adc.json`:
ordinary user namespace prerequisite and loopback preflight passed. The
first legacy process reached launch but the combined X11 title/owned
AT-SPI frame gate timed out, cleanup was unconfirmed (killed by the
bounded supervisor), no initial-ready observation, no page samples,
no Wails attempt. The only bounded application diagnostic class is
D-Bus connection failure.

The wrapper uses `dbus-run-session` and propagates its private session
address through the child environment. It deliberately hides the standard
host system bus socket with a private /run. Official
[dbus-run-session](https://dbus.freedesktop.org/doc/dbus-run-session.1.html)
and [D-Bus specification](https://dbus.freedesktop.org/doc/dbus-specification.html)
distinguish the session address environment variable and system-bus
well-known socket. The report classifier matched the broad text
`failed to connect to the bus`; it contains neither which bus nor
whether the message was fatal. It therefore does not establish broken
session D-Bus, a missing actual X11 window, or real root cause.
No host bus, network route, sandbox flag or privileged helper is changed.
A further narrowly bounded native attempt on an eligible disposable
runner must verify the corrected title and normal native admission before
measurement; do not compare incomplete or non-equivalent numbers.
