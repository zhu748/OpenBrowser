# Local proxy metadata preview

Integration: render ProxyPage with optional stable ProxyBinding, locale
(zh-CN/en/ru), and onMutationBusyChange. Append proxies.css to the existing
workbench shadow root. The parent may disable route navigation while a
confirmed save is in progress.

- Optional Wails mutation methods: CreatePreviewProxy(name, protocol, host,
  port, remark), UpdatePreviewProxy(id, revision, name, protocol, host, port,
  remark). ListPreviewProxies() returns only public metadata. The renderer
  never passes executable paths, URLs, username/password, network targets
  other than the explicit metadata host/port, refresh URLs, rotation rules,
  profile assignments, or a request to test/connect. It does not own a network
  client or call a proxy. Search, filtering and pagination are local list
  operations. Refresh is an explicit reread of the local metadata catalog.
- IPv4/IPv6 and DNS validation are syntactic only; canonical numeric addresses
  and ASCII hostname labels match the backend's supported shapes without DNS
  access. Invalid or combined credential/URL forms are rejected. Existing
  authenticated records can only change name and notes, because this preview
  cannot replace or clear credential material. Exact metadata revision is
  checked; returned records are projected to the allowed fields. Conflict,
  publication with unconfirmed durability, and unconfirmed transport/receipt
  result are distinct and request a fresh list. No write is automatically
  replayed. Missing, corrupted or stale lists are visible and lock edits.
- This is an isolated migration preview; it does not read or change the
  production Electron proxy catalog. Empty/unknown status does not mean a
  working connection. Outbound IP, assignments, IP purpose and discovery
  channel remain explicitly unknown; authentication label means only that
  credential material is reported present, not that login succeeded.

## UI reference

Fresh legacy baselines are the Windows and Ubuntu agent-light.png,
agent-dark.png, agent-create-light.png and agent-create-dark.png
(the original routes are /agent and /agent/create) at 1448×960. Preserve
the original 50px toolbar, eight data headers in original order, row density
and lower pager, plus the centered 768×382 empty-state panel and 470px
single-add form. The old side panel and header are supplied by WorkbenchShell.
Retain previous localized labels, theme colors, rectangular controls, back
action, single/batch tabs, and the old entry positions. This implementation
uses independent CSS and generic inline icons, not restricted archived UI
or literal screenshot pixels. The original empty-state right illustration
contained apparent real addresses and proxy rows; use an explicit neutral
illustration with abstract shapes and no data instead. The required local name
field and optional notes are present, and credential, test, refresh-URL,
recognition, batch and assignment interactions are intentionally unavailable.
Ubuntu legacy captures contain missing Chinese glyphs; do not intentionally
replicate the font failure. A new actual native capture at the same client
bounds and locale is necessary before claiming pixel consistency.

## Verification

From frontend root: npm run typecheck, then
node --experimental-strip-types --test src/proxies/tests/*.test.mjs.
The Vite-built component tests use only synthetic data and a DOM host; no
native Wails connection or actual network request is performed.
