# Chromium native Ubuntu 22.04 short acceptance (opt-in; isolated)

The exact known stable Linux artifact from the prior 17114c3b native package
acceptance is the **only** allowed target:
`158.0.8127.107`, `ungoogled-chromium-158.0.8127.107-1-x86_64_linux.tar.xz`,
167293320 bytes, archive SHA-256
`c2a1f0aae7e04b66a9e3603275399a15c56fc701658fd9a563e0e075c8050963`,
installed tree SHA-256
`c296e527fd6a53647aa75ab3c13acc7d7225f883c63f7265e367e7388b2c750d`.
Connected preparation is a separate test: list the official catalog, require
the exact asset and its digest, install and reverify, write a receipt bound to
the exact test binary and current commit. No browser runs during preparation.
No fallback to any other tag, architecture, package, beta or changed digest.

Only an explicit head-commit marker `[verify-jammy-chromium]` on the
`refactor/wails-go-react` branch starts the one standard GitHub-hosted
Ubuntu 22.04 amd64 job. This is motivated by an earlier real Jammy
nonprivileged namespace preflight; it is **not** a prior Chromium runtime pass.
The actual worker must itself prove the host and prerequisites. It does not
change AppArmor/sysctl/firewall, install or modify a privileged sandbox helper,
use a weakened browser sandbox or run elevated Chromium.

The dedicated fixed runtime entrypoint uses the already reviewed
net/PID/mount namespace isolation design: private IPC mounts, drop to
the original ordinary user with no supplementary groups or active/inherited
capabilities, empty environment rebuilt only with private HOME/XDG/temporary
paths, Xvfb and private D-Bus. The test reuses the common live
`guardSharedIsolation` (actual namespace identities, loopback-only interfaces
and addresses, no default routes, tmpfs mounts, capability and environment
checks). It also requires an actual successful **nested nonprivileged**
user/mount/network/PID namespace creation inside the same test environment, and
a successful native loader dependency check on the exact verified ELF. These
are prerequisites only, not proof the kernel will start. A failed prerequisite
prevents launch; it is never retried with altered security settings.

Only the ordinary product supervisor starts two mutually sequential native
instances of the same owned profile with the fixed `about:blank` option. The
test verifies a new start identity, exact installed executable inode and
continuous 7-second running observation per start, bounded Stop and confirmed
exit, stopped-data lease, unchanged data directory identity and nonempty
browser-created directory, exact installed tree re-verification, supervisor
shutdown and isolation postflight. No URL input, external target, skin/UA/
identity customization, automation/debugging, profile file contents,
browser logs or third-party account data. No persistent user profile is
opened. There is no GUI-content, renderer-sandbox internals, HTTP/JS,
performance, concurrency, long-duration or install/release claim.

Receipts contain fixed stage names and sanitized native startup diagnostic
codes only, alongside exact artifact and test binary identity; any failed
stage prevents a pass. A successful Stop is owned cleanup evidence, not a
claim that force fallback was unnecessary. Runtime profile data is on a
private tmpfs and the PID namespace is bounded by disposable runner teardown.
No binary, private data, arbitrary stderr, raw kernel logs or credentials are
uploaded. A failure before the runtime receipt (namespace setup etc.) is
still a failed native gate, not a pass or a connected test fallback.

Revision 2 of the runtime receipt distinguishes the fixed per-cycle isolation,
previous native ownership record, same profile inode, complete
`CheckedExecutable` integrity/launch-path check, expected path equality and
actual supervisor Start stages. It preserves typed, allowlisted failure codes
only; unknown failures remain unclassified. A failing cycle retains its exact
first failed stage. Separate failure cleanup fields record whether the
supervisor shutdown returned nil, the separate stopped-data lease/identity
was proved, and the isolation postflight was observed. They never override
the overall two-cycle gate or claim a prior native run passed.

Revision 3 adds a test-only rooted, read-only payload snapshot before the
first launch. A successful baseline must independently reproduce the fixed
known official tree digest using the existing lexical encoding. The scan is
bounded in entry count, depth, file/path sizes, total hashed bytes and time.
If (and only if) production `CheckedExecutable` later rejects integrity and
the separately observed failure cleanup, same stopped-data lease and isolation
postflight all pass, compare the still-same rooted synthetic payload. Never
repair, delete, chmod, adopt or launch a rejected tree. Existing official
regular files are compared by local SHA-256 only; newly added files or
changed-kind entries are never opened for their contents. Links are observed
without following. Before/after file and directory stability is checked;
replacement or unstable/bounded observations stay unverified. The receipt
separately counts added/removed/kind/mode/owner/size/existing-byte/link/mtime/
inode changes (categories can overlap), with bounded details containing only
a per-run salted anonymous relative-path digest and an exact published
Chromium filename allowlist at the executable's directory. No raw unknown
names, path salt, raw per-file hash, file contents, profile data or absolute
paths are written. This is diagnosis only; the native lifecycle result
remains failed when integrity does not match. Prior v1/v2 evidence is unchanged.

Revision 4 specifically validates the ordinary Linux Chromium production
cwd separation. Each native main process must point through its owned PID's
cwd to a distinct, owner-only new reserved child of the synthetic profile,
not to the kernel or the profile root. The same cwd inode and exact executable
are checked throughout each seven-second live observation. After Stop, a
stopped-data lease confirms that the exact scratch name is absent and no
reserved workdir remains; the workdir name/profile pathname are not emitted.
Both cycles must pass. A successful final receipt must independently observe
zero changes in the original complete verified payload (root identity/mode/
owner/mtime held, equal entry count, no content/metadata/inode changes), in
addition to the authoritative final Store Verify. The v1/v2/v3 receipts are
historical, separate results and are not replaced by this gate.
