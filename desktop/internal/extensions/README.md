# Preview local extension inventory (not an installer)

This package is a Go-only, backend-owned metadata inventory. The legacy
extension workbench exposes plugin name, version, description, source, icon,
pin mode, assignments, install state, update, removal and restart operations.
Only local source/name/version/description, manifest version and declared
permission summary are implemented here. Do **not** display fake assignment,
installation, browser compatibility, pin, signature or update states.

## Trusted adapter contract

- `New(root)` takes an app-owned private extension directory (a user-private
  parent ACL is required on Windows). The renderer must never supply root or
  filesystem paths.
- After a user's explicit native file/directory selection, the trusted adapter
  calls `PrepareImport(ctx, selectedAbsolutePath)`, then displays
  `Candidate.Record()` and its declared permissions as **plain text**.
  Preparing creates only a private staging copy, not a committed row.
- Only after an explicit import confirmation call
  `CommitImport(ctx, candidate)`. The process-local candidate belongs to its
  originating Store and is single use. On cancellation use `CancelImport`.
  `CommitResult.Duplicate` indicates the exact extracted tree is already in
  inventory; an identical package is not copied twice or overwritten.
- `List(ctx)` is read-only and returns committed metadata. It checks record
  schema and manifest declarations, not a full content scan; deduplication
  rehashes the existing package before accepting it as an exact match.
  `Close()` discards only outstanding staging generations owned by that Store.
- No public Wails bindings, file-picker implementation, browser launch flags,
  extension execution, assignment, installation, grants, network or store
  downloads are included. The source file/folder remains unchanged.

## Scope and limits

Supported local source types: real unpacked directories and plain single-disk
ZIP/XPI packages with an exact root `manifest.json`, manifest version 2/3 and
strict JSON. XPI signatures are **not** verified; no claim of installability
or browser support is made. CRX/SFX, ZIP64, encrypted or unsupported ZIP
compression, missing/invalid manifests, and legacy nonnumeric Firefox version
formats are refused. The supported version subset is one to four nonnegative
decimal components (0–65535; no redundant leading zero or all-zero version).
Default locale message names/descriptions are resolved when supported; missing
translations are explicitly marked unresolved.

Limits: 128 MiB source ZIP; 256 MiB extracted package; 64 MiB per regular file;
1 MiB manifest; 4,096 entries including implicit directories; depth 32; 512-byte
portable paths; 512 declared permission/match strings; 8 private staging
generations and 512 committed packages totaling at most 4 GiB of payload.
Archive central directory count/size is checked before archive parsing, and
entry copies are limited and CRC-checked. Links, special files, traversal,
reserved/nonportable path components, ambiguous Unicode/case aliases and
duplicates are rejected. Staged files are data (0600 on Unix), not executable
or served by the app.

A stable exclusive OS mutation lease coordinates distinct managers; the staged
tree has a deterministic framed SHA-256 identity independent of archive order,
compression, absolute source path or filename. Commit validates the staged
digest again, publishes a complete generation by atomic directory rename,
and flushes its record and Unix directory entries. Windows directory-entry
power-loss durability is not claimed. A crash can leave inert staging
directories; they count against the staging bound and are preserved rather
than automatically deleting unknown data. Persistent corrupt committed rows
are reported, never overwritten or silently reimported.

Native contract: `go test -race ./internal/extensions` using synthetic local
fixtures only. Cross-compilation does not establish native filesystem behavior.
