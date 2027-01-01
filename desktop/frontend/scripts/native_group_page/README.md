# Seeded native project pagination acceptance

A short opt-in Ubuntu hosted runner gate, independent of group migration,
browser execution and ordinary visual comparison. Use a branch head commit
containing `[verify-group-page]` (or manual workflow dispatch on the designated
refactor branch). A skipped job is **not** a pass. There is no automatic retry.

The Go fixture calls the actual local settings and profile store APIs to
create a new English/light preview directory, 27 synthetic groups and zero
browser profiles; it refuses any already-existing config directory. The
expected name sequence comes from real `ListGroups`, whose order is by ID.
The production-tagged Wails executable runs under a private Xvfb/DBus session:

1. Verify the owned X11 window by process ID, title and matching AT-SPI frame.
2. Navigate to Project Management and observe the actual first 10 exact
   rows, Total 27, Page 1 / 3, and page input 1.
3. Focus only the unique native page entry within that frame, confirm native
   focus, type 3 and press Return. Observe the exact final seven rows,
   same total, Page 3 / 3 and input 3.
4. Invoke the owned native Previous button. Observe the exact middle ten
   rows, same total, Page 2 / 3 and input 2.
5. Close the native window normally, require zero exit, wait for observed
   descendants to exit, compare all fixture profile metadata byte hashes,
   prove browser-data remains empty, and remove only the disposable tree.

No browser is downloaded, launched or configured. No production user data,
external navigation, release-catalog request, DOM injection, fake Wails
binding, system security change or explicit network request is involved;
OS-level egress is not audited. Artifacts consist only of the phase receipt
and owned, synthetic native client screenshots. Early failure does not
become a pass, and the desktop is not killed by process name. The test is
not a Windows interaction, original/new visual comparison or migration test.

Local fixture tests: from desktop, `go test -race ./frontend/scripts/native_group_page/fixture`.
The workflow installs native prerequisites before entering the actual isolated
scenario. Do not claim native success before the real job completes.

### Optional read-only SQLite equivalence observation

Add `[verify-metadata-sqlite]` to the **same** opt-in commit message (alongside
`[verify-group-page]`), or select the dispatch input. Only after all three
pagination observations are established, use the same window's exact
English Local workspace menu → Migration dry run. Invoke only the unique
button in its named SQLite check card. Require the actual verified marker,
source/candidate schema 2 / 1, 27 groups, 0 active and archived profiles, and
all other receipt counts zero, with the same final normal close and original
metadata byte-hash proof. Each phase is recorded separately; if SQLite fails
after paging, the three observed paging receipts remain, but the combined
workflow is not marked passed. No SQLite store is activated or written. No
second native workspace, build, task or dispatch is required.

### Actual 84c86767 native run

[Run 53196031046](https://github.com/zhu748/OpenBrowser/actions/runs/53196031046)
produced the [original receipt](../../../../docs/refactor-wails/evidence/native-group-page-84c86767.json)
and three native screenshots. The [independent artifact audit](../../../../docs/refactor-wails/evidence/native-group-page-84c86767-artifact.json)
records their exact SHA-256 values and ZIP provenance; no image bytes are
committed here. Real Ubuntu native page 1 displayed the exact first ten
fixture names, Return jumped to page 3 with the exact final seven names, and
Previous displayed page 2 with the exact middle ten. All three had Total 27
and matching page input/footers. Normal window close exited 0, original
fixture metadata byte hashes were unchanged, browser-data remained empty,
and the disposable workspace was removed without cleanup errors.

The combined job is **failure**, independently of those pagination
observations: the subsequent migration page navigation reached its heading,
but the unique check button inside its named SQLite card was not observed.
No check button was clicked or schema/counts verified, so native SQLite UI
acceptance remains unproven. This receipt does not isolate whether the
button itself or its accessible ancestor was absent; it is not evidence of
product conversion failure.

### Independent follow-up for the SQLite observation only

The product source has a named `section aria-labelledby=ob-mi-sqlite-title`,
matching H2, exact English check label, generated Wails binding and an
existing-open-store guard. Previous native pagination already met that store
precondition. Source inspection does not establish which GTK/AT-SPI role,
visibility or ancestry failed in the original observation. Do not loosen the
existing unique button and named-panel click gate on this basis.

Use only `[verify-metadata-sqlite-only]` (or the independent `sqlite_only`
dispatch input) for the follow-up. This creates a single new synthetic
workspace, opens Projects and confirms its first exact ten names and total
27 to establish the normal open-store precondition; it does **not** type a
page, invoke Previous, capture the three pagination screenshots or report
pagination as passed. It navigates to the migration route and invokes at
most one check action if the original strict gate is met. On SQLite failure
only, preserve fixed-label match counts, bounded role enumeration, visibility,
enabled and ancestry classifications (no arbitrary text or paths), plus an
owned synthetic migration screenshot if its heading is confirmed. The
original close and metadata byte-hash gates are unchanged. Diagnostics are
read-only and do not authorize fallback clicks or coordinate input.

Independent SQLite-only [fa460d3f run](https://github.com/zhu748/OpenBrowser/actions/runs/53196704664/job/164734270538),
[raw receipt](../../../../docs/refactor-wails/evidence/native-sqlite-fa460d3f.json),
[artifact 18425020406](https://github.com/zhu748/OpenBrowser/actions/runs/53196704664/artifacts/18425020406):
exact 160,261-byte ZIP SHA-256
`ec2b1bd22ea7394bb75471cbbf670e0ddc3e4c820fd2f8604004d3aca3e8d102`,
owned 1448×960 screenshot SHA-256
`eadf4db68e1dd25f8b91efba341a08b3571acf88f7a4f10ea213da5914c5fcdd`.
The single visible, enabled, uniquely named action exposed enum 43 under the
exact named LANDMARK but its GI role nickname was not the expected string.
The reader never clicked (0 attempts), so no SQLite conversion was observed;
normal window exit and byte-identical synthetic metadata were verified.
The selector now compares only `Atspi.Role.PUSH_BUTTON` directly under the
visible named-landmark ancestry, never the locale/version-specific nickname.
No coordinate click, broadened role set or second attempt.

The strict enum correction was independently verified by the successful
[17384c9e SQLite-only native run](https://github.com/zhu748/OpenBrowser/actions/runs/53197276107/job/164736070982).
[Original receipt](../../../../docs/refactor-wails/evidence/native-sqlite-17384c9e.json),
[independent artifact audit](../../../../docs/refactor-wails/evidence/native-sqlite-17384c9e-artifact.json),
[artifact 18424467343](https://github.com/zhu748/OpenBrowser/actions/runs/53197276107/artifacts/18424467343):
177,492-byte ZIP SHA-256 `e85a031ad6f31554d4426e179915f4e57a7dae4a602382d6e51062f6fc8c63fa`,
owned 1448×960 PNG SHA-256 `c1ea4698d201dbf14f326265933a2949f66948ef0028c67b620efb17bff15302`.
The original strict scope observed exactly one accepted native click and
the actual result: source schema 2 / candidate schema 1, 27 groups, 0 active
profiles, 0 archived profiles, and all four other receipt counts 0. The
window closed normally (exit 0), original synthetic metadata hashes were
unchanged, browser-data was empty, and cleanup succeeded. Pagination was
not requested or repeated. This is one actual Ubuntu read-only observation,
not full persistent SQLite migration, activation, Windows interaction or
user-data migration acceptance.
