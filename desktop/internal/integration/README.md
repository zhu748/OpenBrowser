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

## Explicit opt-in repeated native Camoucat acceptance

The normal short isolated workflow and its original 25-phase receipt are
unchanged. An additional fixed repeated-lifecycle selector runs only when
explicitly requested via the workflow's boolean dispatch input
`repeat_cycles=true` or, on the isolated migration branch, a relevant push
whose head commit message includes `[verify-50-cycles]`. Usual pushes do not
run the repeated selector. The short isolated runtime must first succeed.
The repeat run creates a separate private runtime namespace and fresh
synthetic profile database, reuses the exact previously verified official
Camoucat Linux amd64 test-only generation, and downloads nothing at runtime.

The new selector attempts fifty start/stop cycles of one persisted profile:
the first ten solo, then forty while one independently managed peer is
present. Each cycle requires:

- Actual new owned process start receipt, strictly later than the preceding
  start of the same profile (dead PIDs may be reused).
- Distinct simultaneous profile/PID when the peer is present.
- Both expected process instances remain Running throughout the seven-second
  local liveness observation (including endpoint); the peer must remain
  unchanged through the separate two-second post-stop observation. This is
  sampled liveness, not an assurance of continuous page responsiveness.
- Browser-generated directory entry, exact profile pin/revision/data-dir
  checks, active stopped-data lease refusal, normal bounded owned stop,
  Exited state, recovery marker cleared, and exact stopped-data lease.
- Actual namespace/IPC/route/capability guards before, during, and after
  the cycle. A 512 MiB private scratch free-space floor applies before
  every native start, in addition to the normal 2 GiB preflight.

After the final cycle, stop the peer and independently verify the persisted
profiles and immutable exact generation tree. Always invoke the bounded
owned shutdown and isolation postflight, including on cancellation or a
failed cycle. The test stops at the first failure; it never retries or
counts a failed cycle as successful. The run is bounded to 45 minutes
plus cleanup, with an outer workflow timeout. Its separate
`repeated-runtime.json` sanitized artifact contains attempted cycle numbers,
successful counts, bounded local durations, failure stage, exact commit and
test binary hash, and no process IDs, file paths, browser data, or credentials.

On a properly provisioned disposable runner, use the existing exact connected
preparation and ordinary isolation runner, then invoke:

```sh
timeout --kill-after=15s 48m bash desktop/internal/integration/shared_generation_namespace.sh \
  "$RUN_ROOT" "$EXACT_COMMIT" repeat
```

The binary must be the original exact precompiled test binary with the
corresponding ready receipt; no alternative target or connected fallback.
The ordinary and repeated runtime receipts are independent. A failure or
timeout cannot establish fifty completed cycles. Offline contract checks:

```sh
cd desktop
go test -race -count=1 -run '^TestSharedGeneration' ./internal/integration
go vet ./internal/integration
bash -n internal/integration/shared_generation_namespace.sh
python3 internal/integration/shared_generation_report_test.py
python3 internal/integration/runtime_stability_report.py --self-test
```

Neither the synthetic tests nor the fifty-cycle native gate establishes
actual browser identity/UA, cookie isolation, content responsiveness, five
or more simultaneous profiles, other platform/kernel compatibility, or an
eight-hour soak. A true eight-hour run requires an eligible dedicated
disposable host that supports the ordinary browser sandbox and isolated
runtime; the standard hosted workflow job limit cannot establish it.

## Dedicated disposable native 8-hour / optional 24-hour soak

The fixed `soak8` and `soak24` shell modes are intended **only for a
separately provisioned private disposable Linux amd64 native runner**, not
the hosted GitHub workflow. The existing exact Camoucat test-only package
identity, binary digest, private namespaces, ordinary native browser sandbox,
nonroot launch and no-external-network guards are unchanged. Do not use a
regular user workstation or a connected runner. A true soak needs a host
with at least the following observed prerequisites:

- At least two usable CPUs, 2 GiB host MemAvailable, cgroup v2 memory
  controller evidence with at least 1 GiB verified remaining headroom under
  every finite process ancestor limit, and a private 512 MiB scratch-space
  floor throughout (in addition to 2 GiB runtime and 16 GiB preparation).
- Non-root ordinary browser sandbox compatibility and the existing exact
  private namespace prerequisites: sudo on this disposable host,
  unshare/setpriv, ip, D-Bus, Xvfb/xvfb-run, xauth, native GTK/NSS/audio
  dependencies, and fixed system getconf for clock-tick units.
- Exact clean source commit/precompiled test digest and prepared receipt.
  All connected package preparation must finish before launching the
  separate private namespace. No user data, accounts, external target, or
  alternate test binary may be introduced.

After the ordinary preflight and successful short isolated runtime, use
the same exact dedicated prepared root and commit, with an outer timeout:

```sh
timeout --kill-after=15s 486m bash desktop/internal/integration/shared_generation_namespace.sh \
  "$RUN_ROOT" "$EXACT_COMMIT" soak8
# Optional independent fresh namespace, after the earlier run has finished:
timeout --kill-after=15s 1446m bash desktop/internal/integration/shared_generation_namespace.sh \
  "$RUN_ROOT" "$EXACT_COMMIT" soak24
```

One actual owned browser instance must remain in the Running state with
the same profile, PID/start receipt and observed process birth identity
from the first successful sample until the full 8 or 24-hour endpoint.
The test checks actual isolation, capacity and process liveness every
five seconds; any failed read, exit/replacement, clock/time jump, or
observation gap exceeding twenty seconds fails the gate. A monotonic
elapsed duration and wall-clock elapsed duration must both meet the full
target, never a sum of separate short runs. The exact kernel generation
tree and profile pins are verified, and owned stop, stopped-data lease,
shutdown and isolation postflight must succeed. Partial reports never
certify a completed soak.

Sanitized mode-0700 reports (`soak-8h-runtime.json` or
`soak-24h-runtime.json`) include elapsed times, maximum observation gap,
sample counts, peak/first/latest RSS and cumulative CPU tick aggregates
for the exact browser **leader** and the test harness itself, fixed clock
ticks per second, exact test source/artifact identity, and cleanup
phase results. They are refreshed at bounded intervals without saving
raw process records. This is **not** full browser-tree/Wails application
resource accounting, page responsiveness, cookie/UA/identity or full
feature proof. The short synthetic-clock contract includes an early
exit, replacement, CPU counter regression, long clock jump/stalled sampler,
and receipt checkpoint failure; synthetic success is not a native soak.
The hosted CI path never automatically executes either soak mode.
