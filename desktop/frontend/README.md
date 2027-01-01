# Desktop frontend: kernel and profile migration slices

This isolated preview implements the release picker, verified installation and basic profile/group management from the default workbench. It does **not** replace the production renderer. Start the old
application unchanged from `Browserapp/` until all migration gates pass.

- Run `npm ci`, `npm test`, and `npm run test:ui` here with Node 22.22.2+, 24.15+ or 26+ (the locked DOM test runtime requires these LTS patch levels).
- The release button calls the Wails v2 method `go.main.App.ListKernelVersions`.
  Go, not the view, selects official platform-matching assets and sorts/limits
  results. The view validates the returned wire shape and rejects stale responses.
  Beta-only catalogs require an explicit selection. No URL is used to download or
  execute anything in the renderer. There are no mock production services.
- The kernel page uses the **actual existing stylesheet** from
  `Browserapp/frontend/src/kernels/kernels.css` and an open Shadow DOM like the
  old kernel mount. The host bridges dark-mode styles for WebKit without relying
  on `:host-context`. The preview currently follows OS theme and language; the
  existing workbench's saved theme/locale need the settings bridge before cutover.
- Official release installation, cancellation, resumable retry, integrity-tagged inventory and basic profile/group creation or rename are wired to real Go handlers. An exact verified generation is required for a new profile. Local executable registration, full version-change workflows, other legacy operations and visual parity remain pending; unsupported controls are visibly unavailable. Unknown quantities show “—”, not zero. The legacy app remains unchanged. This is not a full shell or feature-parity claim.
- `tests/renderer-smoke.test.mjs` exercises the actual built HTML/JS in a DOM
  runtime with *test-only* Wails fixtures. It does not verify native hosts,
  pixel parity, data migration or upstream network behavior.

## Legacy baseline protocol

Use an isolated clone checked out at the recorded old commit. Install its locked
dependencies, install its pinned Electron binary, and run
`npm run rebuild:ui -- --dev` in `Browserapp/`. From the new frontend directory:

    node scripts/baseline-legacy.mjs /absolute/path/to/old/Browserapp /fresh/baseline-directory

The output path must not exist. The harness uses disposable data, the original
Workbench via Electron/Playwright, and no real accounts/credentials or browser jobs.
The manifest distinguishes captures from failures. Its route/theme coverage is
only the first matrix: seeded edits, dialogs, keyboard/hover states, small windows,
other locales and OS/DPI differences need additional coverage. Capture the same
fixture with the new native app and review image differences before accepting UI
parity. See `evidence/legacy-baseline.md` for the actual run status.
