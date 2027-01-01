# Profiles / projects (read-only preview)
This is a partial React migration of the old workbench profile and project
tables. The normal profile and project tables render from ListProfiles and
ListGroups only when both Wails bindings exist. No mutations, browser process
actions, legacy data access, automation, or actual downloads are introduced here.
The UI requests both arrays together, publishes only validated successful reads,
and keeps the last successful snapshot clearly labeled on refresh failure. Two
separate backend reads cannot guarantee a joint database transaction; missing
group relationships display "project unavailable" rather than a made-up group.

Integration: import `ProfileGroupPage` and its exported props from
`./profiles/ProfileGroupPage` and append
`./profiles/profiles.css?inline` to the same desktop shadow root as other styles.
Props: `{ binding, section:'profiles'|'groups', locale }`. Use generated
Wails functions via a stable `ProfileBinding` object (or undefined).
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
name because the new DTO lacks historical display metadata. No screenshot pixels
were compared in this environment, and all native visual checks remain blockers.
