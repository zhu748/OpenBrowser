# Workbench shell migration: measured old layout

The shell is rebuilt independently in React using the project's maintained
logo-pixel PNG and its maintained light/dark OpenBrowser SVG wordmarks, plus
small independently drawn geometric SVG icons. It does not import the
archived Roxy UI, proprietary fonts, captured screenshot pixels, or another
project's UI assets. The original workbench labels (zh-CN/en/ru) and row order,
including the original AI/automation grouping, are retained. The new
application's page-specific implementations are passed in unchanged.

## Integration

Mount WorkbenchShell in the existing shadow root with shell.css appended to
the owned page styles. Supply section, locale, theme, onNavigate, optional
navigationDisabled, optional stats, optional onCreateProfile/onRefresh, and
children. Keep stateful route children mounted and hide inactive panels with
hidden, as in the migration preview (do not remount a kernel task or an
uncertain browser process). Enabled nav items use data-shell-route
profiles, groups, kernels; open the workspace menu in the upper right
and choose Settings (data-shell-route appearance) for appearance settings.
Language and Theme Mode entries also open the same real appearance panel.

The original create and refresh buttons are only enabled when their actual
callbacks are supplied. The old network location, update and notification
buttons and unimplemented navigation items remain present, readable and
disabled. There is no network lookup, placeholder IP, fabricated quota, or
assumed running state. Optional sidebar counts must be actual observed
non-negative integer values; otherwise they show an em dash. The preview
badge replaces the old unlimited quota badge because the new preview store
has limits. Running count does not offer a nonexistent running filter.
Collapse and automation grouping operate in-memory. Sidebar collapse
persistence, full tooltip behavior and unimplemented menu/route semantics
remain future parity work.

## Actual old screenshot evidence

Baseline commit 229d6b4c08a5bb81076f5db9eed0b0a7a3cd207d, Electron 43.8.8.
The parent verified 40 Windows and 40 Ubuntu PNG files against the returned
manifests. Synthetic, isolated empty-workspace data; Chinese locale;
1448×960 content viewport. In particular:

| Element | Windows old geometry | React shell design |
| --- | ---: | ---: |
| Sidebar / main boundary | x=220 | 220px rail |
| Header / content boundary | y=54 | 54px header |
| Content panel | x=220..1431, y=54..943 | 16px right and bottom margin |
| Primary create | x=16..203, y=54..89 | 16px rail inset, height 36px |
| Main nav first item | x=16..193, y=102..137 | 178px item at default rail width, height 36px |
| Main nav row pitch | 38px | 36px + 2px gap |
| Usage card | x=16..203, y=844..943 | same inset, bottom 16px, approximately 100px |
| Light header background | RGB 245,251,255 | #f5fbff |
| Dark header background | RGB 0,12,20 | #000c14 |
| Selected light nav fill | RGB 200,235,254 | #c8ebfe |
| Selected dark nav fill | RGB 1,61,101 | #013d65 |

Source files: old kernels-light.png, kernels-dark.png,
browser-list-light.png, browser-list-dark.png, projects-list-light.png,
and projects-list-dark.png in the verified native baseline bundles.
The Ubuntu capture has missing Chinese glyphs; this is a baseline environment
font limitation, not an appearance to deliberately replicate. Install
appropriately licensed CJK fallback fonts for a controlled additional
comparison, keeping the first evidence intact.

## Native visual regression plan (not yet performed on this implementation)

1. Build the actual Wails preview, launch on each real host using isolated test
   data, select zh-CN and light/dark themes, and set **content** viewport
   1448×960 at 100% scale. Capture only the client area (excluding system
   title bar/borders). Use Windows native client bounds with scale recorded,
   and Ubuntu native WebKitGTK bounds with matching scale. Do not compare
   resized images or screen captures with different crop origins.
2. Capture kernel, profile and project routes with equivalent empty local
   data, stable fonts, animation at rest and matching theme. Preserve PNGs
   and SHA-256 hashes in a manifest, and record native WebView version,
   locale, viewport, system font availability and application commit.
3. Compare each same-platform/state pair via compare_shell.py (Pillow).
   It reports raw header, sidebar, content and usage regions, RGB error
   summaries and sampled anchors, not a fake pass. The authorized old
   captures are input only, not bundled as runtime images. Examine every
   visible difference, including geometry, borders, hover/focus, wording,
   icons and contrast. Dynamic old public location is intentionally not
   recreated; unavailable actions and truthful preview counters are explicit
   deviations. Do not discard all changed pixels relating to these deviations.
4. Capture narrower and wide windows, alternate locale lengths, collapsed
   sidebar, folded automation group, and settings popover states. Verify
   keyboard focus, navigation lock during writes/launches, browser title and
   parent-child window behavior. Record discrepancies and iterate; the
   current DOM tests assert actions and structure, not native pixel parity.

Run the shell component tests from frontend root:
node --test src/shell/tests/shell-ui.test.mjs. Vite builds the actual shell
component in a private synthetic fixture and uses jsdom; no real browser
launch, network access, process or external service is attempted.
