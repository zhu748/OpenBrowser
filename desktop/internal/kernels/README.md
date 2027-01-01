# Portable kernel distribution (native Go backend)

## Contract

- Only the two repositories listed below are queried. The caller supplies a kernel ID and the backend selects the host platform. The remote catalog filters out drafts, source/build-input archives, incompatible or ambiguous binaries, missing SHA-256 metadata, and non-official URLs before it sorts by publication date and returns at most ten versions. Pinned/installed generations are a separate local inventory.
- A prerelease tag remains a prerelease even when the hosting platform labels it “Latest.” New install manifests preserve the upstream prerelease flag and whether it is known; historical numeric-tag manifests lacking that evidence remain unknown and require explicit acceptance or verified catalog evidence, not a default-stable guess. Do not auto-select, upgrade to, or auto-launch a beta; let the user choose it explicitly. A successful checksum confirms agreement with GitHub's release metadata, not independent reproducibility, publisher signature verification or a security audit.
- Use the exact in-process `Version` returned by `Catalog.List` when calling `Cache.Fetch` or `Store.Install`. A renderer may request an ID/tag, not an arbitrary URL, digest, filesystem path or serialized version object. Resolve requests from the backend catalog. The backend checks the host again at install.
- Downloads use private application directories, HTTPS, restricted redirects, identity encoding, validated ranges, bounded retries and a full SHA-256 before publication. Cancelling the context pauses the transfer and keeps the partial object. Restart calls resume it; a server that ignores Range restarts the file. Only immutable verified blobs are returned; multiple profiles and application processes share one copy.
- Installation unpacks into a disposable generation on the same filesystem, limits sizes and entry counts, restricts archive paths and links via Go's `os.Root`, checks the native executable's architecture, and atomically publishes the generation. It **never starts a browser**. POSIX regular-file and directory flushes bracket generation/pin publication. Windows flushes file contents; real Windows restart/power-loss and ACL tests are still needed. On a post-rename sync error, install and pin methods return the published descriptor alongside `ErrDurabilityUncertain`; reconcile inventory/pins instead of treating it as an unpublished change or automatically retrying. Application data roots and their ancestors must be controlled by the current user (per-user ACL on Windows).
- The install manifest records the complete expanded tree digest, including auxiliary file contents, path names, modes and links. `Store.Verify`, reusing an existing generation during install, setting a pin, rolling back and requesting the executable recheck the full tree. `InstalledVersionsContext(ctx)` checks every generation and returns per-entry integrity/diagnostic (verified, corrupt, or unverified), without hiding healthy versions. `Inspect` and `ReadPin` perform lightweight manifest/native architecture checks and do **not** certify payload integrity. Explicitly rejected corrupt generations are not silently deleted or overwritten. No claim is made against an attacker with write access to the user's own private executable and manifest directories.
- `SetPin` affects future launches only; `Rollback` restores the previous binary selection. Neither operation rolls back a browser user-data schema, migrates browsing data, nor rewrites an existing installation. The application must coordinate active-profile locking and data backups before a downgrade. A different browser family cannot be pinned onto an existing family pin. No automatic installed-version garbage collection is enabled without reliable cross-restart process liveness evidence.
- The installer uses Go's ZIP and TAR parsers; Linux TAR.XZ uses the fixed system path `/usr/bin/xz` for decompression only, never a shell or archive-supplied program. ZIP and portable AppImage are also recognized; actual AppImage FUSE/runtime compatibility is a separate launch test. Unknown/architecture-ambiguous packages are not guessed. A nonzero list size is **not** a launch certification. The full-tree check incurs disk reads; do not count it as a proven startup optimization.

## Upstream evidence (2027-01-01)

- [Fingerprint Chromium releases](https://github.com/adryfish/fingerprint-chromium/releases) and the [158 portable assets](https://github.com/adryfish/fingerprint-chromium/releases/expanded_assets/158.0.8127.107): Windows x64 ZIP or Linux x86_64 archive/AppImage. This release has no macOS asset. Earlier DMG and some Linux TAR.XZ names omit their CPU architecture; the catalog does **not** infer architecture from the host. The [upstream README](https://github.com/adryfish/fingerprint-chromium#build-from-source) describes delayed source patches in tags. The repository indicates BSD-3-Clause; Chromium/third-party components retain their own notices.
- [Camoucat releases](https://github.com/daijro/camoucat/releases) include non-browser inputs and prerelease tag names. The [v159.0-beta.54 assets](https://github.com/daijro/camoucat/releases/expanded_assets/v159.0-beta.54) contain Linux/macOS arm64 and x86_64 ZIPs, Windows i686 and x86_64 ZIPs, and a manifest that is not a browser. Older assets may use the camoufox prefix or lack a GitHub digest; the latter are not install candidates. [Licensing](https://github.com/daijro/camoucat#licensing) distinguishes the MPL-2.0 browser from MIT wrapper/driver components; bundled components and extensions have their own notices.
- [GitHub release asset API](https://docs.github.com/en/rest/releases/assets#get-a-release-asset) documents the asset ID, URL, size and digest. No mirror, arbitrary updater endpoint, fallback to a locally computed “expected” digest or disabled TLS checks are supported. Keep upstream license/notice files in the extracted bundle.

## Reproduce

From the desktop Go module:

~~~sh
go test -race ./internal/kernels
go vet ./internal/kernels
GOOS=windows GOARCH=amd64 go test -c -o /tmp/kernel-win.test.exe ./internal/kernels
GOOS=darwin GOARCH=arm64 go test -c -o /tmp/kernel-mac.test ./internal/kernels

# Read-only live catalog (network; never runs a browser)
OPENBROWSER_LIVE_KERNEL_CATALOG=1 go test -v -count=1 -run TestLiveCatalogAndCache ./internal/kernels
~~~

For the optional live test, set `OPENBROWSER_LIVE_KERNEL_CACHE` and `OPENBROWSER_LIVE_KERNEL_STORE` to absolute, private **disposable** directories to additionally verify/install Chromium. Set `OPENBROWSER_LIVE_KERNEL_CAMOUCAT=1` to include the large Camoucat archive explicitly. Use at least 8 GiB free space for the observed Linux pair; additional old generations require more. Do not point these at existing user profiles. These smoke checks validate download, install and architecture, not runtime compatibility, signatures, Windows permissions, visual fidelity or performance.

## Independent native official package installation gate (no launch)

The separate `.github/workflows/wails-native-package-install.yml` runs
four independent native jobs: Windows amd64 / Linux amd64 × Fingerprint
Chromium / Camoucat. It runs only when that exact harness/workflow changes
on the migration branch or on an explicit workflow dispatch, never as part
of application startup or a release. A failure or skipped test cannot
produce a green gate: the job requires one complete, matching sanitized
`ob-native-package-install-v1` JSON test report.

The test selects the most recently published eligible **stable** release
within the real Catalog's returned latest ten, preserving the exact
in-process Version and official SHA-256 metadata. If there is no stable in
that returned list, an explicitly allowed publisher-labeled beta may be
selected (newest eligible beta, never guess stable from an alpha/RC or
numeric prerelease). Use workflow dispatch input `allow_prerelease=true` or
the explicit commit-message marker `[allow-package-prerelease]` for the
harness-triggering push; without that permission no stable candidate is an
honest failed gate. This is not a claim about all historical releases or a
change to production/default selection.

Each case creates a fresh private testing temp directory with its own
Cache/Store, downloads through the actual install path, independently
hashes and measures the cached archive, verifies the complete installed
tree and inventory, and reopens the store/cache. It installs the **same exact
generation** again using a test-local cache transport that refuses and
counts any HTTP RoundTrip attempt. Successful reuse requires zero such
attempts, matching archive digest/size/file identity, matching installed
tree/receipt/generation/manifest identity, another full verification and
inventory, and unchanged empty pin storage. These observations prove reuse
through the current Cache path, not a system-wide network capture. If the
initial download is independently verified but subsequent installation
fails, the report distinguishes that fact without claiming a passing
install. Unexpected publication/durability uncertainty is a failed gate.

Only bounded sanitized reports/test logs are emitted; no package, extracted
generation, executable, URL, signed redirect, private path, user data, or
browser payload is uploaded. The test invokes only ordinary distribution
and installation verification (including safe extraction and static binary
architecture validation, with the fixed system tar decompressor if needed).
**It never executes the installed browser, opens a browser profile, uses
browser runtime capability tests, or clicks the native UI.** A successful
gate therefore verifies the backend installation path on that native OS,
not actual UI clicking, activation/runtime compatibility, independent publisher
signature verification, security auditing, or power-loss durability.

Manual test-only invocation from the desktop Go module, on native Linux
amd64 (switch the expected OS/channel values on the corresponding native
runner):

~~~sh
OPENBROWSER_NATIVE_PACKAGE_INSTALL=1 \
OPENBROWSER_NATIVE_PACKAGE_OS=linux \
OPENBROWSER_NATIVE_PACKAGE_CHANNEL=fingerprint-chromium \
OPENBROWSER_NATIVE_PACKAGE_ALLOW_PRERELEASE=0 \
go test -count=1 -timeout 45m -v -run '^TestNativeOfficialPackageInstall$' ./internal/kernels
~~~

It uses the test runner's freshly allocated private TempDir, not any
environment-supplied install/cache path or existing profile. Plan sufficient
free local space for the compressed archive, transient compressed snapshot
and expanded payload; a disk-full, network, missing eligible package,
timeout or cleanup failure is a failed gate, not a successful or skipped
case. The default offline suite skips this live test and exercises its
acceptance logic against inert synthetic fixtures only.

## Windows Chromium private-assembly path gate

Microsoft's ordinary Win32 MAX_PATH budget is 260 UTF-16 code units **including
NUL**. Long-path support is API/application-specific, not a reason to assume the
Chromium loader can resolve side-by-side (SxS) assemblies at arbitrary paths.
For Fingerprint Chromium's verified Windows portable generation,
Store.CheckLaunchPath(ctx, ref) inspects the actual selected executable and
version assembly manifest in its adjacent or version-named directory; it
checks the manifest identity and declared files (including chrome_elf.dll),
and measures canonical executable and relevant present package paths. It also
counts the documented language-neutral private assembly probe patterns
(<appdir>/<version>.dll/.manifest and
<appdir>/<version>/<version>.dll/.manifest), explicitly labeled hypothetical
when absent. The path gate conservatively refuses actual or potential probe
paths exceeding the legacy budget. A hypothetical probe might not be reached
by the loader when an earlier probe succeeds; that conservative refusal is
not proof the particular path would have failed on every Windows machine.
Unknown package layouts and other OS/kernel families are clearly marked
unknown/not-applicable instead of certified. Passing this gate does not prove
activation, localized assembly probing, OS loader behavior, or runtime safety.

CheckedExecutable invokes the same gate after full integrity verification.
ErrLaunchPathTooLong is a typed launch-path suitability error and does not mark
the generation corrupt. It reports required shortening and distinguishes actual
package paths from hypothetical probes. No kernel directory, digest identity,
manifest, Windows registry or WinSxS contents is changed by this diagnostic.

When a shorter root is needed, the application must explicitly provide an
application-owned shorter private per-user kernel install location before
reinstalling/revalidating the identical official release there. Keep the old
verified generation and any data-directory/pin references until separately
authorized migration/cleanup. No implicit relocation or short-name alias
creation is implemented here. Do not use shared or untrusted directories,
disable verification, rewrite the package manifest, or rely on long-path
registry changes.

Evidence: the exact SHA-256 verified Windows Chromium 158.0.8127.107 portable
ZIP was inspected (c075b5a28cb07cf1729bd3d85768c8839b839b4202d70e50a030ac41b367056f).
Its selected chrome.exe, version-named assembly manifest and chrome_elf.dll
are in the same vendor subdirectory. Deep-path native smoke reported
SideBySide; the shorter runner-owned path subsequently passed native process
launch. This is evidence to reduce path risk, not a proof of the exact
Windows internal error threshold. For fresh SxS failures gather sxstrace and
Application log on the disposable host.

References:
- [Microsoft path-length limitation](https://learn.microsoft.com/en-us/windows/win32/fileio/maximum-file-path-limitation)
- [Microsoft assembly searching sequence](https://learn.microsoft.com/en-us/windows/win32/sbscs/assembly-searching-sequence)
- [Chromium version assembly design](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/chrome/app/version_assembly/README)
- [Official sxstrace diagnostic guidance](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/sxstrace)

The optional static regression runs on Linux or Windows with
OPENBROWSER_WINDOWS_ASSEMBLY_ZIP pointing at the exact official 158 ZIP
above; it verifies the full SHA-256, uses the normal safe extractor, identifies
the Windows PE executable and checks actual layout path budgets without running
the browser. The native Windows-only synthetic test verifies the public
CheckedExecutable gate independently of real browser binaries.

### Manual updates and installed size

Request the available versions from the Kernel Management page to compare the
current platform catalog with the verified local inventory. The comparison is
limited to returned releases, never silently downgrades to a backport, does not
automatically choose a beta and does not change any profile pin. Indeterminate
versions, an unverified inventory, or a same-tag digest conflict cannot be
presented as a newer verified update. “Installed” denotes exact bytes present,
not an active kernel. A separate installation remains an explicit action.

Each verified installation can show its **logical extracted regular-file
bytes**, measured during the same complete tree-digest verification. This
excludes the shared compressed archive, temporary downloads, symlinks,
filesystem allocation overhead and user profile data. It is not a physical
free-space estimate. A failed/corrupt entry has no verified size.

### Read-only download cache observation

The desktop's explicit cache-statistics action uses the cache directory
already bound during normal initialization. It does not initialize a store,
acquire archive locks, read cache-file data, hash or delete anything, or
recurse. The kernel-task registry rejects active installations and discards
observations if any new installation started during the sample (even one
that failed or was cancelled). On stable reads, two bounded direct-entry
metadata listings (up to 4,096 entries per listing) agree in name, identity,
size, mode and modification time, with directory identity checked throughout.
Root and parent ownership/permissions are checked without repair; Windows
uses the application's native security-descriptor checks. A failed or changed
observation returns no aggregate, unlike a successful empty cache.

The aggregate counts regular bounded `<digest>.archive`/`.part` names and
logical byte lengths, regular empty lock-named files, unknown names, and
recognized but unproven entries. Only regular stable archive/part entries
count toward bytes. File names and raw diagnostics do not cross the App
boundary. This is a bounded metadata observation, not archive integrity or
content verification, unique physical allocation, lock-owner detection,
reclaimable space, or a guarantee against another process or same-user
adversarial changes between samples.

### Catalogue observations across page boundaries

The official releases feed uses page numbers, not an atomic snapshot. If a
recognized tag appears more than once within a single listing, its selection
for this host must agree: eligibility, effective prerelease status, publish
instant and all selected asset fields. An identical repeat counts as a raw
eligible row for diagnostics but appears once in the latest-ten result. A
conflict discards the entire listing (including any earlier apparently good
rows); install revalidation returns the same explicit refresh error without
creating a job. There is no automatic retry or fallback to an old listing.
This detects observed contradictions, not changes that never appear in either
response. Previously verified installed generations are not modified.
