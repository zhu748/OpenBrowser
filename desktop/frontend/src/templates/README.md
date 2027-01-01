# Local browser configuration reference page

Use the isolated React `TemplatePage({binding, locale,
onMutationBusyChange,onOpenWindowDraft})` from this folder, `TemplateBinding` in `data.ts`,
and `templates.css?inline` inside the desktop shadow root.

The layout retains the native Windows **My Templates** reference evidence
(`templates-light.png`, `templates-dark.png`): centered 1004px content,
header actions, rounded saved-template collection, 60px collection heading,
and 69px empty area. Colors are sampled from the real legacy captures.
Text, forms, errors and scope are localized to zh/en/ru. This preview is
a local, inert browser-configuration reference catalog, never an automation
or task template store. Import, automatic apply, delete and unimplemented actions are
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

### Explicit template to ordinary new-window draft

A host that exposes both the template detail/inventory methods and ordinary
profile creation shows the explicit Open New Window Draft button. This is
not template execution. The selected row must still match the exact native
ID, revision, metadata and generation reference; read the verified installed
inventory, then reread the template to reject replacement during verification.
Only the exact family, version and archive SHA-256 plus an ephemeral source
ID/revision enter the ordinary single-profile DraftEditor. The editor uses
a fresh verified inventory read, leaves name and project editable (blank
name, unassigned project), and never copies the template name, remark, tags,
browser configuration, user history, or unsupported properties. The source
generation is fixed in this draft; unavailable, corrupt or ambiguous exact
generation prevents save, never automatically selects another version.
A changed template at explicit save is also refused before any profile
mutation. The existing native CreatePreviewProfile independently verifies
the exact generation at creation; there is no cross-store atomic template
transaction claim. An opened draft, cancellation, navigation or stale
response does not create or launch anything. Earlier incomplete bindings
keep broad Apply Template disabled. The production entry tests exercise
explicit save, stale template, corrupt/removed generation, cancellation and
no automation/navigation side effects.
