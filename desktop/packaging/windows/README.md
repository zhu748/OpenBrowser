# Windows x64 migration-preview installer (not a release)

This is an isolated, unsigned test installer for the native Wails preview.
It installs **only** the exact hash-checked Windows amd64
`OpenBrowser-preview.exe`, an uninstaller and an ownership marker. No browser
kernels, WebView2 runtime, updater, Electron files, services, migration code,
credential data, network installer, or legacy installer are bundled.

## Contract and limits

- NSIS requests normal user execution. It writes only the current user's
  `%LOCALAPPDATA%\Programs\OpenBrowser-Migration-Preview` program leaf and a
  distinct HKCU uninstall entry. The fixed install path cannot be redirected
  to an existing application by `/D`; installer reserves a new leaf and
  refuses existing directories/registrations rather than replacing anything.
  It also refuses an existing reparse-point Programs parent. Like the rest of
  the preview this assumes the current user's local application-data parent is
  trusted; it is not a defense against a hostile process with the same user's
  write privileges.
- The GUI installer does not launch the preview. Run
  `%LOCALAPPDATA%\Programs\OpenBrowser-Migration-Preview\OpenBrowser-preview.exe`
  manually. The preview appears separately in Installed Apps. There is no
  shortcut or auto-update in this test package.
- Uninstall verifies the fixed, non-reparse install location and exact package
  marker (including original executable digest). It removes only the three
  package files and the preview's own registry key, then attempts a
  **nonrecursive** empty-directory removal. All app settings, legacy programs,
  profiles, kernels, backups and unexpected files remain. A locked executable
  fails removal rather than force-killing the browser or scheduling deletion
  at reboot. A failed install/uninstall may leave package-owned fragments;
  inspect and recover them manually if no valid uninstaller remains. There is
  no upgrade/rollback transaction yet. User data is never reset to recover.
- Requires a compatible WebView2 runtime already installed. No runtime
  downloading, hidden elevation, signing, or prerequisite repair is offered.
  Intended for Windows amd64; Windows ARM emulation is outside validation.
- SHA-256 checks match the tested input and published artifact bytes; they are
  not Authenticode signatures. NSIS setup itself is a 32-bit installer stub
  carrying the 64-bit application, with an as-invoker manifest. Do not call
  this a trusted or generally available release.

## Exact Windows GitHub Actions gate

Use a fresh disposable Windows x64 runner, from `desktop`, with Go/Node
dependencies and source verified by the existing migration workflow. Build
the frontend and preview executable, and retain the existing process window
startup/close step **before** packaging. The workflow records the executable's
SHA-256 before the smoke, checks it again afterward, verifies the checkout's
commit/tree and clean source state, and passes the same tested digest to the
build and installed executable smoke. A uniquely named runner-private
directory under RUNNER_TEMP (outside checkout) receives the native binary;
the standalone window opens from that directory with an explicit working
directory. The same absolute executable/digest feeds NSIS. Clean-source
gates run after checkout, binding generation, build, standalone native smoke
and installed native smoke; any dirty tracked or untracked entry fails
closed with bounded repository-relative status output. No unexpected file
is ignored or removed to force provenance acceptance.
The generated Wails bindings use an explicit LF checkout attribute, and
each guard also verifies raw file Git hashes against the exact source
blobs (not just text-normalized Git status). Failed checks report bounded
binding-only line-ending, mode and diff evidence.

On the migration branch, packaging workflow/script/attribute changes still
automatically run the installer gate. A push affecting desktop source with
`[verify-preview-installer]` in the head commit message also requests the
same native gate, without a dummy packaging change. For an unchanged commit,
use the Windows preview installer workflow's manual dispatch on the migration
branch. Other desktop pushes run only the cheap selector; a failed source
comparison requests the native gate conservatively.

This ties the package manifest's optional
`sourceCommit` and `sourceTree` fields to the checked out CI source rather
than labelling an older binary as a newer commit. Compare them against the
GitHub Actions run's exact head commit and its Git tree. These values are
provenance metadata, not signatures or a reproducible-build attestation.
Run the following PowerShell 7 steps after that successful gate; a build
without native smoke validation is not sufficient. On a fresh GitHub-hosted
Windows runner use the included pinned NSIS
provisioner, even if another version is preinstalled. It downloads the
[official NSIS 3.11 portable ZIP](https://sourceforge.net/projects/nsis/files/NSIS%203/3.11/nsis-3.11.zip/download)
from the project's SourceForge HTTPS download service, permits HTTPS-only
redirects to official mirrors, checks the release-published SHA-256
`c7d27f780ddb6cffb4730138cd1591e841f4b7edb155856901cdf5f214394fa1`
and exact archive size before extraction, checks the extracted launcher
and compiler hashes, and asserts `v3.11`. No NSIS installer, elevation,
package manager, global PATH change, registry write or fallback provider
is involved. Tool files stay under `RUNNER_TEMP`. The provisioner refuses
non-Windows, non-GitHub-hosted or non-CI invocation. Capture the launcher
path and use it explicitly in the same PowerShell step so the process-scoped
NSISDIR points to the pinned tree.

```pwsh
# Existing migration build (from desktop):
# npm ci --prefix frontend
# npm run build --prefix frontend
# go build -tags desktop,production -ldflags "-s -w -H windowsgui" -o OpenBrowser-preview.exe .
# existing native window launch/close gate above this step
$testedHash = (Get-FileHash -Algorithm SHA256 -LiteralPath OpenBrowser-preview.exe).Hash
$packageDir = Join-Path $env:RUNNER_TEMP 'openbrowser-preview-installer'
$nsis = & ./packaging/windows/Provision-PreviewNsis.ps1
./packaging/windows/Build-PreviewInstaller.ps1 -InputExe ./OpenBrowser-preview.exe `
   -ExpectedSha256 $testedHash -OutputDirectory $packageDir -MakeNsis $nsis
# Set a CI step timeout (e.g. 5 minutes).
./packaging/windows/Test-PreviewInstaller.ps1 -OutputDirectory $packageDir
```

Only after both steps pass, upload exactly
`$packageDir/OpenBrowser-Migration-Preview-x64-Setup.exe` and matching
`OpenBrowser-Migration-Preview-x64-Setup.json` as workflow artifacts, on the
independent preview branch. Do not create a GitHub Release, attach to a
production release, or replace the legacy installer. The smoke script
checks the artifact manifest and input hash, tests rejection of an explicit
`/D` old-app override and an existing-preview leaf, then performs a real
silent install in the fresh runner's fixed per-user program directory. It
launches/closes the installed Wails executable with an isolated temporary
`APPDATA` whose fresh synthetic Roaming parent is created with a protected,
inheritable current-user/SYSTEM/Administrators ACL (no existing ACL is
rewritten). It waits for the native app to initialize its settings, verifies
private ACL inheritance on the preview/settings directories, runs silent
uninstall, asserts preview registration/package files removed, and compares
synthetic legacy/preview data/user-file hashes. An existing install or non-CI environment is an error, not a
cleanup target.

## Build tooling / reproducibility

The build script accepts PowerShell 7 on Windows (official NSIS) or Linux
(NSIS cross-compiler) with `-MakeNsis /absolute/path/to/makensis`. It verifies
the input digest before and after private staging, checks PE machine and
GUI subsystem, compiles with warnings treated as errors and disables external compiler config files, writes an artifact
and JSON digest provenance, and refuses overwrite. The manifest validator also runs without Windows using the synthetic fixture
`pwsh -NoProfile -File Test-PreviewInstallerManifest.ps1` in this directory.
It rejects stale/partial source fields, a changed setup, or a payload hash
that differs from the executable tested before packaging; it never executes a
setup. The Windows smoke is
intentionally native-only and must not run on a user's own computer.

Official references: [NSIS scripting reference](https://nsis.sourceforge.io/Docs/Chapter4.html),
[NSIS command-line and silent-install usage](https://nsis.sourceforge.io/Docs/Chapter3.html),
[NSIS license](https://nsis.sourceforge.io/Docs/AppendixI.html).
The installer uses stock NSIS primitives/includes and System plug-in only;
no third-party installer scripts or browsers are reused.

Local cross-build evidence (2027-01-01): Go produced an amd64 GUI PE,
and the PowerShell 7.5.4 build script invoked NSIS 3.11-1 successfully
with warning-as-error enabled. A deliberately incorrect input digest was
rejected before creating any output. 7-Zip's NSIS archive inspection found
only the application payload plus the stock NSIS System plug-in; extracting
the application and comparing bytes matched the verified PE exactly.
The installer header contained an as-invoker execution level. Both PowerShell
scripts parsed successfully. These checks do **not** establish native Windows
installation, uninstallation, non-admin runtime, GUI parity, or signing; those
remain native gates.

The 99-commit preview passed the native installer/lifecycle/preservation
gate but the separate Windows kernel install regression failed while
stage descendant handles remained open. The next installer checkpoint
must be generated only alongside the corrected handle-relative no-replace
publication implementation and native kernel test results. A successful
Setup.exe test is not by itself a working Windows kernel installation
or a formal release.

The corrected 111-commit checkpoint passed the separate native Windows Go
kernel regression and both native preview CI jobs, along with the actual
Windows installer lifecycle/preservation gate
([run 53176481603](https://github.com/zhu748/OpenBrowser/actions/runs/53176481603)).
For the follow-up checkpoint containing reversible archive, atomic active
inventory, empty-project metadata review and read-only compatibility evidence,
regenerate the independent unsigned installer and repeat the same native
install/startup/settings/close/uninstall/preservation gate. No package is an
official Release, and a fresh package is not accepted until the corresponding
native Windows preview suite also passes.
