# UI audit / old-renderer baseline

Base: `229d6b4c08a5bb81076f5db9eed0b0a7a3cd207d` (main). The default production
entry is the Workbench assembled by `Browserapp/frontend/build-workbench.cjs`
and loaded by Electron. `frontend/src/App.vue` is the optional source renderer,
not the reference for the main window. The 280 Vue SFCs under `frontend/src`
include 263 in `workbench/`; this excludes precompiled modules. Routes/sidebars
are defined by `frontend/src/workbench/routes.mjs` and `layout.mjs`; the latter
also has pinned projects and the automation submenu. `workbench-navigation.mjs`
opens standalone workspace windows (Agent/API), and sync dialogs have native
window behavior. Renderer selection is per route: kernel/template default to
source mounts; extensions, accounts, projects and API default to the legacy
workbench version, with `?renderer=source` opting into alternate mounts.

## Coverage / ordering

1. Capture the production shell (main, workspace and dialog windows) at identical
   content bounds, theme, DPI, locale, fixtures, fonts, animation and focus states.
   Include list, editor (before/after), trash, batch, page/search and empty/error
   states as well as the return-to-main and native dialog lifecycles.
2. Migrate the independent kernel mount first, reusing its CSS. Use its fresh
   screenshots for both component and full-window comparisons. Table, select,
   popover, dialog and titlebar DOM geometry need OS-specific measurements.
3. Migrate shared navigation/theme/locales, then task-specific screens incrementally
   behind the preview. The existing `frontend/workbench-entries.json` has compiled
   module and icon mappings; check licenses in `Browserapp/THIRD-PARTY-NOTICES.md`
   before copying any archive, proprietary font or generated third-party asset.
4. Existing Workbench locale overlays: `zh-CN`, `en`, `ru`.
   PrimeVue widgets, generated scoped CSS selectors, Shadow DOM and menu windows
   are not interchangeable with a generic React widget set. Verify keyboard,
   localized text widths, dark tokens, narrow viewports and popup dismissal.

## Actual run and evidence

- Clean independent checkout; locked npm dependencies installed, Electron 43.8.8
  fetched, original Workbench build succeeded on Linux x64, Node 24.24.0.
- Actual headless Electron launch reached the debugger, then failed before the first
  window: Chromium ProcessSingleton socket creation was denied (“socket() failed:
  Operation not permitted”). **Zero new legacy screenshots** from this run.
- Existing `docs/rebuild/evidence/visual-parity-selftest.json` contains 96 historical
  cases at this revision, `docs/rebuild/evidence/route-kernels.png` is a previous
  route capture. They are reference materials, not proofs for the React migration.
  The 608 PNGs in `docs/rebuild/` include old failures, duplications and diffs; no
  equivalence or current-coverage claim follows from that count.
- Windows native visual parity and a fresh screenshot baseline on a desktop remain
  acceptance blockers, not waived checks. This preview is not the default runtime.
