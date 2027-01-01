# Local browser configuration reference page

Use the isolated React `TemplatePage({binding, locale,
onMutationBusyChange})` from this folder, `TemplateBinding` in `data.ts`,
and `templates.css?inline` inside the desktop shadow root.

The layout retains the native Windows **My Templates** reference evidence
(`templates-light.png`, `templates-dark.png`): centered 1004px content,
header actions, rounded saved-template collection, 60px collection heading,
and 69px empty area. Colors are sampled from the real legacy captures.
Text, forms, errors and scope are localized to zh/en/ru. This preview is
a local, inert browser-configuration reference catalog, never an automation
or task template store. Import, apply, delete and unimplemented actions are
disabled, not wired to placeholders or dummy successes.

The native API is strictly List / Get / Create / Update. Every record must
carry `generationStatus: 'not-checked'` and explicit schema-1 unchanged UI
language and theme. The list shows a stored family/tag/hash reference,
not current availability, a verified launch, or an installed profile.
Create and same-family reference changes require a fresh observed exact
verified installed kernel selection. No release is preselected, and channel
classification is stated only when known. The native backend independently
checks the reference on save. An existing metadata-only edit may retain
its exact recorded reference without current availability verification;
the editor makes that distinction explicit. Family cannot change in place;
no arbitrary settings, paths, URLs, execution, injection, store, network or
automation are supplied.

The editor fetches the current record by ID, uses its optimistic revision,
and requires a deliberate save. Labels/remarks match backend Go Unicode
White_Space trimming and length rules, reject controls, bidi/BOM and URLs.
Only allowed DTO fields are projected. Successful mutation receipts must
match the submitted metadata and exact generation, creation/revision/time
constraints; conflict must carry the actual current same-ID record. Never
optimistically publish or replay a failed/unknown mutation. Conflict refreshes
the list read-only; unknown or durability-uncertain outcomes block new edits
until a deliberate successful manual refresh observes the catalog. The
uncertain safeguard survives normal route remounts. The navigation busy
callback covers opening, editing and mutation reconciliation, and form
submission uses a synchronous guard against double-click.

Verification from `desktop/frontend` (synthetic DOM/native mocks):
`node --experimental-strip-types --test src/templates/tests/model.test.mjs`,
`node --test src/templates/tests/template-ui.test.mjs`,
and `npm run typecheck`. No native GUI, browser application, or visual parity
acceptance is implied by these tests.
