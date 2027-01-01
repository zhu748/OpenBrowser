# Preview proxy metadata catalog

An independent, user-entered network-settings catalog for the Go migration
preview. It does **not** configure a running browser, make or test a proxy
connection, resolve DNS, read an exit IP, refresh a proxy, rotate endpoints,
apply identity overrides, request external services, or read real legacy data.
The package is not wired to Wails or application startup.

## Native caller contract

- `Open(dir, nil)` opens/creates a metadata-only catalog. `dir` must be a
  clean absolute dedicated child of an existing trusted, per-user preview
  directory, **not** a legacy directory.
- `Create(Draft, RetainAuth())`, `Get(id)`, `List()` and
  `Update(id, expectedRevision, Draft, RetainAuth())` are explicit metadata
  operations. Lists are ordered by generated 32-character IDs. Update is a
  full draft replacement, not a lossy patch. A no-op does not change
  timestamps, revisions or disk bytes. `Close()` releases the catalog lock.
- Draft accepts a required display name, protocol (http/https/socks4/socks5),
  separate host and integer port (1–65535), optional remark. It accepts
  canonical IP literals (including bracketed IPv6 normalized to the IP),
  ASCII DNS labels/A-labels and single-label hostnames; no URL, authentication
  in host, DNS resolution, numeric shorthand, IPv6 zone, unspecified or
  multicast address. Names/remarks must be benign metadata, not URLs or
  credentials; obvious URL strings and controls are rejected.
- `View` contains ID, metadata, revision, authenticated flag and timestamps.
  It never includes usernames, passwords, raw URL, ciphertext, key or paths.
  A renderer receives only this view, never an internal store/row.
- `ErrStale` returns the authoritative current View on Update. A failed
  publication does not replace the primary; `ErrDurability` means atomic
  replacement occurred in the pinned catalog, but its directory durability or
  subsequent visible identity could not be confirmed. The returned receipt
  is not proof that a detached/replaced catalog is the currently visible one.
  Read/reconcile, and do not automatically repeat a write.

## Credentials: intentionally gated

An authenticated record can be created only by an explicitly authorized
native backend with an injected, trusted cryptographically random **32-byte
key** and `SetAuth(username,password)`. The AES-256-GCM implementation uses
fresh random 96-bit nonces and authenticates store ID, record ID, protocol,
host and port as associated data. A nil key does not allow authentication
writes and does not open a catalog containing encrypted credentials. Invalid
length/zero keys are rejected. Wrong key or ciphertext modification fails
closed without rewriting the catalog.

`RetainAuth()` (also the zero value) preserves auth only at the same endpoint.
To change an authenticated endpoint, explicitly choose `ClearAuth()` or
`SetAuth(...)`. SetAuth replaces both fields together. HTTP/HTTPS fields are
limited to 4096 UTF-8 bytes each; SOCKS5 to 255. No SOCKS4 authentication.
Secret inputs are opaque, redacted to ordinary formatters and omitted from
JSON; no credential-read/decrypt API is exported.

This package does **not** provide a keyring, credential import, key derivation,
fallback key file, plaintext storage mode, or credential transport. Until
the application has a reviewed OS-protected key lifecycle, leave credential
entry/import unavailable at the desktop boundary and use nil-key metadata.
Do not expose a key, AuthChange or secret input via ordinary renderer state,
logging or diagnostics. Immutable memory cannot promise forensic erasure.
Removal omits ciphertext from the current snapshot; no secure erasure of old
filesystem blocks or protection against complete local file rollback is claimed.

## Legacy mapping (static inspection only)

Source: `Browserapp/automation/proxy-store.js`
(`normalizeProxyRecord`, version-2 ProxyStore) and
`Browserapp/network/proxy-config.js` (`buildProxyConfig`).

| Legacy field | Preview behavior |
| --- | --- |
| id, name, protocol, host, port, remark | New preview-only IDs, validated human-entered metadata; no automatic import or fallback labels. |
| username, password, authenticated | Encrypted-only credential storage with native key; only authenticated flag projected. |
| raw, chromeUrl | Not stored or returned. URL input is not accepted. |
| create_time, update_time | Preview UTC timestamps plus exact optimistic revision. |
| refreshUrl, ipChannel, maxConcurrency, lastCheck, lastIp, geography, latency, lastErrorClass and all probe result fields | Not implemented; no testing, refresh, rotation, assignment or network activity. |

Protocol aliases, legacy IDs, legacy encrypted-file formats, record migration,
delete/bulk operations and browser integration are not part of this slice.

## Persistence & testing

The versioned catalog is a canonical bounded JSON snapshot (up to 1,000 rows,
16 MiB). Credentials within it are individually sealed; other metadata is not
encrypted by this component. A cooperating process holds an exclusive OS lock
for the store lifetime. No unknown directory files are opened or modified.
The catalog retains pinned parent and child `os.Root` handles with their
directory identities. Before reads/writes and after replacement it checks that
both still match the originally configured visible paths, the parent's direct
child and the same owned lock inode. A renamed/detached root, a substituted
parent/root or alias/reparse point is not silently adopted. Unix requires a
current-user-owned parent that is not group/other-writable and an owner-only
catalog/files; Windows rejects reparse points and relies on the trusted
per-user parent's ACL. A fresh (or interrupted empty) directory is flushed
through the parent before first lock/state initialization on POSIX.

An open handle retains the original catalog StoreID. Reads require canonical
state and snapshot file identity; mutations bind to the exact prior file
identity and SHA-256 of bytes, and recheck the prior state and owned stage
identity/content just before each attempted native replacement. Publication
writes and flushes an exclusive stage then replaces the target in the same
directory. No delete/copy fallback. Directory sync and post-publication
identity/content verification bracket publication; Windows flushes files but
cannot promise power-loss directory durability. A changed visible root/primary
after replacement yields ErrDurability rather than false authoritative success.
An interrupted stage is not replayed and is removed only when the same verified
primary and the exact private regular pending identity still exist. Substituted,
linked, corrupt/unknown files are preserved. These checks detect the tested
accidental/unsupported external replacements; they are not an atomic defense
against arbitrary simultaneous same-user filesystem tampering or complete
catalog rollback between Open lifetimes.

```sh
cd desktop
go test -race -v ./internal/proxies
go vet ./internal/proxies
```

Tests exercise only synthetic metadata and random temporary directories:
validation without DNS/network, atomic publication failures, optimistic
concurrency, lock contention, strict snapshots, credential key/nonce and
tampering and projection redaction (existing synthetic credential coverage),
Unix symlink/hardlink protection, parent/root move/swap/alias refusal, writable
parent refusal, initial parent-flush fault and retry, foreign StoreID, external
primary bytes/inode changes, staged-file edits/substitution, identity-proven
pending cleanup, and post-rename detachment or visible-primary replacement
reported as uncertain publication. No real account or connection is used.
Native Windows/macOS runtime verification remains separate from cross-builds.
