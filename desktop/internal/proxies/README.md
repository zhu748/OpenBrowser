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
  publication leaves the previous record; `ErrDurability` means the new
  result was published but directory durability could not be confirmed.
  Do not automatically repeat a write after either condition.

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
Private regular file/link checks use a pinned `os.Root`; Unix modes are
owner-only and Windows relies on the trusted user's parent ACL. Publication
writes an exclusive stage, flushes it, then replaces the target in the same
directory. No delete/copy fallback. Unix also syncs the directory; Windows
cannot promise power-loss directory durability. Interrupted stages are not
replayed; corrupt/unknown files are preserved.

```sh
cd desktop
go test -race -v ./internal/proxies
go vet ./internal/proxies
```

Tests exercise only synthetic metadata and random temporary directories:
validation without DNS/network, atomic publication failures, optimistic
concurrency, lock contention, strict snapshots, credential key/nonce and
tampering, projection redaction, and symlink/hardlink protection on Unix.
Native Windows/macOS runtime verification remains separate from cross-builds.
