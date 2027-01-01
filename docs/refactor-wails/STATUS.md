# OpenBrowser Wails/React/Go migration status

- Baseline: `main` at `229d6b4c08a5bb81076f5db9eed0b0a7a3cd207d`; clean fresh clone; independent branch `refactor/wails-go-react`. Legacy entry points are unchanged; new code is under `desktop/`.
- Current stage: baseline audit and independent, testable migration slices; not a completed replacement or a release candidate.
- Legacy default entry: `Browserapp/npm start` → `rebuild:ui` → Electron main.js → default Vue workbench. `start:source` is the alternate source renderer, not UI parity evidence. `docs/rebuild/CHANNEL-MAP.md`, `CHANNEL-INVENTORY.json`, `ADAPTER-MAP.json` and historic screenshots are inputs, not current test results.
- Legacy storage: legacy SQLite and WAL/SHM, state storage, and encrypted dual-slot preferences; never use experimental code on the live user data directory. Explicit export import is only a first migration slice.
- Wails is pinned to v2.17.8 (requires Go 1.26+); Node is for building React, not for the new app runtime. Go 1.27.5 toolchain installed from go.dev with published SHA-256 checked. Native Linux host presently lacks GTK3/WebKitGTK development packages; Windows execution has not been verified. Existing `/usr/bin/go` is unrelated; use the installed Go toolchain.
- Keep the old application and users' data intact. Do not replace `main` or release formal installers until all applicable acceptance gates are actually tested.

## Work slices

| Slice | State |
| --- | --- |
| Audit old backend, routes, data, automation, packaging | In progress |
| Reproduce old workbench and screenshot baseline | In progress |
| Wails scaffold / host-bound catalog binding | In progress |
| Official, platform-filtered release catalog with verified digests | In progress |
| React vertical migration (kernel list only) | In progress |
| Explicit encrypted legacy-export migration with tests | In progress |
| Local browser process supervision with tests | In progress |
| Full legacy UI/features, installation transactions, migrations, performance/long-run comparison, Windows installer actual run | Pending |

The experimental application contains no unverified success simulations. Unsupported or unfinished operations must be explicitly unavailable, and no runtime launch may accept arbitrary renderer-controlled executable paths or browser flags. No anti-abuse circumvention or third-party authentication bypass is a migration goal.

## Checkpoint 2027-01-01

- Legacy Electron dependencies and default Workbench build succeeded in isolated checkout. Actual launch blocked before first window by ProcessSingleton socket permission; zero new screenshots. See `desktop/frontend/evidence/legacy-baseline.md`; 41/41 legacy storage/transaction regression checks passed using synthetic data.
- React kernel catalog slice: production Vite build and type check, four catalog unit tests, two built-HTML DOM interaction tests passed. Native Wails binding generation ran successfully; preview now imports generated JS/types. It explicitly disables unimplemented actions and cannot represent complete UI parity.
- Go Wails catalog binding uses immutable app lifetime context; shutdown cancels in-flight catalog requests. Independent audit caught `bindings` build tag/asset build-order issue and context race; corrected and tested.
- Official releases live check (Linux amd64): 6 verified Fingerprint Chromium releases, 10 Camoucat releases. Latest 10 means at most 10 platform-compatible supported packages, not padding. One official 167,293,320-byte Chromium archive fetched and digest verified. Upstream API digest checks integrity, not independent publisher signatures. No full browser launch performed.
- Explicit legacy export import: nine tests across three race runs including old export handler interoperability; preserves inputs, encrypted backup and prevents overwrite. Windows test binary cross-compiled, no native run. Full database/cookies/data-directory migration is still pending.
- Preview Windows x64 PE cross-build succeeded; no installer or Windows actual execution yet. Linux native GTK/WebKit prerequisites unavailable on cloud image. Separate preview-only CI workflow planned. Existing release workflow must not be triggered for this migration.
- Process supervisor and transactional install are being implemented/tested independently; macOS process-stop observation review identified a platform defect and fix is underway. Use only app-owned paths and explicitly installed browser IDs, no renderer-controlled launch paths.
