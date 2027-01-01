# Local preview window template catalog

This package holds **inert user-authored metadata**, independently of the
profile store, process supervisor, and browser kernel installation store. It
does not apply a template, create a profile, launch/verify/install a browser,
or read other profile/template stores. It has no network operations.

## Native interface

- `Open(dir)`: a clean absolute dedicated child of an existing trusted
  per-user preview directory; do not pass a legacy directory.
- `Create(Draft)`, `Get(id)`, `List()`,
  `Update(id, expectedRevision, Draft)`,
  `DeleteContext(ctx, id, expectedRevision, exactName)`, and `Close()`.
- `DecodeDraft([]byte)` optionally accepts strict, bounded native JSON with
  exactly the six fields of Draft; unknown, repeated, omitted, case-variant
  and null fields fail rather than silently applying unsupported settings.
- `Draft.GenerationRef()` validates family/tag/digest syntax and maps the
  family to the corresponding native `kernels.InstallRef`. This is a reference
  only. Before any future operation uses it, a trusted native caller must
  inspect the backend-owned installed store, confirm the exact ref and
  `Installed.Tag == Draft.Version`, current platform, integrity and reviewed
  capabilities. Syntactically valid references need not actually be installed;
  the catalog makes no verification or availability claim.

Example of a deliberately synthetic metadata-only record:

```json
{
  "name": "My local template",
  "remark": "Keep browser preferences unchanged",
  "family": "chromium",
  "version": "145.0.0.1",
  "kernelDigest": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "preferences": {"schema": 1, "uiLanguage": "unchanged", "uiTheme": "unchanged"}
}
```

The exact digest/tag is not a download URL or executable path. Chromium and
Firefox family tags follow the current kernel catalog patterns; digest is 64
lowercase hexadecimal characters. Family is immutable across update; a new
family needs a separate template. A deliberate generation-reference change
within the same family affects only this template record. A future caller
must independently enforce installed generation and existing profile safety.

Only `browserconfig.Default()` (explicit unchanged UI language and theme)
is supported by the current capabilities matrix. Recognized non-default
values are rejected with `ErrUnsupportedPreference`; malformed values are
invalid. No fake support or hidden fallback. Labels and remarks reject direction controls and BOM and normalize
Unicode whitespace consistently with the renderer. They are public metadata
to the local owner; do not put credentials in free text.

Each record has an independent random ID, UTC timestamps, and a safe integer
revision. Lists are sorted by ID. A no-op does not change timestamps, revision
or disk bytes. `ErrStale` and rejected update return the current Record when
available; `ErrDurability` reports that the returned new state was published
but directory durability is uncertain. Never automatically replay a mutation
after either result.

Deletion requires exact ID, revision and canonical stored name (no fuzzy
match or other record with the same name). The native App additionally
requires explicit confirmation and an already-open preview catalog. A missing
ID or stale selection does not authorize a retry. The same atomic snapshot
publication is followed by a fresh, full readback proving that only this
record was removed. Any unknown publication or mismatched readback returns
`ErrPublicationUnconfirmed`; a verified visible but durability-uncertain
deletion returns `ErrDurability` (including Windows, where directory sync is
not portable). No other template, generated profile or installed generation
is modified. A subsequently saved window draft must independently confirm its
template is still current; this is not a cross-store transaction.

## Legacy mapping (static inspection)

- Window profile template CRUD:
  `Browserapp/rebuild/routes/collections.js` (`templatesList`,
  `templatesSave`, `templatesDelete`); renderer rows in
  `Browserapp/frontend/src/templates/api.ts`. Legacy rows use numeric IDs,
  `templateName`, and arbitrary object-valued JSON-string `content`.
  Preview uses new IDs, a name/remark, a typed same-family generation
  reference, and unchanged-only browser preferences. Arbitrary content,
  legacy ID reuse, quick-template application/defaults and file
  import/export are not implemented. Delete applies only to the exact new
  preview reference, never to any legacy or automation template.
- Legacy content examples in
  `Browserapp/rebuild/source-workbench-ui-selftest.cjs` include OS and
  engine selections, arbitrary startup arguments/URLs, profile/network
  settings. These are not migrated. Preview retains no arbitrary content,
  script, identity, profile directory, proxy, cookies, credential or
  executable data.
- `Browserapp/automation/rpa-store.js` (`normalizeTemplate`) and
  `template-sync.js` describe separate RPA/marketplace templates with steps,
  process content, external IDs, remote sync, and developer/category metadata.
  None of these are supported, fetched, imported or executed.

## Persistence and verification

The catalog uses a fixed, versioned canonical JSON snapshot, bounded to
1,000 rows and 4 MiB. The same isolated preview persistence pattern as the
metadata stores is used: owner-only Unix directory/files, Windows access
inherited from the trusted user's parent ACL, pinned root, checked visible directory identity and exclusive
OS lock, regular/single-link file checks, exclusive stage, verified prior
snapshot and stage identities/content before file sync and same-directory
replacement. Newly created catalog directories are synced in their parent. Unix syncs the directory; Windows does not
promise power-loss directory durability. Unknown directories and corrupt
main snapshots are not overwritten or inspected beyond permitted names and
format validation; interrupted stages are not replayed.

From `desktop/`:

```sh
go test -race -v ./internal/templates
go vet ./internal/templates
```

Tests use only synthetic records and temporary directories; no real legacy
data, actual installed generations, profile data, network or launch.
Windows/macOS cross-builds do not establish native runtime behavior.
