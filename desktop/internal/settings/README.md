# Preview preferences

The host passes `filepath.Join(previewDataRoot(), "settings")` to `Open`; never
accept a renderer-supplied path. The trusted preview parent must already exist.
The settings store only creates the leaf directory, syncs the parent before
first publication, and retains the parent, root and one OS file lock until
`Close`. It will not initialize a nonempty directory with foreign or incomplete
contents. Parent and root must be owned, safe directories, not links or
reparse points; POSIX rejects writable-by-others parents and nonprivate leafs.
Windows inherits the trusted per-user preview parent ACL without changing it. It never opens Electron databases, localStorage, actual
user configuration, profile languages, or browser fingerprints.

- `Get() (Preferences, error)` returns theme, locale and a JS-safe revision.
  Fresh previews start at `{theme:"system", locale:"system", revision:1}`.
- `Update(expectedRevision uint64, theme, locale string) (Preferences, error)`
  validates the two whole values. Stale writes (including no-ops) return the
  current state and `ErrConflict`. Unchanged values do not write or increment.
  Bridge clients should re-read after a conflict rather than silently retry.
  Known visible publication with a failed final flush returns the new value and
  `ErrDurability`. If the visible publication itself cannot be confirmed,
  `ErrPublicationUnconfirmed` returns no authoritative preferences and the
  current store refuses further operations until explicitly closed and safely
  reopened. Never retry such a save automatically.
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

One versioned, strictly decoded JSON file (1 KiB limit); existing v1 schema
and revision semantics are unchanged. Every read/commit verifies the actual
held and visible parent/root/lock identities. A new read verifies the current
snapshot; a CAS additionally keeps a short-lived proof of the exact inode and
SHA-256 of the bytes it read. An exclusive private single-link stage is
synced, independently re-read, and bound to its exact inode/bytes. Both the
prior and stage proofs and the visible root/lock are checked immediately
before every native root-relative rename attempt. No copy/delete fallback.
After rename, a post-publication check must confirm the same visible file
before an authoritative receipt is returned. POSIX additionally syncs the
directory; Windows uses one native root-relative rename after syncing the
stage, with no portable directory fsync or guaranteed power-loss durability.
An existing store with a valid snapshot may discard a leftover bounded
private single-link stage on open, only while its exact identity/bytes and
the exact authoritative snapshot remain unchanged. Failed writes clean only
known unchanged own stages; unknown, altered, aliased or incomplete stage
files are preserved, never replayed. Interrupted **first** initialization
with a lock but no valid snapshot is intentionally not reset. Use an ordinary
local filesystem, not a network share. These checks enforce consistency for
cooperating processes and detect local substitutions at their boundaries; they
do not sandbox another process with the same user privileges.

Unit tests exercise stale and concurrent writes, cross-process lock contention,
malformed state, raw readers observing whole snapshots, detached roots and
parents, changed lock/primary/stage identities and bytes, first-parent-sync
faults, pending cleanup substitutions, and confirmed-vs-unknown publication.
Target OS builds
can be cross-compiled elsewhere, but that is not an operating-system test.

Windows concurrent observers must open files with compatible delete-sharing
(e.g. `os.Root.Open`); ordinary `os.ReadFile` on Windows can conflict with a
native rename. The read and atomic rename operations retry only the precise
sharing violation (error 32), for at most one second per operation. Every
replacement retry rechecks the exact old and staged bytes/identities. No
main snapshot handle is kept between operations so compatible external
readers can recover from transient sharing violations. Missing files,
permission errors and malformed data are never skipped.
