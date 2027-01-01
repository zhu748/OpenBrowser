# Preview preferences

The host passes `filepath.Join(previewDataRoot(), "settings")` to `Open`; never
accept a renderer-supplied path. The trusted preview parent must already exist.
The settings store only creates the leaf directory, owns one OS file lock
until `Close`, and will not initialize a nonempty directory with foreign or
incomplete contents. It never opens Electron databases, localStorage, actual
user configuration, profile languages, or browser fingerprints.

- `Get() (Preferences, error)` returns theme, locale and a JS-safe revision.
  Fresh previews start at `{theme:"system", locale:"system", revision:1}`.
- `Update(expectedRevision uint64, theme, locale string) (Preferences, error)`
  validates the two whole values. Stale writes (including no-ops) return the
  current state and `ErrConflict`. Unchanged values do not write or increment.
  Bridge clients should re-read after a conflict rather than silently retry.
- `Close() error` releases the store. A second instance gets `ErrBusy`.
  Malformed/unsupported snapshots fail closed; no automatic repair or import.

## Match the original UI

The source workbench's `Browserapp/frontend/src/workbench/shared/workbench-theme.mjs`
persists `colorScheme` as **system/light/dark**, not the resolved appearance.
Its menu checks the preference; on OS changes it recomputes the effective
scheme, sets `document.documentElement.dataset.theme`, toggles `app-dark`,
applies the palette tokens and notifies the native window. Store only the
preference; do not write on OS changes. In the *separate* classic renderer
(`Browserapp/renderer-theme.js`), the equivalent preference is
`openbrowser-ui-color-mode-v1` = **auto/light/dark**, with a single **modern**
skin. Map system to auto only at that boundary; it is not a fourth theme.

Workbench `shared/local-workspace.mjs` accepts **zh-CN/en/ru** for explicit
UI language and mirrors the choice into `locale.currentLocale` before reload.
Workbench bootstrap loads `settings.language || 'zh-CN'`. The preview adds
**system** as an explicit preference rather than a dictionary name: resolve
it against UI language and select an available dictionary **before** loading
translations (en/ru by base language, otherwise zh-CN is consistent with
the original startup-error UI). The classic renderer's separate locale list
is not the workbench menu. No renderer changes or translations live here.

## Storage boundary

One versioned, strictly decoded JSON file (1 KiB limit). A same-directory
exclusive stage is synced, closed, and published by root-relative rename;
there is no copy or delete-before-rename fallback. POSIX additionally syncs
the directory; if that final sync fails, Update returns the published value
and `ErrDurability`, not the previous revision. On Windows the replacement is
one native root-relative rename; power-failure durability of the directory
entry depends on the volume. Use ordinary local filesystems (not a network
share); Windows inherits the ACL of the per-user preview parent. Unknown or
damaged state is left untouched. An existing store with a valid snapshot
discards a leftover private stage on open. An interrupted **first**
initialization with a lock but no snapshot is intentionally not reset.

Unit tests exercise stale and concurrent writes, cross-process lock contention,
malformed state, and raw readers observing whole snapshots. Target OS builds
can be cross-compiled elsewhere, but that is not an operating-system test.

Windows concurrent observers must open files with compatible delete-sharing
(e.g. `os.Root.Open`); ordinary `os.ReadFile` on Windows can conflict with a
native rename. The read and atomic rename operations retry only the precise
sharing violation (error 32), for at most one second. Missing files,
permission errors and malformed data are never skipped.
