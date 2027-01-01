# Native preview workspace catalog (SQLite)

This independent package persists only the preview's already-valid 32-character
lowercase hexadecimal profile IDs, explicit user-entered tags with their
revision, and the UTC time of an observed successful managed start. It does
not discover/import real legacy data, inspect browser profiles, or record a URL,
PID, path, UA, credential, launch request, page visit or simulated history.
An explicit user label can itself contain private information; keep the file
local/private. This is not a migration of the original profile database.

## API and semantics

- `Open(trustedAbsDedicatedDir)` opens only an existing private application-owned
  leaf under a trusted parent. The app chooses/creates the fixed leaf; the
  renderer must never supply the path. Opens hold an exclusive OS file lock
  until `Close()` (idempotent).
- `Read(ids)` validates up to 10,000 distinct exact IDs. A legitimate profile
  absent from this separate catalog yields `Tags: []` (never null),
  `TagRevision: 0`, `LastOpenedUTC: ""`. Unavailable, damaged, closed, busy, or
  inaccessible storage returns error, not a fake empty result.
- `SetTagsContext(ctx,id,expectedTagRevision,tags)` is an optimistic compare-
  and-set. A real tag change increments the revision (bounded to integers exactly
  representable in JavaScript); identical ordered tags under the same revision
  are a no-op. A wrong revision returns ErrConflict. Empty slice clears tags;
  the Wails boundary must reject an unrequested null before this backend call.
- `ValidTags` is the shared Go validation: at most 16 tags, each non-empty,
  already-trimmed, valid UTF-8, <=48 Unicode code points and <=96 bytes,
  exact-duplicate-free. Cc/Cs, BOM, other Cf and boundary joiners are rejected;
  only interior ZWJ/ZWNJ format characters are permitted.
- `RecordObservedStartContext(ctx,id,startedAt)` accepts only a trusted backend
  observation after the managed browser was actually observed starting. It
  stores canonical UTC RFC3339Nano, never invents a timestamp, never changes
  tag revision or values, and does not regress on a delayed/equal observation.
  There is no renderer-callable timestamp setter in this package.

## Persistence and failure contract

The fixed `workspace-catalog-v1.sqlite` file is genuine SQLite 3 schema v1,
with an application ID, fixed 4 KiB pages, and two normalized STRICT tables
(profiles and ordered tags, foreign-key constrained). Modernc SQLite is pinned
in desktop/go.mod. SQL works only against an isolated in-memory connection,
deserializing from exact verified private bytes and serializing a validated
candidate after its transaction commits. No database connection receives a
renderer path, SQL input, extension or external database URI. Exact schema,
SQLite header/version/ID, quick integrity check, foreign keys, row limits,
tag positions, value types and bounds, and UTC timestamp syntax are checked.
Secure delete is enabled; this is not a promise of forensic removal from
storage media or backups.

Each mutation checks its cancellation and prior file identity/digest, creates
one private exclusive staging image, flushes it, rechecks the prior exact
database and stage, and publishes via a confined native no-replace link
(initialization only) or root-relative atomic replacement (existing exact
database). The parent, dedicated directory, lock, private regular-file
identity, single-link and volume/ownership/permission constraints are
rechecked. Windows checks actual local ACL and inherited private rights, not
Go's Unix mode approximation. Only known exact stage files are ever removed;
unknown layout, missing data after initialization, unsupported future schema,
unexpected links, or changed identities fail closed. A second process's
writer lock is refused. No arbitrary data directories or old JSON files are
touched. The caller must protect the trusted root against same-user hostile
processes; this is not an untrusted SQLite sandbox or a backup/recovery tool.

Cancellation prior to publication refuses; a visible proven replacement is
not falsely represented as canceled after publication. A confirmed Linux/
macOS visible result with a failed directory sync returns ErrDurability and
can be read back; uncertain rename/publication returns
ErrPublicationUnconfirmed and invalidates the current instance: reopen and
reconcile before retrying. An interrupted first initialization is not a
license to reconstruct missing history. Private leftover files must be
investigated manually; do not blindly delete them. Windows file contents are
flushed and visible identity rechecked, but its portable directory-fsync
guarantee is unavailable (no power-loss guarantee is asserted).

## Bounded tests and measured limitations

`go test -race ./internal/workspacecatalog` runs on synthetic private roots,
including real SQLite open/reopen, CAS and no-op/clear, trusted timestamp
non-regression, validation, concurrency and independent process lock rejection,
directory/file links and permissions, corrupt/future schemas, unknown or
missing files, cancellation at publication and verified-vs-uncertain results.

The database is capped at 32 MiB, 10,000 profile entries, 160,000 ordered tags;
read proof streams every authoritative byte through a fixed 32 KiB buffer, while opening and write transactions retain verified image bytes. Each mutation rewrites the whole serialized SQLite
image. This intentionally favors simple confined atomic publication over a
direct path-based journal; it is **not** a high-throughput event or history
store. Reads verify authoritative bytes even when using the admitted cache.
At larger dataset sizes/full-capacity writes, whole-image validation/serialize/
flush cost grows with database size and must be measured before widening
the bounds or increasing mutation frequency.

One real non-race Linux cloud sample (`TestWorkspaceCatalogModerateDataset`,
1,000 synthetic IDs and exactly two tags each; seeded in one SQL transaction
and one publication, then one real per-user CAS edit) observed:

| Measurement | Observed |
| --- | ---: |
| SQLite file bytes, before / after | 192,512 / 192,512 |
| Transactional fixture seed + publish | 55.283 ms |
| Read all 1,000 | 1.970 ms |
| One tag mutation + publication | 12.958 ms |
| Close + reopen + read all | 16.486 ms |

All other rows and their timestamps were compared after reopening. These are
bounded local sample timings on the test host, not a performance comparison
against the Electron/legacy architecture, or a Windows/macOS runtime claim.
Cross-compilation alone is not native validation.

See [exact read-proof benchmark](READ-PROOF-BENCHMARK.md) for reproducible same-host before/after allocation, incremental no-GC heap and time samples, including original fixture digests and raw results. This is a narrow Go read improvement, not a desktop-runtime or whole-application comparison.
