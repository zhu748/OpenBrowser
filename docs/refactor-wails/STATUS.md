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

## Second checkpoint (implementation, tests, remote preservation)

- Remote independent branch created; first six content-equivalent commits synced via GitHub connector and verified by git ls-remote. Local and remote commit SHA differ because API commits have server-generated metadata, but the tree hashes matched at each step. No main changes or release.
- Installed kernel catalog/cache/store now verifies both archive SHA-256 and every extracted file tree, stages safely, syncs files, publishes immutable generations, supports partial resume, two-phase version pin/rollback, and distinguishes corrupt/unverified inventory entries and post-publication durability uncertainty. Same bytes under a conflicting tag fail closed. Real official Linux Chromium and Camoucat archives were fetched, verified and installed into disposable test-only storage, including full tree revalidation. Neither browser was launched. Cross-built Windows and macOS tests; native execution and storage power-loss validation remain pending.
- Preview root is separate from the legacy config; Linux/macOS reject unexpected owner or group/other-writable root and parent. Windows native ACL validation remains a gate.
- Profile/group Go store now has revision locks, atomic updates and immutable release digest persisted with family/tag. It refuses schema 1 or records missing exact digests; experimental storage has not been released. Profile list projection omits data-directory IDs. Wails create/rename bindings only accept verified installed generation IDs, never paths or flags; the current React profile view remains read-only.
- User-visible preview integration: kernel catalog and read-only environment/group list, actual generated Wails bindings. In-progress kernel install controls will handle explicit beta opt-in, cancel/progress, per-item integrity and publication uncertainty; no activation or launch from install.
- Safe process supervisor: normal close/reap and concurrent admission tested using harmless local children. macOS waitid bug fixed via kqueue, cross-compiles only. Native host hard-crash recovery remains an open launch gate; watchdog work in progress.
- Current explicitly open acceptance: full original shell and all supported management pages, safe profile CRUD UI/launch integration, legacy SQLite/full browser data migration, actual screenshot baseline/visual parity, supported privacy configuration boundaries, security supply-chain/release freshness, OS-native runtime, install/update/rollback UX, performance and long-run tests, Windows installer & execution. The independent preview is not a completed replacement. No final release is authorized.

### Native runtime smoke (Linux cloud)

Both verified installed browser executables reported their expected versions: `Chromium 158.0.8127.107` and `Camoucat 159.0-beta.54`. Actual headless blank-page attempt with fresh disposable profiles did **not** pass: Chromium ProcessSingleton reported socket permission denied (exit 134), Camoucat reported “Could not find profile folder” (exit 1), despite pre-created disposable directories and a second check using its alternate launcher. `DISPLAY` is unset. No sandbox bypass was used. These failures do not establish whether a normal desktop launch will succeed; native Windows/Linux UI remains an acceptance gate. Do not infer real-browser stability from the successful archive installation/version checks or synthetic process tests.

### First remote CI and additional process tests

[Preview CI run 53165374135](https://github.com/zhu748/OpenBrowser/actions/runs/53165374135) succeeded on Ubuntu (Go tests/race/vet, generated Wails bindings, React build/tests, legacy export interoperability, native Wails Linux build with GTK/WebKitGTK). Windows Go tests failed on fixture executable TempDir cleanup, so the native Windows window check did not run. A hard-link to the running test executable is a confirmed fixture defect: even a Windows test that never launched a subprocess failed to remove the hard-linked image. The fixture must be copied and real Windows Job descendant cleanup must be independently confirmed before rerunning.

Linux POSIX private watchdog now observes manager EOF, retains a profile lease and cleans owned child group, uses subreaper confirmation and retains a recovery marker on uncertainty. Native Linux hard-SIGKILL host recovery tests passed with harmless subprocesses; simultaneous watchdog death stays blocked rather than signaling persisted PIDs. Actual macOS/Windows execution remains unverified. Integrated Wails preview launcher resolves profile revision and immutable verified generation under the same business lock and accepts no executable paths, free-form flags or automation commands from renderer. Synthetic launch binding fixture tests passed; actual browser startup remains not demonstrated.

React UI added verified install inventory/actions and local profile/group create/rename; 4 catalog unit cases and 15 build/DOM cases passed before adding explicit launch controls. Native visual regression is still blocked on fresh default Workbench screenshots.

### Continued checkpoint

- Linux host-crash fixture tests confirmed safe cleanup and restart of owned synthetic browser process trees. Added Windows Job active-count wait, independent copied test image, persistent recovery marker and an explicit cleanup-unconfirmed state. Real Windows re-run [53166393882](https://github.com/zhu748/OpenBrowser/actions/runs/53166393882) completed successfully on both Windows and Ubuntu, including real Windows GUI preview window launch and close (commit `ac4f7fc1437a1f09db8c81cd7cb1638d0c994bb7`, not later changes). Snapshot code acquires the same stopped-data lease; it refuses uncertain recovery rather than guessing an old PID.
- Separate legacy screenshot job [53166393954](https://github.com/zhu748/OpenBrowser/actions/runs/53166393954) launched against the fixed main baseline, with disposable data on Windows and Ubuntu. Outputs will be treated as fresh evidence only after the manifests are inspected.
- Go preview preferences persist system/light/dark and system/zh-CN/en/ru, optimistic revision and atomic write; tests include cross-process locking, malformed state, interrupted writes, no-ops, races. Wails and React settings use explicit save, never persist resolved OS defaults automatically. Settings and profile store remain separate from Electron data.
- Go stopped-profile backup and staged restore primitive uses the same browser lease, exact profile/generation, bounded quota and full content/metadata verification; no live overwrites or automated restore swap. Linux race tests and foreign Windows/macOS cross-builds pass; backups remain private; native ACL/power-loss validation remains pending.
- React launch/stop controls use only profile ID + revision, status only reflects supervisor observation; unconfirmed command/cleanup cannot auto-retry. Current core tests pass on Linux using synthetic processes and Wails bindings; native browser headless startup failures remain separate from verified version and install results.

### Fresh legacy visual baseline succeeded

Native CI [53166393954](https://github.com/zhu748/OpenBrowser/actions/runs/53166393954) succeeded on Windows and Ubuntu. Each archived result carries 40 screenshots (20 routes × 2 themes, fixed zh-CN locale and 1448×960 content viewport), zero capture errors, and commit `229d6b4c08a5bb81076f5db9eed0b0a7a3cd207d`. Both ZIP SHA-256 values matched the GitHub artifact digests; every PNG matched its recorded manifest hash. The two manifests are preserved in `docs/refactor-wails/evidence/`. Actual screenshots are downloadable as the CI artifacts; they were also saved locally for design comparison. This establishes a fresh page-level old UI baseline, not a new UI comparison, modal/interaction parity, or all languages/viewport coverage. The next highest-priority React work is reproducing the existing sidebar/header and content geometry from these actual references, without reproducing restricted third-party source assets or inventing data.

### Further verified backend and UI slices

- Offline SQLite migration primitive: explicit frozen copied cohort only, correct handling of WAL + SHM without opening or modifying a live source, private staged SQLite Backup API/restore, exact row/relationship/BLOB recovery on synthetic old schema, source main/WAL/SHM hash stability, strict incomplete/damaged/unknown source refusal. Modernc pure-Go SQLite pinned with source licenses and module checksum; nine tests ×3 race and non-CGO, module verify, vet and foreign test cross-builds passed. Full live-data migration, credential key-ring migration and cross-domain consistency remain pending. Do not attach or share raw SQLite backup files.
- Latest preview front end now includes local explicit creation/rename, safe supervised start/stop and uncertain-cleanup status, appearance preferences, actual generated Wails bindings, and 4 catalog unit + 20 built/DOM + 8 appearance unit/DOM tests succeeded on Linux. Latest commit still requires fresh CI; only second checkpoint native run already passed.
- New work in progress: faithfully rebuild default Workbench shell using verified old native screenshots and owned project assets; build a new native screenshot comparison harness, do not claim parity until verified. Keep unsupported operations explicit, preserve the original Electron app, no formal release or main modification.

Third remote CI [53166924145](https://github.com/zhu748/OpenBrowser/actions/runs/53166924145) caught Windows `TestAtomicVisibility` sharing-violation while a raw reader opened the settings file during native atomic replacement. Corrected compatible Windows read sharing (including FILE_SHARE_DELETE), bounded retry only for ERROR_SHARING_VIOLATION where appropriate, and added specific Windows-only regression tests; still asserts complete, monotonic, exact preference snapshots, no ignored corruption. Linux race/vet and Windows cross-compile pass; native rerun required. Earlier second CI Windows/Ubuntu result remains valid for its exact checkpoint. SQLite snapshot module, shell and native screenshot comparison are continuing independently.
