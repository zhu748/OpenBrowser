# Browser capability policy (preview)

This package is separate from the browser process supervisor and the
OpenBrowser workbench's appearance/language settings. It does not launch a
browser, generate arguments, apply preferences, or read a user's existing
profile. The sole configuration that currently passes policy without an error
is unchanged native browser preferences. There is no hidden fallback to an
unsupported engine configuration.

## Interface

- `FromInstalled(kernels.Installed) Target` projects immutable release
  identity: kernel, tag, OS/architecture, archive digest and expanded-tree
  digest. Only use backend-owned verified inventory. The projection itself
  does not verify integrity or confer permission to start a browser.
- `Lookup(Target) Capabilities` reports exact-reviewed-artifact status and
  independently reports each of three allowed categories of adapter support.
  Every capability carries an explicit boolean, evidence level and reason.
  New releases, new platforms or changed binaries are unreviewed, even with
  identical display names/tags. This is independent of kernel availability
  and installation.
- `Default()`, `Decode([]byte)`, `Config.Validate()`, and
  `Config.ValidateFor(Target)` provide a bounded versioned JSON model.
  Example:
  `{"schema":1,"uiLanguage":"unchanged","uiTheme":"unchanged"}`
  A syntactically recognized non-default preference is rejected with
  `ErrUnsupported` unless the exact artifact's implementation has been
  verified. Invalid or unknown fields are rejected with `ErrInvalid`.
  `unchanged` means **do not modify the browser profile**; it does not reset
  the browser to system preferences. An accepted no-op grants no permission
  to launch or apply anything.
- No arbitrary paths, arguments, environment variables, browser preference
  names, hardware settings, scripts, or identity modifiers are represented.
  Existing browser-profile ownership/path checks belong to the native
  profiledb/processes stores. Never resolve a browser profile from a
  capability-report field.

## Evidence and matrix (2027-01-01)

| Exact reviewed target | Version check | Managed profile directory | Browser UI language | Browser UI theme |
|---|---|---|---|---|
| Fingerprint Chromium 158.0.8127.107, Linux amd64 TAR.XZ | verified exact extracted binary | **disabled**, bounded historical restart rejection before the second start (Ubuntu 22.04 hosted test only) | **disabled**, upstream language/OS behavior differs | **disabled**, upstream browser appearance only |
| Camoucat v159.0-beta.54, Linux amd64 ZIP | verified exact extracted binary | **historical native observation**, exact two-profile independent lifecycle, same pin/directory restart in isolated CI; does not certify all launches | **disabled**, upstream language pack support only | **disabled**, upstream theme support only |
| All other releases/platforms/archives/payloads | unreviewed | **disabled** | **disabled** | **disabled** |

Real Linux version/help probe used the installed manifests' checked executable
entry point, after full expanded-tree revalidation. It observed
`Chromium 158.0.8127.107` and `Camoucat Camoucat 159.0-beta.54` (actual
duplicate product name). Camoucat help advertises a profile argument but did not
advertise a no-remote option. Help does not prove actual directory ownership,
process isolation, correct preference application, or persistence. The later [exact Linux native receipt](../../../docs/refactor-wails/evidence/shared-generation-linux-130.json) (requested commit `8106b06239500c699366bc988cbd4f10a3ad428c`, run 53178093317) records 25 successful runtime phases with two disposable Camoucat profiles, independent stop/restart, distinct owned directories and unchanged pin/tree. That narrowly scoped evidence supersedes the stale help-only classification for this exact payload, not any other generation/platform. It does not validate browser content or preference settings. This package continues to expose `supported: false` on all three categories, since evidence reporting is not authorization to launch or mutate a browser. The renderer labels observed lifecycle separately from unconfirmed support.

The exact Chromium [Jammy native receipt](../../../docs/refactor-wails/evidence/chromium-jammy-runtime-fa460d3f.json)
(requested commit `fa460d3f861b8c9711ca6cbe74ca1cd1031b22bb`, workflow run
[53196704696](https://github.com/zhu748/OpenBrowser/actions/runs/53196704696))
records one isolated two-cycle attempt: the first native start and owned stop
were confirmed; before the second start the installed-tree integrity check
rejected a tree with one extra empty directory (675→676 entries; no changed
existing regular-file bytes). This is a historical negative observation
on an Ubuntu 22.04 hosted runner, **not** a claim about the current user's
machine. The fixed evidence code applies only to the same Linux amd64
Fingerprint Chromium tag, archive SHA-256 and tree SHA-256 after current
verification. No unsupported launch/mutation is enabled. Preserve existing
data; do not bypass integrity, delete directories or repeatedly retry.
The renderer consumes the fixed evidence code rather than free-form
diagnostics; an older static report does not invent the newer warning.

Primary upstream references (describe **parent** browser behavior, not this
adapter's behavior):

- [Chromium user data directory](https://chromium.googlesource.com/chromium/src/+/HEAD/docs/user_data_dir.md)
- [Chrome desktop UI language settings](https://support.google.com/chrome/answer/173424)
- [Chrome browser appearance settings](https://support.google.com/chrome/answer/9275525)
- [Mozilla Profile Manager](https://support.mozilla.org/en-US/kb/profile-manager-create-remove-switch-firefox-profiles)
- [Mozilla browser UI language](https://support.mozilla.org/en-US/kb/use-firefox-another-language)
- [Mozilla browser themes](https://support.mozilla.org/en-US/kb/use-themes-change-look-of-firefox)

To reproduce the version/help checks locally, first download and verify the
exact reviewed distributions using the kernel package. Then on Linux amd64
run `OPENBROWSER_CAPABILITY_TEST_STORE=/absolute/disposable/installed/root go test -v -run TestLiveIdentityAndHelp ./internal/browserconfig`
from desktop. The opt-in test verifies both complete installed trees again,
executes only version/help in a temporary home, and makes no browser profile
or preference request. It does not download or provision a kernel, establish
native launch parity, or modify the installed generation. Never point it at
a live installation. Normal unit tests perform no downloads or browser
execution.

Before a future entry can mark a feature supported: review the official
feature documentation and exact distribution; confirm the installed browser
under its normal security configuration; use an application-owned disposable
profile; demonstrate the preference or managed-directory behavior and reopen
persistence without modifying another profile; test the exact target OS.
No inference from another engine or a higher version.
