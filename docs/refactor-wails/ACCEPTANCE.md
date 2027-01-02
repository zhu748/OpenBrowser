# Migration acceptance gates (not a release checklist waiver)

Scope: isolated `refactor/wails-go-react` branch only. Existing production branch and data remain untouched. A slice passing its unit tests does not certify the entire product. Test on synthetic or explicitly exported data; never migrate a real profile by default. The new preview is not feature-complete.

[Current architecture and Wails v2/v3 decision](ARCHITECTURE.zh-CN.md). [Current Chinese crosswalk to the original 30 acceptance gates](GATES.zh-CN.md). [Final round-6 delivery report (`be0a8366`)](FINAL-REPORT.zh-CN.md).

**Round-6 update (2027-01-02):** All non-soak Linux x86_64 dual-kernel tests (SIGKILL crash recovery, multi-tab + SHA-256 download + proxy disconnect/reconnect, real `localapi` HTTP + full app restart persistence, real dual-version backup→upgrade→rollback for both `150 ↔ 158` and `beta.48 ↔ beta.54`), 20/20 native Linux captures, and a 3-pair same-machine Electron vs Wails idle benchmark are complete; see [FINAL-REPORT.zh-CN.md](FINAL-REPORT.zh-CN.md). 8h/24h soak tests remain intentionally unrun per user instruction.

**Resumed checkpoint from `17114c3b`:** [current additions and separate evidence categories](RESUME-2027-01-01.zh-CN.md). Numbers and links in the historical baseline matrix below refer to their recorded commits, not to the new executable.

**Measured since that baseline:** [four native install/pin/rollback cells](evidence/version-pair-d1c53618.json);
[Windows Chromium 50 actual starts/stops and separate failed UA cases](evidence/native-loopback-d1c53618.json);
[isolated Ubuntu Camoucat 50 actual cycles](evidence/camoucat-summary-d1c53618.json) (10 solo, 40 with one peer);
[40 native empty-state screenshots and 28 comparable pairs](evidence/native-visual-d1c53618.json).
These are distinct checks at d1c53618, not a 5/10/20-browser load, 8-hour soak, full UI match, data downgrade, or random-UA certification.
The resumed group-name-only import and steps are documented in the [user guide](USER-GUIDE.zh-CN.md) and [offline CLI guide](../../desktop/cmd/legacy-snapshot/README.md).

| User gate | Historical baseline evidence | Required next evidence |
|---|---|---|
| 1. React/TypeScript frontend | Preview routes and key safe actions implemented; 203 frontend tests pass at 130-commit checkpoint | Full original page/dialog/seeded-state parity not certified |
| 2. Wails native desktop | Native Windows window start/close, Ubuntu native build and both actual renderer capture suites passed on 130-commit run 53178093260 / 53178093255 | macOS native application and real target machine still need verification |
| 3. Go core backend | Catalogs, immutable install, profile/group stores, supervision, archive, atomic inventory, metadata stores, private backups, read-only migration planning/capability reports; 17 package Linux race suite and actual Windows tests pass | Full safe business parity, migration/apply and supported preference validation incomplete |
| 4. Existing UI & interactions | Latest 130-commit Windows and Ubuntu 20/20 each, exact hashes and 1448×960 verified; original baseline retained, no pixel-parity claim | Expand safe seeded/modal and locale states; remaining observed visual differences |
| 5. Business feature parity | Partial: favorite/remark, account/proxy/template/extension metadata, local backup/verification, reversible archive and explicit empty group deletion, exact active snapshot | Unsupported and unverified features remain disabled; not a full substitute for original |
| 6. Fingerprint Chromium integration | Previous Windows real native short-path startup/cleanup passed; latest native Windows publication regression passed; Ubuntu normal sandbox prerequisite blocked actual Chromium | Real managed lifecycle on other eligible native hosts, no sandbox bypass |
| 7. Camoucat integration | Latest Linux amd64 exact v159.0-beta.54 official archive and 25 runtime phases actually passed in isolated native two-profile test; Windows elevated CI blocked safe host gate | Normal non-admin Windows native execution and macOS verified native packages |
| 8. Random UA/custom configuration | Not migrated; do not introduce anti-abuse evasion logic | Distinguish legitimate privacy and compatibility settings, expose only supported benign capabilities |
| 9. Stable persisted environment | Exact family/tag/digest and revision tests; isolated Linux two-profile same-generation restart and pins unchanged, Windows application settings persistence | Broader repeated lifecycle across supported native platforms and real use |
| 10. Unsupported options | Exact installed-generation static compatibility report labels unreviewed and unconfirmed support; renderer deliberately has no enable/apply controls | Verify supported benign capabilities on exact artifacts; no inferred support |
| 11. No runtime patch pile | New code currently avoids legacy runtime injection | Validate full supported runtime and remove old dependencies only after migration |
| 12. Latest 10 eligible versions | Catalog tests and live Linux official result 6 Chromium/10 Camoucat (no padding) | Native per-platform release list and historical installed retention |
| 13. Install/update/rollback | Verified archive/cache/tree, immutable pins and rollback/backup UI with synthetic recovery cases; Windows stage rename regression corrected and native 111/130 suite passes | Real native version change/rollback and backup restore drills beyond synthetic scope |
| 14. Shared kernel install | Actual Linux amd64 isolated two synthetic profiles used one verified Camoucat generation; separate directory and processes, peer remains alive during stop/restart, final exact tree/pin and cleanup proofs (run 53178093317) | Other eligible engines/OS, larger/longer benign workloads not covered |
| 15. Safe existing data migration | Synthetic offline SQLite/WAL snapshot backend, read-only verified planner and chooser; descriptor-bound recovery and Windows/Linux tests. Snapshot creation not bound to UI until process resource proof | Verified real user data and cross-domain migration/cutover remain unimplemented; no credentials import or apply, preserve old app |
| 16. Browser failure isolation | Synthetic process/crash tests plus actual isolated Linux two profile independent stop/restart and owned shutdown | Actual native failure/host crash and larger workload on eligible platform |
| 17. Long-run and concurrency test | Go races, synthetic process tests, actual native two-profile local lifecycle | Not a long-run/high-concurrency guarantee; larger bounded workload and metrics |
| 18. Full feature regression | 203 frontend tests; 17 Go packages; 43 native policy helpers; 130-commit Windows+Ubuntu general CI, visual CI, installer and shared generation all passed | Real full original functionality, data, workflow parity not certified |
| 19. Multi-round code review | 130 code/evidence checkpoint commits with independent reviews/fixes, clean archived regression, four actual green native workflows | No known failing completed-scope gate; external platform and migration blockers remain |
| 20. Remove redundant dependencies | Isolated new Go/React/Wails module avoids Electron runtime | After cutover only, evaluate and remove legacy runtime/dependencies against feature matrix |
| 21. Windows installer & actual run | 130-commit real native Windows application, installer startup/settings/close/uninstall data preservation passed; [verified unsigned package](https://github.com/zhu748/OpenBrowser/actions/runs/53178093256/artifacts/18417376917) (SHA in guide) | Target real user machine, signing and official release remain out of scope |
| 22. Other platforms | Ubuntu native Wails window and Linux exact Camoucat native test passed; macOS cross-build checks | macOS native application/runtime and ordinary eligible other OS kernels not tested |
| 23. Documentation | Current STATUS, USER-GUIDE.zh-CN, acceptance matrix and exact raw receipts committed | Maintain when further verified changes occur |
| 24. Performance & stability comparison | No comparative claim. Paired Linux run 53173236166 blocked at the ordinary legacy sandbox prerequisite; actual Wails-only 53175486151 measured 3/3 isolated native runs (median first marker 639ms, exact kernel viewport 1509ms, observed idle tree RSS ~451 MiB); see raw evidence | Proper native-sandbox prerequisites on a disposable dedicated environment, controlled identical hardware/data/workflows, separate host/browser resource use and repeated trials |

Keep this matrix current as evidence arrives. Missing native test conditions are not equivalent to a passing test. Do not publish a release or replace main without explicit user approval.
