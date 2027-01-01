# Windows native resource observation (no browser launch)

The earlier standard hosted Windows Chromium 50-cycle run established
owned connected-process lifecycle only. The ordinary hosted Windows worker
is itself the CI guest and retains its job-control network. It is not a
second independently isolated Hyper-V guest. As already documented in
the native performance handoff, application-path firewall rules cannot
prove all OS brokers and descendants are disconnected. Do not alter its
network/firewall, weaken the ordinary browser sandbox or TLS, or present
a connected process test as isolated concurrency.

The separate explicit migration-branch push marker
`[verify-windows-capacity]` runs one standard hosted Windows x64 resource
observation only, with a hard timeout and no browser download/launch. The
test-side OS adapter samples actual physical memory/available physical,
system commit usage/limit and current-process commit availability, disk
free bytes for its fresh test volume, process/thread/handle counts, CPU
affinity/Go capacity and observed immediate Windows job-object limits
using native Windows APIs. It holds a handle to its own exact executable
process and samples CPU time (100 ns units), working set and private bytes,
requiring unchanged creation identity and live handle. It reports only
sanitized aggregates, no PID, file path, user credentials or network
addresses. The number of active nonloopback interfaces is an observation,
not proof of isolation.

The 5/10/20 tiers produce conservative resource estimates: physical
memory 2 GiB reserve plus 768 MiB/profile, commit 2 GiB reserve plus
1 GiB/profile, 1 GiB + 320 MiB/profile disk, CPU capacity of at least
two cores and increasing with the requested tier, and an explicit process
and thread reserve. Windows system process/thread counters measure usage,
not a certified global process quota; current job finite process/memory
limits are considered, and an observed immediate job cannot establish
all ancestor limits if nested. Unknown job ancestry is a refusal for a
future native stress launch, not silently unlimited. No tier is ever
marked browser-launch authorized, even when the numeric estimates fit.
The hosted validation is not throughput, browser-memory-tree accounting,
or actual concurrency evidence.

A future genuine Windows Chromium simultaneous test requires an already
available **dedicated disposable native guest**, externally disconnected
from all nonloopback adapters for the entire runtime (host-controlled
attestation plus guest read-only interface checks), ordinary interactive
session, exact verified kernel prepared before disconnection, independent
host control/report extraction that stays available while disconnected,
and a fresh private test data root. Further owner/supervisor job and
profile-lease checks, actual distinct same-instance overlap, independent
stop and peer observations, resource samples and confirmed cleanup remain
required. The standard hosted runner cannot provide that verified guest
boundary. Do not schedule a browser concurrency test there; no such
test or 8/24-hour soak is enabled by this workflow.
