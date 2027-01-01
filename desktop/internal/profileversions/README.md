# Explicit copy-on-write version transitions

Backend-only preview service. It does not start a browser, change legacy data,
automatically select a release, delete old generations, or expose filesystem
operations to the renderer. The calling application serializes profile
operations with its existing business mutex.

## APIs and guarantees

- New(db, backups, verifier) uses the same preview database and profilebackup
  service. The verifier must rehash an immutable local install generation.
- Update(ctx, profileID, revision, targetRef, acceptPrerelease) admits only an
  exact verified installed same-family strictly newer release. Official Chromium
  numeric tags and Camoucat numeric/prerelease tags are compared component-wise.
  Unknown/same-number tags, different digests under an equal tag, other browser
  families and downgrades on current data are refused. Prerelease and unknown
  publication-channel installs need explicit acceptance. Historical numeric
  tags lacking original release metadata are NOT inferred to be stable.
- StageRollback(ctx, profileID, revision, backupID, targetRef, acceptPrerelease)
  verifies the original sealed backup, its profile/family, older revision,
  strictly older version and exact old installed generation. It creates a
  private staged restore receipt without switching the profile.
- ApplyRollback(ctx, profileID, revision, backupID, stageID, targetRef,
  acceptPrerelease) requires explicit later activation of precisely that
  matching verified backup/stage pair. Old stage revisions, wrong backups,
  incompatible refs and unverified/tampered payloads are refused.

Activation is a copy-on-write database-pointer transition, not a filesystem
directory swap:

1. Hold the process supervisor's actual OS lease for existing profile data,
   rejecting running or recovery-uncertain profiles. Resolve the exact
   optimistic profile revision. Verify old and target installed kernels.
   For rollback, independently verify the explicitly selected sealed backup
   AND the prepared matching staged restore.
2. Snapshot current stopped data and durably publish complete content and
   metadata digests. This happens even on rollback, preserving changes in
   the newer schema. Failure or uncertain backup durability prevents
   pointer changes.
3. Reserve a new random private data-directory ID. Copy and hash either
   the just-snapshotted current data (update) or the old staged payload
   (rollback). Source directories, sealed backup and staged restore remain
   untouched. No arbitrary destination is accepted; the profile DB owns
   the opaque candidate capability; verify its held exact directory before
   writing any data. Recheck the full selected stage receipt, not just the
   target kernel or stage ID.
4. Reverify both installed generations; under the DB commit lock, rehash
   the candidate and still-stopped current data against their respective
   sealed snapshots. Reconcile the still-visible fresh mandatory backup,
   plus the exact selected historical backup and stage for rollback; a cached
   manifest alone is not evidence of a usable backup. Validate source and
   candidate directory and stopped lease identity, flush
   new data and directories, and atomically commit one record containing
   new version, exact archive digest, new data-directory ID and incremented
   revision, retiring the old data-directory ID. No directory removal or
   reuse occurs. Retain the OS lease through publication.
5. Return an explicit receipt. not_published means the old profile remains
   selected (a backup or unreferenced candidate may exist). published means
   the metadata pointer committed. published_unconfirmed accompanies the
   database's post-publication durability error when the actual visible
   receipt remains known. publication_unconfirmed means a rename boundary
   may have been crossed but no authoritative visible receipt was proved.
   Reconcile authoritative metadata after restart, never blindly repeat
   activation.

Crash before publication leaves original selected directory and pin unchanged.
An abandoned candidate may contain a complete or partial copy, but is never
selected by the DB, automatically adopted, or deleted. Crash after publication
selects an already verified complete directory on the tested filesystem.
Prior data generations, backups and restore stages remain. No old executable
runs on current/newer schema data. Process-crash testing does not prove OS
power-loss recovery or all storage semantics. Windows regular files are
flushed; power-loss and ACL guarantees need native verification.

Limits and private local unencrypted backup semantics are inherited from
profilebackup. No automatic cleanup; abandoned candidates and retired data
require explicit administrative review. Direct in-place pin editing is rejected.

## Verification

From the desktop module:

    go test -race ./internal/profileversions ./internal/profilebackup ./internal/profiledb ./internal/kernels
    go vet ./internal/profileversions
    GOOS=windows GOARCH=amd64 go test -c -o /tmp/profileversions-win.test.exe ./internal/profileversions
    GOOS=darwin GOARCH=arm64 go test -c -o /tmp/profileversions-mac.test ./internal/profileversions

Synthetic Linux tests cover update; rollback staging with no activation; later
explicit rollback preserving old and newer data; invalid/downgrade/family/
unknown-prerelease controls; actual process lease; stale revision; candidate
or current data tampering; detached source and unapproved candidate; missing
mandatory backup at commit; exact historical stage substitution; and abrupt
subprocess exit at six boundaries in
BOTH update and rollback: validated, backup published, candidate reserved,
populated, immediately before pointer publication, and after publication.
After each interruption tests reopen the actual database and check the chosen
generation and preservation of previous data/backups. No browser launches or
real user data involved; cross-compilation alone does not certify native
Windows/macOS runtime or power-loss recovery.
