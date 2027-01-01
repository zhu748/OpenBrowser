# Platform account metadata preview

The local account preview follows the owned legacy route layout from
`Browserapp/frontend/src/workbench/accounts/` and the native Windows/Ubuntu
baseline captures `account-list-light/dark.png` / `account-create-light/dark.png`.
It preserves the 44–50 px list header/toolbars, table columns, bottom pager,
centered 768×382 empty card, and centered 480 px single-item editor with a
bottom action row. Original credential fields and batch/import controls are
visible only as explicitly disabled, non-input placeholders; unavailable
operation columns use an em dash, never fake account or login status. The empty
card uses a new local vector/HTML schematic, not actual account names, URLs,
captured user data, third-party brand assets, or archived artwork. These layout
choices are baseline-informed, not a claim of native screenshot parity.

Integration imports `AccountPage`, `AccountBinding` from `data.ts`, and
`accounts.css?inline` into the existing desktop shadow root. `AccountPage`
accepts `{binding?,locale,onMutationBusyChange?}`. Pass real generated bindings
only if native methods exist:

- `ListPreviewAccounts()` returns `[{id,label,platform,remark,revision,createdAt,updatedAt}]`.
- `CreatePreviewAccount(label,platform,remark)` and
  `UpdatePreviewAccount(id,revision,label,platform,remark)` return
  `{account,conflict,durabilityUncertain}`.

The frontend reads only allowlisted display metadata and validates it against
the independent Go catalog in `internal/accounts/model.go`, not the old legacy
account database. It retains exact user text and Unicode rune bounds, rejects
control/format characters, explicit URL-like syntax, and common email-shaped
login identifiers in the label/platform. This is not a comprehensive secret
detector; the UI explicitly instructs users not to enter credentials or any
other sensitive data. There are no login, URL, password, token, session, 2FA,
network, import/export, profile assignment, or browser-open bindings or input
fields. Local search and pagination use only already-read display metadata.
Unknown wire fields and native error details are never rendered. Missing or
corrupt data is not treated as a known empty list. Account metadata is ordinary
plain text, not links or HTML.

Mutations require a fresh known list and an explicit Save. Same-record revision,
creation time, exact draft, and post-save receipt/state are checked. A confirmed
receipt is reread; conflict, durability uncertainty and unknown transport or
receipt are distinct. No mutation replay occurs. Failed rereads retain stale
metadata, disable editing and allow manual read refresh. Save & Add Another is
an explicit single save followed only by a blank metadata draft when the
receipt and reread agree and capacity remains. It does not submit a second
record. No automatic creation, deletion, linking or login occurs.

Synthetic fixture tests (no real account data or native credentials/network):

```sh
cd desktop/frontend
node --experimental-strip-types --test src/accounts/tests/*.test.mjs
```

Tests cover bounds/shape/known list, exact text, URL/login rejection, nanosecond
comparison, receipt validation, disabled credential-like elements, explicit
create, revision conflict, durability uncertainty, unknown result, stale reread,
search/paging, three locales and no unapproved operations. Native Wails/OS visual
verification is a separate integration step.
