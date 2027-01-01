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
