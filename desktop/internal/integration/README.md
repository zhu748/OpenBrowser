# Disposable browser integration tests

The existing opt-in `TestLiveInstalledBrowser` is a separate native single
profile liveness/cleanup smoke. It is not evidence of simultaneous profiles,
an isolated runtime, browser behavior, or profile identity/setting parity.

## Isolated shared verified generation lifecycle (Linux amd64 only)

The separate branch-only
`.github/workflows/wails-shared-generation.yml` workflow is opt-in on changes
to its harness/workflow paths or manual dispatch on the migration branch.
It runs only on a disposable GitHub-hosted Ubuntu 24.04 Linux x64 worker, with
read-only repository permissions and no persisted checkout credentials.

The sole target is the previously verified official Camoucat test-only beta:

- Tag `v159.0-beta.54`, asset `camoucat-159.0-beta.54-lin.x86_64.zip`.
- Exact compressed size 1,736,981,392 bytes.
- Official archive SHA-256
  `120c0be0073fb6918fd4af8b0c643cc43454146e39546c59b9b2ae41881e4336`.
- Exact verified installed tree SHA-256
  `714a52225b64f06c3728dca4e7ca0ce5fcfe737cb531b58f3f4852d1f2b2ef22`.
- Expected native executable `camoucat-bin`.

The earlier Linux Camoucat seven-second connected smokes passed, but do not
prove this new isolated/concurrent scenario. Linux Chromium has a recorded
normal sandbox/user-namespace prerequisite failure on the hosted runner.
Windows Chromium's earlier shortened-path connected smoke lacks isolated
guest evidence, Windows Camoucat requires an ordinary non-elevated session,
and macOS/other architectures have not established this runtime contract.
They are **not** alternate targets or fallbacks for this gate.

### Separation of preparation and runtime

The workflow creates a newly owned, mode-0700 runner workspace outside
`/tmp`, `/run` and the checkout. It verifies the exact clean branch commit,
runs synthetic contract tests, and precompiles the Go integration test binary.
The preparation requires at least 16 GiB free workspace capacity; the actual
isolated runtime also requires 2 GiB free on its private temporary filesystem.

Connected **preparation only** uses the exact official catalog asset
(including tag, architecture, filename, URL, size, SHA-256, and explicit
test-only prerelease opt-in), downloads it once, installs using the ordinary
verified kernel store, verifies the exact pinned tree and native executable,
and writes a bounded prepared receipt. If the exact tag is no longer a
verified candidate, the test fails; it never chooses latest or another
archive. Preparation never launches a browser. The archive and installed
tree stay in the disposable runner; neither is uploaded as a release.

The separate runtime invokes the fixed precompiled test binary and exact
test selector through `shared_generation_namespace.sh`, not `go test`
compilation or a catalog call. The wrapper checks the dedicated root and
prepared receipt, verifies binary identity, creates private net/PID/mount
namespaces, confirms namespace IDs before enabling private loopback, rejects
additional interfaces/default IPv4 and IPv6 routes, masks host IPC via
namespace-private temporary filesystems on `/tmp` and `/run`, clears
inherited environment and supplementary/inheritable/ambient privileges, and
drops back to the original nonroot UID/GID. A fresh private HOME/XDG/runtime,
D-Bus session and Xvfb display are created. No connected desktop or host
system policy is modified. The native browser's ordinary sandbox is left
intact; there is no extra browser startup flag, identity configuration, URL,
account, remote debugging or automation input.

The runtime independently checks observed net/PID/mount identities,
nonroot UID, empty supplementary groups, no active/permitted/inherited or
ambient capabilities, exactly the active loopback-only interface, no default
routes, actual private IPC mounts and fresh private environment before
launch, at every phase and during liveness observation, and after owned
cleanup. These are read-only local observations, never packet tests against a
remote service. There is no connected-runtime fallback. Insufficient
capacity, unsupported namespace or sandbox prerequisites, or failure to
prove any required condition produces an incomplete report. CI and test
timeouts bound the work and terminate only this fresh PID namespace if the
test cannot finish.

### Lifecycle evidence

The run creates exactly two fresh synthetic persisted profile records in a
private `profiledb`, containing only a display name plus the same verified
family/tag/archive digest. Their revision-checked managed data directories
must be empty, distinct, direct, real, and separate from the kernel root.
Both launches consume the same fully verified immutable generation through
the normal process supervisor.

1. Start A then B; both owned instances have distinct concurrent PIDs and
   remain Running for at least seven seconds with checks at 250 ms and at the
   endpoint. Each directory must contain a browser-written entry other than
   the two supervisor lease/recovery files (bounded name existence only;
   no browser file contents or filenames in evidence). Active stopped-data
   lease acquisition must refuse both.
2. Stop A by the normal bounded supervisor API; confirm its exact instance
   reached Exited without cleanup uncertainty, its marker is absent, and
   a stopped-data lease on the original directory can be acquired and
   validated. B's exact instance remains Running during the separate
   two-second peer-only interval.
3. Restart A using the same persisted pin, revision, executable and managed
   directory; the new start receipt must be newer than the old one. A reused
   dead numeric PID is not itself an error. Both live instances must again
   be distinct and Running for at least seven seconds, with directory and
   active lease observations.
4. Stop B first, confirm its stopped lease/marker, and observe restarted A
   unchanged for two seconds. Stop A and verify both stopped leases
   simultaneously during final metadata and exact installed tree verification.
   Both profile pins/revisions/data IDs must still match the original records.
5. Always shut down the owned supervisor with an independent bounded cleanup
   context, even after a failed phase. Verify the isolation postflight and
   close the synthetic profile store. Never guess a PID, kill by name,
   remove a recovery marker, retry a failed start, or delete user data.

This proves bounded simultaneous owned process liveness and independently
managed directory/lease behavior with one verified immutable generation. It
does not establish cookie/session separation or any browser identity,
fingerprint, language/theme, visual or feature parity, responsiveness, or
hours-long stability. Normal Stop API success and confirmed owned cleanup do
not assert that no bounded force fallback was needed.

The workflow exports only one bounded sanitized `shared-generation.json`
receipt (14-day retention), with exact target, commit/test-binary hash, gate
outcomes, ordered phase booleans/durations and the supervisor's allowlisted
startup diagnostic codes. No raw errors, process IDs, paths, screenshots,
browser data, credentials, or binaries are included. Both complete reports,
all required phases, exact binary/target/commit and all CI gates must
validate for success. Partial attempts remain incomplete. Synthetic profile
data stays on namespace-private tmpfs; on uncertainty do not repair or
clear it in the harness, and let whole disposable namespace teardown occur.

### Offline synthetic validation

These commands never download an archive or launch a browser by default:

```sh
cd desktop
go test -race -count=1 -run '^TestSharedGeneration' ./internal/integration
go vet ./internal/integration
bash -n internal/integration/shared_generation_namespace.sh
python3 internal/integration/shared_generation_report_test.py
```

They exercise isolation observation rejection, exact target gates, independent
lifecycle state transitions, duplicate/peer failure and cleanup validation,
managed directory identity and bounded entry evidence, ready-receipt and CI
receipt validation. They do **not** constitute real browser execution evidence.
