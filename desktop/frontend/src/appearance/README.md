# Preview appearance settings

The appearance module provides the raw versioned theme and locale preferences
of the isolated migration preview. It does not migrate or edit Electron
settings. The original application's menu exposes language and theme; the
preview uses the same choice semantics in a separate settings panel.

- Parent: keep a stable AppearanceBinding object containing generated
  GetPreviewSettings and UpdatePreviewSettings. Hold the useAppearance
  controller across navigation. Apply controller.theme (light/dark) and
  controller.locale (zh-CN/en/ru) to the host and actual labels. These are the
  resolved system-aware values; controller.preferences stores the original
  choices, including system. Append appearance.css to the preview shadow root.
- AppearanceSettings displays the raw saved choices and a separate draft.
  A write only occurs on a changed, explicit Save using the observed revision.
  Initialize, load, re-render, hidden view, and system media/language events
  never call UpdatePreviewSettings. When the service or store is unavailable,
  use a system presentation fallback without pretending to have saved data;
  list controls remain disabled pending successful read.
- A conflict adopts the backend-returned current preferences and requires a
  new user change/save. Publication with unconfirmed disk durability shows its
  own persistent warning even after a read. A lost/invalid save response locks
  writes until an explicit successful reread. A failed read never attempts
  store repair, initialization by frontend writes, or overwriting existing data.
  The backend may initialize a first-run store, but corruption recovery is
  deliberately not part of the renderer.
- Pending write phase is saving; parent may disable top-level navigation
  during this phase. The backend owns revision validation and persistence.

Tests: from the frontend root run npm run typecheck and
node --experimental-strip-types --test src/appearance/tests/model.test.mjs src/appearance/tests/appearance-ui.test.mjs.
The DOM fixture is separately built with Vite and supplies synthetic Wails
responses. No screenshot comparison, actual Wails/WebView execution or native
locale/OS-theme fallback verification is implied by the fixture.
