# Stopped preview profile backup primitives

This package is an internal Go service for local preview data, not a Wails file
browser. Its scoped WithStopped capability is used by the explicit backend
version transaction in ../profileversions/. It does not touch the legacy
application, existing user directories, or upstream services. No browser is
launched, and tests exclusively use synthetic profiles.

- `New(*profiledb.Store)` derives a dedicated `browser-backups-v1/` sibling of
  the trusted preview database's `browser-data/`. It accepts no arbitrary
  source or destination paths.
- `Create(ctx, profileID, expectedRevision)` resolves the exact saved profile,
  including its browser family, version tag, SHA-256 of the selected kernel
  archive, data-directory ID and optimistic revision. It acquires the
  **same operating-system file lease** as browser process admission via
  `processes.AcquireStoppedDataLease`, refuses unresolved recovery markers,
  borrows that lease's pinned data directory, and retains the lease through
  all copying and publication. The visible data directory and exact lock
  inode are checked before/after copy and publication; a replacement cannot
  be mistaken for the stopped source. The calling App
  must retain its profile-operations mutex around this call and any subsequent
  metadata update. A successful backup by itself is not authorization to change
  versions. Archived profiles refuse Create/WithStopped/live-source access
  and restore staging, even with a valid matching revision. Archive is a
  metadata state, not permission to copy or restore archived browser data.
- `Inventory(ctx)` discovers published snapshot receipts after interruption;
  it detects corrupt manifests but does not certify payloads.
- `Verify(ctx, backupID)` verifies a sealed manifest and rehashes every payload
  path and file. The manifest associates the complete path/content digest with
  the original immutable kernel identity. This detects accidental changes,
  not intentional forgery by code with the same user's write permissions.
- `VerifyForProfile(ctx, profileID, backupID)` checks the exact selected
  current-profile association and family before hashing the private backup
  payload under the very same pinned backup lock. Historical revisions are
  permitted; same-revision references must match the exact current pin and
  data-directory identity. This reads the backup only (not the live browser
  payload), does not need a stopped-data lease, and is not restore authorization.
  Existing backup history and exact selected-copy verification remain available
  for archived profiles without opening their live browser data.
- `StageRestore(ctx, backupID, profileID, expectedRevision)` requires a stopped
  target with the same original profile ID, data-directory ID and browser
  family. It verifies the backup and creates a **separate private staged copy**
  identified by a new restore ID. `VerifyStaged(ctx,restoreID)` rechecks that
  staged copy. Neither method overwrites, renames, deletes or changes the pin
  of the original profile. The explicit activation service lives in ../profileversions/: it uses
  another fresh verified copy and atomically publishes a new DB generation
  instead of swapping or overwriting the current directory.
  Merely toggling the old executable onto data already migrated by a newer
  browser is not a safe data rollback.

Copying rejects path traversal, symlinks, hardlinks, special files, unsupported
Windows reparse points, incompatible path names, detected filesystem-device
crossings and case collisions. It never follows or copies the supervisor's live
lease file. The source is hashed before the copy, during copy, and after
completion; the staged destination is independently verified. Only the
application's own cooperating supervisors are covered by the same file lease;
external programs or a same-user/privileged filesystem writer must not access
profile data concurrently. Snapshots contain potentially sensitive profile
contents, stay in the private application data area, and are **not encrypted**
at rest by this package. It normalizes destination permissions to owner-access
only, preserving owner executable bits where supported. It copies file contents,
not arbitrary ACLs, extended attributes, mount topology or original timestamps.
POSIX regular files and directories are flushed before publication and parent
directories are flushed after rename. Windows regular file flushes are used;
Windows ACL inheritance and power-loss durability need native verification.
A backup operation pins the app directory, backup root, published collections,
and exact quota-lock identity, and verifies a stage's own directory and payload
identity and sealed receipt at publication. A post-publication sync error is
reported as `ErrDurabilityUncertain` only when the visible published receipt
can still be confirmed. A substituted/detached publication or damaged receipt
after rename reports `ErrPublicationUnconfirmed` without a success receipt.
The app should reconcile state, not pretend publication failed or silently retry.

The Wails App exposes explicit `CreatePreviewProfileBackup(profileID, revision)`
(stopped lease/CAS) and `VerifyPreviewProfileBackup(profileID, backupID)`
(read-only selected private backup verification). Both return only backup ID,
profile ID, family, release label/digest, revision, byte count and creation time;
creation also returns a `durabilityUncertain` flag for the known-visible copy.
Unknown publication produces no receipt. `ListPreviewBackups(profileID)` is
metadata-only inventory, not verification. These three actions are independent
of a live or verified kernel installation. No automatic snapshot/restore,
credential export, arbitrary paths, raw payload or cleanup is exposed.

Limits: up to 100,000 entries, 8 GiB per file and 16 GiB per payload; directory
enumeration reads bounded batches before sorting, so cancellation and entry
limits apply even to a single unusually large directory. Total
backup area (including staged restores and interrupted copies) up to 32 GiB
under conservative byte/entry accounting. Preflight requires estimated new
copy allocation plus 256 MiB free reserve. The store serializes write work and
uses a separate OS lock for quota accounting; the operating system may still
report disk-full while another program writes. On failure, the current operation
never knowingly publishes a partial directory. Failure/interruption after
stage creation may leave a private `.stage-...` directory charged against
quota, but it is never exposed as a completed backup. Ambiguous names and
unrecognized contents are retained for review; there is no automatic deletion.

Run from the desktop module:
```sh
go test -race ./internal/profilebackup
go vet ./internal/profilebackup
GOOS=windows GOARCH=amd64 go test -c -o /tmp/profilebackup-win.test.exe ./internal/profilebackup
GOOS=windows GOARCH=386 go test -c -o /tmp/profilebackup-win32.test.exe ./internal/profilebackup
GOOS=darwin GOARCH=arm64 go test -c -o /tmp/profilebackup-mac.test ./internal/profilebackup
```

The Linux tests cover actual lease conflict and unresolved recovery, immutable
profile identity, stale or cross-profile restore refusal, byte verification,
metadata and auxiliary-file corruption, private permission checks,
non-clobbering staged copies, quota/preflight, cancellation, symlink/hardlink
refusal, detached root/collection/source/lease and swapped stage rejection,
bounded listing, known post-rename durability vs unconfirmed publication,
and cancellation after known publication. Cross-compilation is not a
native runtime or crash-recovery certification.
