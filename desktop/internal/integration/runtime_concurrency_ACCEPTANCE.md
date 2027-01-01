# Isolated native Camoucat fixed concurrency tiers

An explicit migration-branch commit marker `[verify-concurrency]` requests
one standard Ubuntu GitHub-hosted worker; no paid/larger runner, soak,
other workflow cancellation, external runtime traffic or user profiles.
It prepares the original exact verified Camoucat Linux test-only beta,
then attempts separate fresh private PID/net/mount namespaces, private
HOME/XDG/IPC and ordinary browser sandbox for fixed tiers 5, 10 and 20.
No arbitrary selectors, runtime URLs, UA/fingerprint changes, browser flags,
automation or navigation. The dedicated wrapper preserves the original
shared-generation isolation checks rather than modifying their trigger paths.

Before each tier and before every additional start, demand verified actual
cgroup v2, host and cgroup ancestor memory headroom (2 GiB reserve plus
768 MiB per remaining browser), private tmpfs free space (1 GiB reserve
plus 320 MiB per remaining browser), finite process/task headroom under
observed global/cgroup/user limits (256 plus 128 per remaining browser),
and CPU quota/affinity (at least 2 CPUs, larger tiers scale with count;
reject excessive observed host load). Recheck throughout overlap. A blocked
tier records actual available and required numbers, the reason, starts
and actual peak; never treats two or serial instances as five. On a
mid-start capacity abort or noncapacity failure, stop owned processes
and do not increase load. Independent later tiers may perform fresh
capacity checks after an earlier *prelaunch* capacity refusal.

A pass requires exactly N distinct simultaneously owned browser processes,
N persisted distinct private profile directories and IDs with one verified
immutable generation, active leases/browser-created directory entries,
at least seven seconds observed simultaneous same-instance liveness
(with bounded observation gaps), independent first-profile stop, all
N-1 peers observed unchanged for at least two seconds, remaining owned
stops, exact stopped leases for all, unchanged pin/revision/data identity
and exact verified generation tree, and confirmed cleanup. Resource
evidence consists of observed host/cgroup aggregate memory/task peaks,
private scratch floor, and a separate browser-leader RSS/CPU sum sampled
from exact owned process birth identities. These are not full
browser-process-tree resource attribution, browser responsiveness, UA,
privacy identity, cookie/session, or a continuous hours-long soak.

A capacity blocked or incomplete tier is **not** accepted; the aggregate
job is unsuccessful unless all three fixed tiers pass. Any passed smaller
tier is retained in the independent sanitized JSON artifact.
Ordinary tests skip all real browser work; the short contract checks reject
insufficient capacity, wrong requested tier, duplicate process identities,
missing/changed peer and falsely aggregated sequential counts.
