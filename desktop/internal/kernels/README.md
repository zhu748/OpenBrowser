# Portable kernel distribution (native Go backend)

## Contract

- Only the two repositories listed below are queried. The caller supplies a kernel ID and the backend selects the host platform. The remote catalog filters out drafts, source/build-input archives, incompatible or ambiguous binaries, missing SHA-256 metadata, and non-official URLs before it sorts by publication date and returns at most ten versions. Pinned/installed generations are a separate local inventory.
- A prerelease tag remains a prerelease even when the hosting platform labels it “Latest.” Do not auto-select, upgrade to, or auto-launch a beta; let the user choose it explicitly. A successful checksum confirms agreement with GitHub's release metadata, not independent reproducibility, publisher signature verification or a security audit.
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
