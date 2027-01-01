# Phase A: inert preview metadata SQLite publication (internal only)

The Go-only publisher accepts a one-shot opaque candidate derived from the
already-open preview profiledb's verified, frozen schema-2 metadata. It is not
a Wails write binding, CLI, source picker, generic database reader, second
authoritative store, activation, restore, or user-facing migration. Tests use
only synthetic private roots; no real preview or old user data is tested.

The **artifact is private and not anonymous**. Its seven STRICT relations
preserve the actual preview metadata, including group/profile names, the
user-entered remarks (these can themselves contain sensitive text), profile
and group IDs, references/revisions, assigned and unknown window numbers,
numbering high-water mark, selected browser family/version/kernel digest,
favorite/archive/blank-page preferences, active/retired data-directory IDs,
and the historical import keys, source and plan/receipt/tree/draft digests,
target IDs, source rows and group revisions. It includes the exact frozen
source metadata digest. There is no additional encryption. Do not distribute
it as an anonymous diagnostic or store it in shared directories. The
separate existing compatibility check still returns **only aggregate counts**
and schema versions to the renderer. Publication returns file name, digest,
size and aggregate metadata counts, not values or an arbitrary path.

No browser data directory content is read or copied; no cookies, credentials,
browser history, user-agent/identity settings, original Electron stores,
independent workspace tags/history, account/proxy/template stores or other
file domains are exported. A canonical in-memory SQLite candidate does not
establish actual browsers' compatibility or ensure complete recovery.

## Publication gate

- Trusted caller must explicitly confirm metadata-only scope and supply a
  pre-existing, dedicated, empty private directory. No directory creation,
  permission modification, arbitrary-file access, overwrite or reuse.
- The candidate owns a separate source descriptor and one per-store heavy
  conversion/export gate. The checked JSON decode, normalized SQL transaction
  and independent equivalent decode occur in memory. Claim is single-use.
- Target reuses existing private local root/ACL/stage checks. Refuse overlaps
  by canonical paths and actual visible ancestor identities. Linux requires
  equal actual mount IDs from both held handles plus bounded namespace
  mountinfo with no visible subordinate source mount; cross-mount, unproven
  mount ID, unreadable mountinfo or ambiguity fail closed. Windows requires
  the same normalized actual volume GUID, disjoint normalized handle paths,
  and rejection of reparse ancestors. Darwin/other platform mount alias
  proof is not implemented; export deliberately fails unavailable. The
  separate read-only check is unaffected.
- File staging is exclusive and private. Content is synced and rechecked,
  with one no-replace link under the existing Store proof/mutation lock.
  Only the identified temporary link is removed. Directory sync and an
  independently reopened, single-link, private, exact byte and full SQLite
  semantic readback are required; final source proof is checked again.
  During independent decoding the Store mutation lock is not held.
- Prepublication cancel or source/target conflict yields no receipt and
  leaves unrelated files untouched. After possible publication, uncertain
  results preserve private evidence rather than delete or automatically
  retry. Verified visible bytes with uncertain directory sync are reported
  as durability uncertain (not success without qualification); Windows has
  no portable directory fsync guarantee. Context bounds and local filesystem
  checks are not hard resource/elapsed-time or power-loss guarantees.
- The mount/identity checks assume the trusted app and ordinary local
  filesystem boundary; they are not protection against a privileged process
  changing namespace/mounts or an actively malicious same-user process
  outside this protocol. No recursive source traversal or permission changes
  are performed.

The future **Phase B**, if separately approved, needs informed user consent
about real names, notes and identifiers, a native user selection of an
empty private independent directory, current app service identity and
operation-coordination checks, truthful receipt/uncertain outcomes, and
native end-to-end acceptance. Neither formal storage cutover nor a complete
browser backup or recovery workflow is implemented here.
