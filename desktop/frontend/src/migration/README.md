# Legacy migration: read-only preflight and an optional group-name import

This new preview-only workspace/settings entry uses the existing appearance panel's
project-owned typography, borders, spacing and localized dark/light token strategy.
It does not reproduce a legacy data-migration/apply workflow or claim native
screenshot parity. No legacy archive assets, credentials, or paths are included.

Integration: import `MigrationPage` from `MigrationPage.tsx`, `MigrationBinding`
from `model.ts`, and `migration.css?inline` into the existing desktop shadow root.
Pass the generated real Wails `SelectPreviewMigrationPlan(confirmedSnapshot)` only
if the native method exists. Optional `onBusyChange` lets the shell prevent route
navigation while the trusted chooser/backend inspection is active. The panel
accepts no path, performs no automatic discovery/read on mount, and requests
only `true` after a fresh explicit checkbox and click. Cancellation, invalid
result, rejected transport, and unavailable bridge are separate states. New
selection clears old data; no result is retried, saved or applied automatically.

`model.ts` projects only allowlisted v1 wire metadata from
`internal/legacymigration/plan.go`, `plan_rows.go` and `report.go`. It checks
schema, non-executable plan gates, hash format, bounded safe counts, canonical
row IDs, names and kernel label hints, known enum/issue tokens, unique row refs,
unique available legacy IDs, basic relation/disposition consistency, and matching
report/summary counts. UI issue counts include global and per-record occurrences;
multiple issues can belong to a record. Only group/profile rows remain in the
presentational model (20 per page); extension/assignment records contribute counts
only. Names are ordinary escaped text; no paths, raw payloads, opaque content,
credentials, unknown DTO fields, or native error details are rendered. A returned
checksum is not a signature, permission, or renderer-side recomputation. Actual
SQLite snapshot verification, deterministic digest, permissions, and read-only
inspection are backend responsibilities. The user must still select a verified
separate offline snapshot. The plan itself is never executable. There is no decryption, profile creation,
browser data copying/restoration, kernel mapping or browser execution here.

Synthetic tests (no real user data, file chooser, network or native migration):

```sh
cd desktop/frontend
node --experimental-strip-types --test src/migration/tests/*.test.mjs
```

Tests cover bounds/flags/shape/reconciliation, ignored extra wire fields,
cancellation, malformed receipt, transport rejection, strict explicit consent,
duplicate-click guard, paging, literal names, localized UI transitions, replaced
bridge result invalidation, and no false success/unavailable state. A native
build still needs human verification with a separately created synthetic offline
SQLite snapshot and native chooser; jsdom is not native screenshot verification.


## Optional: adding verified group names to the isolated preview

With the complete native group-stage binding, a successful preflight with eligible
groups exposes a separate action. Use the [offline CLI](../../../cmd/legacy-snapshot/README.md)
to stage the specific groups first. A second native directory picker selects that
staging directory. No paths or row contents are submitted by the renderer. The
native backend reads and verifies the private snapshot, exact plan and canonical
manifest, then returns a short-lived ticket, exact preview rows and manifest digest.
The UI displays 20 rows per page. The affirmative checkbox becomes available after
visiting all pages. A separate click submits the ticket/digest once. Readback
verifies the persisted group list. A stale ticket or ambiguous outcome is not
retried automatically; the original snapshot selection expires after ten minutes.
Selecting again or discarding revokes the old capability. Transient/untrusted native
error messages, local paths, and unknown payload fields are not rendered.

No existing group is merged or overwritten. An exact prior import is recognized
only by persisted provenance, and replay reports modified/deleted groups without
restoring them. Before opting in, keep a separate offline copy of the **preview**
state if you may need to downgrade to an older preview binary: older builds with
strict snapshot validation may not read the optional receipt. The legacy app and
its original database are unchanged. A green synthetic JS or native-boundary test
is not evidence of running the full migration on a real user's files.
