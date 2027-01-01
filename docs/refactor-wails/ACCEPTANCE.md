# Migration acceptance gates (not a release checklist waiver)

Scope: isolated `refactor/wails-go-react` branch only. Existing production branch and data remain untouched. A slice passing its unit tests does not certify the entire product. Test on synthetic or explicitly exported data; never migrate a real profile by default. The new preview is not feature-complete.

| User gate | Current status / evidence | Required next evidence |
|---|---|---|
| 1. React/TypeScript frontend | Partial: catalog/install, profiles/groups, appearance/local API, proxy/account metadata, extensions inventory and migration dry run | Translate remaining owned routes, menus, dialogs, themes, languages; test all states |
| 2. Wails native desktop | Generated bindings and Windows PE cross-build verified; Ubuntu native Wails build and Windows real preview window startup/close passed on second CI checkpoint | Recheck newest commit; actual Linux and macOS application startup/close where supported |
| 3. Go core backend | Partial: catalogs, installations, profile/group stores, process supervision, metadata/account/template stores, read-only migration planner | Safe linking lifecycle, supported preferences, remaining functions |
| 4. Existing UI & interactions | Fresh legacy 80 verified captures; native preview Windows and Ubuntu each 18/18 at runs 53172381230 and 53173236124; 36 exact native images verified per run, later color differences improved, no parity claim, measured visual differences; not certified | New native screenshot comparison at each viewport, UI state, language, theme; expand old baseline to modals and seeded states |
| 5. Business feature parity | Partial only | Map legacy routes and preserve supported functionality; honest unavailable states |
| 6. Fingerprint Chromium integration | Windows real native short-path startup/cleanup passed; Linux fails closed on sandbox/user-namespace prerequisites | Real local browser startup/close through verified managed generation, privacy-only supported settings |
| 7. Camoucat integration | Linux native browser liveness & cleanup passed twice; Windows elevated CI blocked by safe host gate | Same as above, including platform package differences |
| 8. Random UA/custom configuration | Not migrated; do not introduce anti-abuse evasion logic | Distinguish legitimate privacy and compatibility settings, expose only supported benign capabilities |
| 9. Stable persisted environment | Go isolated native profile stores exact family/tag/digest, revision tests | App-level lifecycle and repeated restarts, settings persistence |
| 10. Unsupported options | Not yet audited across full UI | Capability matrix; explicitly disabled unsupported options |
| 11. No runtime patch pile | New code currently avoids legacy runtime injection | Validate full supported runtime and remove old dependencies only after migration |
| 12. Latest 10 eligible versions | Catalog tests and live Linux official result 6 Chromium/10 Camoucat (no padding) | Native per-platform release list and historical installed retention |
| 13. Install/update/rollback | Backend verified archive/cache/full-tree, resume, immutable install, version pins & COW rollback; UI install/cancel/update/rollback; stopped-data backup/staged restore; 12 process-crash boundary cases; Windows preview installer verified | Native installer validation, deliberate version-change UX, safe profile backup and rollback |
| 14. Shared kernel install | Content address and immutable store with tests | Launch multiple environments from one verified generation without copying install |
| 15. Safe existing data migration | Explicit encrypted v1 export/import, offline SQLite/WAL consistent backup/restore interoperable, read-only data plan and native chooser tested on synthetic data | Complete offline SQLite/WAL/encrypted records/config/user directory migration with restore drill |
| 16. Browser failure isolation | Harmless local process exit, normal stop/race and hard-host-crash watchdog tests | Real browser process failure, native host crash recovery, no arbitrary PID cleanup |
| 17. Long-run and concurrency test | Go races and repeated unit/child-process tests | Multi-environment long-run workload, crash/restart and resource metrics |
| 18. Full feature regression | Selected new unit/DOM and old storage test evidence | All supported feature routes, real native workflow and baseline issues separated |
| 19. Multi-round code review | Independent audits reproduced/fixed concrete problems | Continue to no major defects across completed scope, record limitations |
| 20. Remove redundant dependencies | Isolated new Go/React/Wails module avoids Electron runtime | After cutover only, evaluate and remove legacy runtime/dependencies against feature matrix |
| 21. Windows installer & actual run | Preview PE cross-build; Native preview window passed on second/sixth CI; unsigned independent NSIS preview installer native install/window/close/uninstall and preservation passed in run 53170747590; verified ZIP/EXE hashes | Repeat latest branch artifact and real standard-user target-machine acceptance; signing/release remains out of scope |
| 22. Other platforms | Linux actual archive verification and native Wails build; Go cross-compilation | Native builds and UI launches where environment supports them |
| 23. Documentation | STATUS, module readmes, this matrix | Full architecture, setup and migration guidance, updated CI results |
| 24. Performance & stability comparison | No comparative claim. Actual paired Linux run 53173236166 isolated and built both, stopped before eligible measurements because legacy native sandbox helper was misconfigured; separate Wails-only absolute measurement CI pending | Proper native-sandbox prerequisites on a disposable dedicated environment, controlled identical hardware/data/workflows, separate host/browser resource use and repeated trials |

Keep this matrix current as evidence arrives. Missing native test conditions are not equivalent to a passing test. Do not publish a release or replace main without explicit user approval.
