# Profiles / projects (migration preview)
This is a partial React migration of the old workbench profile and project
tables. The normal profile and project tables render from ListProfiles and
ListGroups only when both Wails bindings exist. The preview supports basic
creation and name/group edits with explicit user save. It does not perform
deletion, legacy data access, automation, or downloads. The process controls
only request a preview profile start/stop using the existing ID and revision,
and display observations from its supervisor.
The UI requests both arrays together, publishes only validated successful reads,
and keeps the last successful snapshot clearly labeled on refresh failure. Two
separate backend reads cannot guarantee a joint database transaction; missing
group relationships display "project unavailable" rather than a made-up group.

Integration: import `ProfileGroupPage` and its exported props from
`./profiles/ProfileGroupPage` and append
`./profiles/profiles.css?inline` to the same desktop shadow root as other styles.
Props: `{ binding, section:'profiles'|'groups', locale, onMutationBusyChange? }`.
Use generated Wails functions via a stable `ProfileBinding` object (or
undefined). Disable parent navigation while the busy-change callback reports
an active save, so a pending request cannot be lost by unmounting its view.
Only enable individually supported create/rename actions. All mutations are
confined to isolated preview data. Profile creation reads inventory only when
the draft opens and requires the user's explicit selection of an exact
verified release/hash. Rename sends the row's existing revision, requested
name and group only; the persisted kernel reference is never edited. An
unchanged draft is a no-op. On a stale revision or unconfirmed result the
editor closes and requests a fresh list; the user must review it before
retrying. A published record with uncertain durability has its own warning.
No automatic mutation retry is performed.

Optional process methods: StartPreviewProfile(id, revision),
StopPreviewProfile(id), and ListPreviewProcesses(). All three must be
available before enabling the control. Keep the outer ProfileGroupPage mounted
when changing top-level tabs (hide it on the kernel page; its keyed inner view
may change between profiles and groups). This retains process uncertainty across
navigation. While sending or reconciling a command the callback locks parent
navigation as with a metadata save. Only the explicit button can issue a
command. No renderer path, URL, arguments, or raw identity config is accepted.
A successful process query only proves supervisor observations, not a browser
window or page state. A missing previously active record or transport error
remains uncertain until a new relevant observation; no blind replay occurs.
A cleanup-unconfirmed observation is recovery-required and disables normal
restart/stop even if that recent observation later disappears. The backend
retains the actual crash-recovery guard across app restarts; UI uncertainty is
session state, not a replacement for that guard. Active and unresolved
non-recovery statuses are polled; refresh is available explicitly. Raw
diagnostic strings are never rendered.
The Windows Chromium launch-path preflight maps a typed backend refusal to
the exact fixed Wails code preview_launch_path_too_long. The UI records it
separately from observed processes and ambiguous transport outcomes: it
never invents a PID or failed exit, does not start again automatically, and
keeps the localized warning over read-only refresh/navigation for the same
selected kernel generation. Only a deliberate later click retries. The
message recommends a shorter private installation location, states relocation
is not implemented in this preview and warns against manually moving or
deleting existing files. Absolute path diagnostics remain backend-only.
Only the test fixture passes synthetic records. IDs never appear as text;
opaque group IDs identify filter options, and the backend's private directory
IDs and any additional fields are discarded. Raw backend errors are not
rendered. Unknown counts and not-yet-migrated columns are shown as unavailable
rather than false zero/empty/status. A group's count is computed from the complete
validated profiles array. Search is by available names only.

Run `npm run typecheck` and
`node --test src/profiles/tests/profile-page.test.mjs` from the frontend root.
The tests build the real component using a Vite-only test fixture; all data are
synthetic. This is not native Wails execution or a visual parity assertion.

Baseline: historical `docs/rebuild/evidence/circled-workbench-light.png`,
`circled-workbench-dark.png`, `route-projects-list.png`, and
`Browserapp/frontend/src/workbench/{profiles/ProfileTable.vue,profiles/ProfilesWorkbench.vue,projects/ProjectsWorkbench.vue}`.
Retain tabs, horizontal controls, old 60px row size and original table/footer
hierarchy rather than using the reduced alternate renderer. Newly written CSS
adapts those existing geometry decisions to plain tables, with independent
inline vector icons rather than restricted archived assets. Actual shared shell,
PrimeVue styling, old illustrations, selection, pinned projects, native popovers,
column configuration, timestamps, old filters and all edit/launch operations
remain unfinished. The installed profiles preview has a version label under each
name because the new DTO lacks historical display metadata. Complex profile editing, deletion and automation operations remain unavailable here. Native browser startup and termination have not been validated by this DOM harness. No screenshot pixels
were compared in this environment, and all native visual checks remain blockers.

After building, also run node --test src/profiles/tests/profile-entry.test.mjs to verify generated bindings and root navigation locks.

Optional ListPreviewRecoveries() reports persisted preview profile IDs with
required/unknown recovery markers after a host restart. It is a separate,
read-only observation, not a process status. No PID, exit state or elapsed time
is inferred from these records. A reported required/unknown marker locks the
affected row and makes running count unknown; a failed/malformed scan retains
previous markers and disables normal process commands until a successful read.
When the method is unavailable, existing supervisor-only behavior remains
unchanged. On initial, explicit refresh and post-command reconciliation both
lists are read; the active-process poll rechecks markers on relevant state
changes or unknown previous reads (unresolved command state at a limited
rate), not on every active-status tick. The marker scan is informational;
this UI never removes a marker or pretends to perform recovery.

## Profile version transitions

The optional version-management methods are ListPreviewBackups(profileID),
UpdatePreviewProfileKernel(id, revision, kernel, digest, acceptPrerelease),
StagePreviewProfileRollback(id, revision, backupID, kernel, digest,
acceptPrerelease), and ApplyPreviewProfileRollback(id, revision, backupID,
stageID, kernel, digest, acceptPrerelease). ProfileView's kernelDigest is a
public installed-generation checksum, not a private data-directory identity.
All actions remain unavailable for profiles lacking this digest, unavailable
or stale metadata, active/uncertain supervisor state, incomplete recovery
scan, or any recovery marker. The backend independently holds the stopped
data directory lease; these are frontend eligibility checks, not authority.

The draft verifies the exact current installed generation and offers only
strictly newer, verified same-family targets for update. Ordering follows
the backend's strict uint32 upstream tag grammar, not string sorting.
Unknown and prerelease channels require an explicit opt-in. Rollback
requires an older backup revision and version whose exact target digest
and tag are installed and verified. The backup inventory is metadata only;
the backend revalidates its contents. Stage and apply are separate user
actions, with independent apply consent (and a new nonstable opt-in).
Preparing a rollback copy never activates it or starts a browser. Update
and apply publish a new data generation and preserve the prior data and
backup. No automatic delete, launch, retry, or version switch is added.

Receipts are checked against original identity, revision, pin and expected
target. A mismatched or unknown result, stale revision, or published but
unconfirmed durability triggers a fresh read of metadata, locks the old
dialog, and requires closing/reopening to review before any new operation.
A staged copy with uncertain durability is not eligible for apply. Backend
paths, private data IDs and raw error details are neither queried nor
rendered. Synthetic DOM tests cover these controls; real verified browser data
and native modal visual comparison remain separate acceptance gates.

## Manual private backup preview

Optional CreatePreviewProfileBackup(profileID, expectedRevision) and
VerifyPreviewProfileBackup(profileID, backupID) are exposed as the Local
Backups tab inside version management (or a dedicated Manage Backups entry
if the host has backup methods without version-transition methods).
ListPreviewBackups is read independently of kernel inventory: manual
copying/verification does not require an installed, verified kernel.
Unavailable native methods remain disabled, not simulated.

The selected profile must have exact current metadata and known stopped
supervisor/recovery state. The user explicitly confirms a private local
copy, which may contain sensitive ordinary browser profile data and is
not additionally encrypted at rest by this feature. Creating a copy does
not launch a browser, change the profile revision or pinned generation,
delete data, or restore anything. There is no export or file-content/path
display. History is strictly scoped metadata, not a content-verification
claim. Explicit verification requests only the selected profile and
backup IDs and reports an integrity check at that instant, not live data
integrity or restore eligibility.

Create receipts must describe a new opaque backup ID and the exact
profile ID/revision/family/version/digest; verification receipts must
match every metadata field of the selected history row. The navigation
lock spans the native operation and forced fresh profile, process/recovery
and backup history reads. Confirmed success requires the unchanged profile
and exact receipt in the new history. Known publication with unconfirmed
disk durability is distinguished from stale revision, integrity failure,
unknown publication, or inability to reconcile. Uncertain outcomes lock
the old dialog and require explicit review after closing; no automatic
retry or inferred success from another newly observed backup. Existing
version update/rollback rules and separate stage/apply confirmations remain
unchanged. DOM/model fixtures are synthetic; native backup execution and
native modal visual comparison are separate checks.

## Reversible archive preview

The original Recycle Bin entry is explicitly an archive, not a permanent
deletion or data-retention/expiry mechanism. Optional ListArchivedPreviewProfiles,
ArchivePreviewProfile(id, expectedRevision) and
RestoreArchivedPreviewProfile(id, expectedRevision) expose disjoint active
and archived metadata partitions with an explicit archived boolean.
Archive history is a lazy independent read; the active startup list,
shell profile count, group counts, search and favorites exclude archived
records. Older hosts without the native archive method retain the disabled
entry. An archive-capable host must return explicit false in active rows
and true in archived rows; missing/mixed/duplicate or malformed partitions
cannot confirm an archive operation. Contradictory overlapping IDs remain
blocked for ordinary active-row mutations as well.

Archiving and restoring are explicit confirmations and only available for
a revision-matching profile with known stopped supervisor/recovery status.
Opening the confirmation rereads both partitions plus process/recovery
observations; committing uses the exact captured revision. The global
navigation lock remains until the native result plus forced active,
archived and process/recovery reads settle. The exact result must change
only the archived marker and increment revision by one, preserving all
other metadata including the kernel pin, favorite and note. Readback
must include the exact new row in the intended partition, absent from the
other, with disjoint observations. Published but unconfirmed durability,
stale revision, malformed/unknown result and conflicting/readback failure
stay distinct; no automatic retry or success inferred from a row move
without a valid receipt. These are separate observations, not an atomic
cross-partition snapshot.

The archived grid is separate metadata-only search, filtering and paging.
No ordinary rename, note/favorite edit, launch, automatic stop, version
change, new backup, restore-from-backup, purge or permanent deletion is
offered. Returning to the active list retains the same data and pin and
never starts a browser. Only existing backup history and explicit scoped
verification are available for a known stopped/recovery-safe archived
profile; the backup modal does not expose creation or version transitions.
Other profile mutation receipts also preserve an observed archived marker.
Tests use synthetic fixtures and the built generated Wails wrapper, not real
browser data or native execution.

## Atomic active metadata observation

Optional GetPreviewProfileSnapshot() returns one authoritative active
metadata view, with exact consistency marker `atomic`, complete explicit
active profile fields, bounded non-null arrays, unique IDs and every
nonempty group reference present in that same group array. Both arrays
are validated together before publishing any rows; unknown/private fields
are discarded. The advertised getter is used independently of old
ListProfiles/ListGroups, including when those methods are absent. A
rejected or malformed atomic observation preserves prior rows only as
stale, withdraws counts and mutation readiness, and never falls back to
split lists. Legacy hosts with no getter retain their compatible split
read and are marked internally `legacy-split`, not atomic.

The existing bounded monotonic freshness, in-flight coalescing, binding
ownership and forced mutation/readback semantics remain unchanged.
Archive, backups, process and recovery observations remain independently
read and are never described as part of an atomic active metadata view.
Synthetic built-entry checks measure two-to-one active metadata
calls per observation, six-to-five complete startup native reads, zero
legacy calls when the getter exists, and one pending read shared by
immediate route switches. These are operation counts, not wall-clock
performance or native visual parity claims.

## Explicit removal of empty project metadata

Optional DeleteEmptyPreviewGroup(id, expectedRevision) removes only an
empty project metadata record. It is intentionally not a profile delete,
browser-data delete, backup delete, cascade, reassignment or expiry.
The original group table keeps its active profile count and normal reads;
a disabled or available Review Removal entry is not a claim of emptiness.
Review requires the modern atomic active getter, independently readable
archived list, and native removal method. A known active reference blocks
review; an apparently empty active group is reviewed lazily with both
fresh partitions. The exact current group name/revision, disjoint active
and archived identities, complete typed archive records and all group
references must agree. Any active or archived reference prevents removal.
Missing/invalid observations and legacy partial hosts fail closed.

Only after that review is the user asked to type the exact named project
and explicitly confirm. The navigation lock begins at confirmation and
covers another fresh metadata-only preflight, the exact native
{id, expectedRevision} action (backend independently checks all
references atomically), and forced post-action reads of both partitions.
Neither review nor operation requests browser/process actions. A true
receipt with exact project ID and explicit durability flag plus coherent
readback with that group absent is required for confirmed deletion; absence
alone is never inferred as success. Stale, in-use, preflight unavailable
(no deletion requested), known published but unconfirmed durability and
unknown/invalid receipts remain distinct with no automatic replay. Older
hosts keep the disabled entry and no archive scan occurs during ordinary
startup or group navigation. All frontend tests use synthetic projects
and native-shaped receipts rather than deleting real user records.

## Current opened windows and last observed startup

The original Opened tab and workbench Running metric now use the same
manager observation rule. A successful current active profile inventory,
successful process read, and no unresolved command, process identity
or recovery record are required before reporting a complete count.
Reports include observed running and stopping profiles, never terminal
rows; active process identities must exist in the active inventory.
An unknown/recovery state or failed observation withdraws the total
rather than presenting an empty list or suggesting another browser exited.
The all-profiles view still exposes per-record diagnostic statuses.

Entering Opened or explicitly refreshing it requests both profile and
process/recovery data; the UI withdraws previous counts during the read.
Project and search filters compose with the opened observation, preserving
normal pagination. The sidebar running metric navigates to the global
Opened view without a browser action, resetting the local filter.
No batch launch, replay, external window enumeration or website
automation is added. The existing Last opened column distinguishes a live manager's observed
start from a timestamp confirmed by the local SQLite workspace catalog.
When both exist it uses the latest verified time and labels its source.
No value is invented from kernel install dates, process polling or original
application history. A timestamp without a running process never puts an
environment in the Opened view.

The production-entry integration test uses generated Wails wrappers
with strictly synthetic native-shaped process states to verify running,
stopping, terminal, pending, read failure, recovery, filter, and explicit
stop/readback handling. It does not claim native browser runtime evidence.

## Explicit multi-profile project move

The original multi-row "Move to project" operation is available for an
atomic active list host that exposes the existing RenamePreviewProfile
CAS binding. Selection is bounded to 20 visible rows of the current
page in the ordinary active/profile-project view; navigation, filtering,
paging, or stale metadata discard hidden/changed selections. The review
lists exact selected names, a user-selected existing destination and
the number that would actually move; rows already in the destination
are skipped. No automated launch, data migration, or other bulk action
is added.

The first operation validates every selected record and the reviewed
destination against a fresh atomic snapshot. Each subsequent row is
rechecked against another current snapshot and its original revision;
the unchanged original name and chosen group are sent to the native
CAS method. Native independently validates current record revision and
destination existence. Exact receipts must preserve every other
public profile field, including pin/remark/favorite/startup preference.
On stale metadata, invalid receipt, transport failure or uncertain
durability, remaining operations stop; no replay or automatic rollback.
A forced atomic readback confirms only exact receipts that match current
metadata. Result counts distinguish planned, attempted, confirmed and
unrequested operations; this is not an atomic multi-row commit. Pending
operations retain the navigation lock through the readback. Tests use
only synthetic native-shaped records.


### Local tags and saved last-opened times

The old eight-column table now uses its existing Tags and Last opened cells.
A modern snapshot may carry an independent `catalog` observation. It
must identify the SQLite source, cover every active profile ID exactly once,
and return valid, bounded tag rows and UTC timestamps. A missing or malformed
catalog is unavailable, not an observed empty tag list; unrelated profile and
group metadata remains usable. Older native hosts keep their original view.

Edit one profile's tags via its tag control (one value per line, up to 16).
An empty saved list explicitly clears all labels. Exact versioned receipts
and a separate refreshed readback are required for a verified save. A racing
writer or uncertain result is shown separately and never retried automatically.
Use the original `tag::` search prefix to filter the current inventory. SQLite
holds only local display labels and the latest successful managed start. It
does not import old tags/history or change identity, browser preferences,
accounts or profile revisions. This is a bounded active SQLite subdomain,
not a claim that all persistence moved to SQLite.

The original name and last-opened header controls cycle ascending, descending,
and unsorted. Name sorting uses the selected UI locale and numeric collation.
Opening order uses the same RFC3339 nanosecond observation as the displayed
time; unknowns are last in both directions and ties preserve response order.
Only the column and direction may be remembered in origin-local WebView
storage. Sorting never changes a profile, and clears the bounded batch
selection. The old numerical window ID remains unavailable, not reconstructed.

### Restored project-list direct page jump

Old source proof: `Browserapp/frontend/src/workbench/projects/ProjectsWorkbench.vue`
uses its `Table` with `cache-key="project-list"`, default pagination and
explicit refresh retaining the page. `Browserapp/frontend/src/workbench/shared/tables/BrowserDataTable.vue`
declares `paginator=true` and the real PrimeVue
`JumpToPageInput PrevPageLink PageLinks NextPageLink` with visible
`跳转页数至`. The old checked-in
`Browserapp/frontend/workbench/assets/paginator-vnwyVxKC.js`
emits `page-change` from that exact input. The rebuilt React project
list previously had page-size and previous/next controls only. The old
project columns explicitly hide the table header and do not declare
click-to-sort name or window-count; this change does not claim to restore
a nonexistent group sort.

The existing project footer now includes the direct page field with a
small explicit submit control (same form accepts keyboard Enter), localized
for zh/en/ru, labeled and focusable, with invalid input announced. Positive
decimal safe integers within the observed local page count select the exact
existing slice; no new data request, write, ID, hidden selection or backend
parameter is introduced. A bad target is not rounded or clamped.
A successful list refresh retains the current page if possible and clamps
when the fresh list shrinks. Filtering/page-size changes reset page 1 and
discard unsubmitted text; loading, failed, unavailable, mutation-locked or
verified-empty lists cannot jump and do not display a fabricated requested
page value. Existing profile/detail controls and counts retain their prior
semantics. The new control is only on the project list.

`npm run build && node --test src/profiles/tests/group-page-jump-entry.test.mjs`
runs the real built root and generated bridge against a synthetic 27-project
catalog with counted active-window references; tests cover third-page direct
navigation, invalid input, filter/page-size reset, delayed/failing refresh,
list shrink, detail action and actual submit controls in three languages.
JSDOM proves the form and visual DOM layout hook, not OS pixels or native
key-event delivery. An attempted Linux production Wails build on the cloud
host was blocked by missing development pkg-config modules
(gtk+-3.0, gio-unix-2.0, webkit2gtk-4.1, libsoup-3.0), and the host lacked
Xvfb/xdotool/AT-SPI. No populated native WebView screenshot was obtained;
no visual parity claim. On a disposable supported native display with the
new build, create synthetic projects 01–27 in the isolated preview metadata
catalog, open Project Management, focus the jump field and submit 3, check
Project 21–27 and Page 3/3, refresh, then filter and verify Page 1. Observe
the footer at native document size with the existing accessibility and
window-ownership guard; no browser launch or real user records needed.

### Supported single-field window search prefixes

The original Vue `profile-table-options.mjs` advertises `name::`,
`note::`, `project::` and `kernel::`. Its `AdvancedSearch.vue` chooses
one active field, strips one leading syntax and passes the remaining value
as a string. The separate legacy `Browserapp/ui/ui-profile-list.js`
implements whitespace-token AND semantics with different names
(`remark::`, `group::`). This preview follows the single-field Vue input,
not an invented mixed grammar: outer whitespace is trimmed, matching is
case-insensitive substring search, and internal spaces are retained as part
of one value. For example:

- `name:: Alpha 中文` matches only actual window names.
- `note:: Local 备注` matches only confirmed non-sensitive display remarks,
  and only when the existing remarks observation is known.
- `project:: Project 北京` matches the names of already observed groups.
  Unassigned or unresolved group IDs are not names and do not match,
  including for an empty `project::` needle.
- `kernel:: 158.0` matches only the persisted, validated version label of
  a window with an exact known artifact digest. It does not match inferred
  browser family, installed release availability, executable paths or
  current runtime observations.

An empty value matches any known string for its selected field. An old host
with missing remark state or exact kernel pin reports incomplete field
results (unknown total), not an invented zero-match result. The original
unprefixed name/known-remark search, `tag::` and `id::` (including exact
`id::#12` and their existing empty-value rules) are unchanged. A second
prefix inside a value is literal text, not an AND/OR operator. Existing
project and tab restrictions still apply. No account, proxy, device, URL or
browser-payload field is searched, and typing does not cause additional
backend requests, writes or browser actions. No additional controls are
introduced. Production-entry tests use isolated synthetic DTOs; this is
not a native WebView visual acceptance claim.
