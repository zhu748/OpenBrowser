# React preview extension inventory

`ExtensionPage({binding, locale, onMutationBusyChange})` is the isolated page.
Import `ExtensionBinding` from `data.ts` and `extensions.css?inline` into the
desktop shadow root when integrating it with the workbench shell.

The list geometry follows the actual old native
`extensions-light.png` / `extensions-dark.png` Windows evidence: 45px
tab, 40px toolbar, checkbox plus five columns, 32px header, 60px rows,
and pinned pagination. The title and status truthfully distinguish local
inventory from a browser installation. The original online-store, pin,
assignment, update and batch-selection affordances are present but disabled;
only local upload, read-only details, refresh and pagination are implemented.

The native binding must take only a source kind for the local chooser, and
an opaque candidate token for confirmation/cancellation. Native selection
does not commit. The confirmation dialog displays plain-text metadata and
all declared permission categories, package digest, size and localization
state. No raw file path, icon markup, HTML injection, browser execution,
installation, signature assertion or permission grant is supplied. A valid
staged candidate is consumed once; duplicate import is separately reported
and durability-uncertain publication triggers a read-only refresh.

Unknown native selection/commit/cancel results never replay a mutation.
A known candidate from a rejected/malformed selection is canceled at most
once. An uncertain session remains blocked across route remounts until
the host restarts. The navigation busy callback covers chooser, staging,
review, confirmation, cancellation and post-commit reconciliation. A
review destroyed by the host disposes of its own staging token once.

Strict boundary decoding limits records/text/permissions to the backend's
supported bounds, discards undeclared fields and rejects malformed lists
rather than fabricate counts. Translation is maintained in zh/en/ru, and
owned styles use measured dark/light colors from the native reference.

Verification (synthetic, no native GUI claims):
`node --experimental-strip-types --test src/extensions/tests/model.test.mjs`,
`node --test src/extensions/tests/extension-ui.test.mjs`, and
`npm run typecheck` from `desktop/frontend`. The real Wails chooser and
native visual comparison remain integration tasks.
