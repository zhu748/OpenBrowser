# Preview local metadata API

This is a **disabled-by-default Go service**, not the existing Electron API.
Importing it does nothing. No app startup, Wails binding, menu, fixed port,
environment variable or persistent setting enables it.

## Owner and client contract

1. A future native controller must obtain explicit opt-in. Adapt an already-open
   preview catalog and an optional callback that observes an existing process
   supervisor: `src, err := localapi.FromStores(store, observe)`. Never lazily
   launch a supervisor or open legacy data inside the callback.
2. `srv, token, err := localapi.Start(appCtx, src)` listens **only** at the literal
   IPv4 address `127.0.0.1`, on a fresh OS-assigned port. Read `srv.Address()`.
   Supply address and token privately to the authorized local client. Do not
   put the token in a URL, log, analytics, command line, renderer bootstrap,
   status reply or persistent configuration. The service keeps only a verifier.
3. Send a bodyless GET and exactly one `Authorization: Bearer <token>` header.
   No cookie, query key, forwarded identity, CORS or public health check.
   Exact Host/port and a loopback peer are required. Browser Origin / Fetch
   Metadata requests are denied. Use a direct native HTTP client without a proxy.
4. Call `srv.Close()` on disable before closing the store. Canceling `appCtx`
   also stops the server; `<-srv.Done()` waits for teardown. Starting again
   issues a new 256-bit random token. The service writes nothing to disk.

| GET route | Returned information |
| --- | --- |
| `/preview/v1/status` | Static service name, contract version and read-only flag. Not a store or system health check. |
| `/preview/v1/profiles` | Active (non-archived) preview ID, optional group ID, family, release label, revision. |
| `/preview/v1/groups` | Preview group ID and revision. |
| `/preview/v1/processes` | Observed profile ID, running/stopping/exited/failed state, cleanup-unconfirmed flag. Archived profile IDs are omitted. No observation is **not** proof of a stopped process. |

When the owner attaches a controller (`StartWithController`), the same token, loopback and request rules also gate these per-profile operations; without one every operation answers `403 read_only` and `status` reports `readOnly: true`:

| Method and route | Body | Effect |
| --- | --- | --- |
| `POST /preview/v1/profiles/{id}/start` | none | Launch the profile through the normal launch path (stored identity, proxy, extensions). |
| `POST /preview/v1/profiles/{id}/stop` | none | Stop the running profile. |
| `GET /preview/v1/profiles/{id}/tabs` | none | Pages open in the running profile. |
| `POST /preview/v1/profiles/{id}/tabs` | `{"url":"https://…"}` ≤ 1 MiB | Open an absolute http(s) URL in a new tab. |
| `POST /preview/v1/profiles/{id}/tabs/close` | `{"target":"<id>"}` | Close one tab. |
| `GET /preview/v1/profiles/{id}/cookies` | none | Export cookies of the running profile. |
| `PUT /preview/v1/profiles/{id}/cookies` | `{"cookies":[…]}` ≤ 1 MiB | Import cookies; a malformed set changes nothing. |

The profile id must be 32 lowercase hex characters. Only ids, http(s) URLs and cookie fields are accepted — never an executable path, a kernel flag or a page script. Failures answer a bare `operation_failed` (400; 409 without an automation endpoint, 429 when busy or short of host resources) with no kernel detail.

The last three metadata routes accept only `offset` (default 0, maximum 2^30) and
`limit` (default 50, range 1–100) as canonical unsigned decimal integers.
Lists return `{"items":[],"nextOffset":null}`; a non-null offset indicates
another page was observed. The built-in stores list by profile/group ID. Each
request is a fresh snapshot, so concurrent changes can shift pagination.
The built-in store adapter filters all archived profiles and their retained
process observations before applying offset/limit/lookahead; local callers
do not get an archive catalog, archive flag, or archive/restore action. Group
records remain intact even if some/all linked profiles are archived.

Names are deliberately excluded: even a display label can contain a private
URL or account name. No paths, data-directory IDs, archive digests,
credentials, raw errors, OS PIDs, raw process details, URLs or debug endpoints.
Projectors construct new structs from explicit fields and validate every
identifier, version, revision and enum before serialization.

Application failures return HTTP status plus `{"error":"fixed_code"}`: 400
invalid query, 401 missing/invalid token, 403 wrong peer/origin/authority,
404 unknown route, 405 wrong method (Allow: GET), 413 body not allowed, 414
overlong target, 503 busy/invalid source/timeout. Requests malformed at the
HTTP protocol level can be rejected by Go before the JSON handler runs.

## Mapping and gaps

References under `Browserapp/automation/`: `api/route-registry.js`,
`api/profile-routes.js`, `api/responses.js`, and `local-api-server.js`.

| Existing Electron surface | Preview decision |
| --- | --- |
| `/`, `/status`, version aliases | No root/legacy alias; authenticated static contract status only. |
| `/api/profiles`, `/api/v1/user/list`, `/api/v2/browser-profile/list` | Paged safe projection of **Go preview** records. Not the same envelope or IDs; no debug endpoints or proxy information. |
| Group metadata | No stand-alone group-list entry in the legacy HTTP registry. New preview-only read endpoint. |
| `/api/browser/active` and aliases | Observation list includes terminal/uncertain states; does not reproduce the active/debug-directory API. |
| Detail, mutation, browser control, proxy, sync, RPA, MCP, identity, screenshot and other routes | Not implemented or forwarded. No external requests, WebSockets or browser automation. |

## Limits and verification

- Up to 32 accepted connections and eight concurrent data operations. Header
  budget 8 KiB (with Go HTTP parser overhead), target budget 256 bytes. No
  bodies, including chunked ones. At most 64 KiB and 100 validated output rows
  per response (one additional lookahead).
- Header/read/source/write/idle limits: 2/4/3/5/10 seconds. Shutdown drains
  HTTP for up to two seconds, then force-closes connections. The standard
  timeout handler cancels source contexts and returns 503 on timeout.
- A custom Source must respect context and the requested window. Go cannot
  kill arbitrary blocked callbacks. The built-in adapter projects only the
  requested page, but the existing store/supervisor first obtains its in-memory
  list under its own lock. A delayed store read may finish after its HTTP
  timeout; it still holds one of the eight slots. No cross-page snapshot,
  OS-user identity assertion, remote access support or stolen-token protection.
- From `desktop/`: `go test -race -v ./internal/localapi`. Covers actual store
  projection, denied input, pagination, source deadline, saturation, real TCP
  GETs, token rotation and listener shutdown. TCP-specific tests explicitly
  skip only when the runtime denies loopback socket creation. Native UI
  integration is deliberately not part of this package.
