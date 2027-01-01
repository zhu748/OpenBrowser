# Owned browser processes

This internal package starts an independent browser from an already verified,
private installation tree. The caller resolves a persisted profile ID to an
existing data directory under a **different** root. The API is not a public
command runner: do not bind LaunchSpec, executable paths, environment variables,
raw browser flags, or a generic “execute” method to the renderer or local HTTP
API. The installer must have completed before calling Start and must not remove
a live executable/version. A new manager never adopts or terminates an unknown
process by reading a PID from disk.

- Paths must be absolute, existing and inside their canonical roots. The
  selected browser receives its profile-directory argument(s) and, for the
  explicit persisted `OpenBlankPage` request only, the literal positional
  `about:blank`. No shell, arbitrary URL, debugging port, fingerprint
  overrides, or browser sandbox weakening. The Unix watchdog independently
  reconstructs the same fixed argument list; the option is never a generic
  command line. This verifies a launch request, not actual tab contents.
- Concurrent launches of the same profile or directory are rejected. An
  OS-released exclusive lock on a stable file also coordinates managers using
  the same physical data directory. The lock does not replace the browser's
  own profile lock and does not police third-party programs.
- Shutdown stops admission first. Stop requests graceful exit (Unix SIGTERM,
  Windows WM_CLOSE), then forces termination after a three-second grace or
  earlier caller deadline. A deadline error is not confirmation of exit;
  wait for a terminal state or call Shutdown again to wait for active runs.
- Linux/macOS start a separate watchdog instance of the host executable. It
  receives the validated launch request and the held profile lease through
  inherited private descriptors, starts the actual browser in its own process
  group, and waits for the control pipe to close after a host crash.
  The desktop entry point **must** call `RunWatchdogIfRequested` before GUI
  initialization. It is not a renderer binding or a CLI command runner.
- The watchdog holds the OS lease and synchronously creates and fsyncs
  `.openbrowser-supervisor.pending` before spawning. After observed host EOF it
  asks the browser to stop, forces the owned group after a grace period, and
  clears the marker only on confirmed cleanup. If the watchdog dies, the
  marker persists; the next launch returns `ErrRecoveryRequired` without
  reading a stored PID or guessing which host process to kill. If recovery is
  required, keep the preview profile directory isolated and have the user
  verify no browser or manager is using it before manually removing the marker;
  never remove the marker automatically or delete any browser data. Preview
  code must not bypass this launch gate.
- Unix waiters observe the exited leader **without reaping it** (Linux waitid;
  macOS kqueue NOTE_EXIT), signal remaining group members with the group still
  owned, then reap. Linux sets the isolated watchdog to be a child subreaper
  and waits for its own adopted descendants, rather than scanning PIDs.
  macOS performs a read-only group-existence check after reaping; Darwin's
  POSIX group signal can return EPERM for a zombie-only group as well as a
  genuinely inaccessible group. The owned, unreaped group's SIGKILL EPERM
  stays pending until the independent bounded post-reap zero-signal probe
  observes actual ESRCH (group absence). It is never itself a success.
  Other errors, persistent EPERM, visible groups, deadline expiration or
  group-ID reuse that prevents confirmation leave the recovery marker.
  No numeric group is signalled after reaping except this zero-signal probe.
  macOS cannot police deliberately detached descendants; native validation is
  still needed. Windows creates the browser suspended, assigns it to a
  kill-on-close job, and resumes it only after containment; if the host crashes,
  closure of its job handle causes OS termination of the contained job.
  Before Windows spawn we flush the same pending marker to disk. Normal
  shutdown closes the owned leader process handle, explicitly terminates
  remaining job members, and queries job accounting until active process
  count is zero (bounded) before clearing the marker. Host crash/uncertain
  cleanup leaves the marker, because kill-on-close does not imply that all
  asynchronous termination finished at lease release. A host that dies in the
  tiny suspended CreateProcess-before-job-assignment interval may also leave
  an unassigned suspended process; the marker still gates all reuse. Windows directory-entry
  power-loss durability is not claimed; native CI validation is required.
- These are not security boundaries for hostile executables. If the watchdog
  is itself killed, a detached Unix descendant survives a host crash, or the
  filesystem cannot durably record recovery state, do not claim automatic
  recovery. The startup gate or OS/browser own profile leases must not be
  bypassed.
- The event stream is bounded. If a subscriber falls behind, it receives the
  latest event instead of blocking starts/exits; a sequence gap means refresh
  List. Status history is bounded to 128 resolved terminal profiles plus active
  and unresolved ones.
- Trusted profile backup code calls AcquireStoppedDataLease for the exact
  direct managed directory, and keeps the returned closer throughout the
  snapshot. The lock prevents concurrent managed browser launch, and the
  recovery marker is checked after acquiring the lease. This does not lock
  unrelated third-party applications.

Run the native-process contract (no network, real disposable subprocesses):
`go test -race ./internal/processes` from the desktop module. Windows/macOS
cross-compiles check types, not native job/window or macOS runtime semantics.
The package alone does not verify either third-party browser's compatibility.

For truthful startup summaries, the trusted backend may call
CheckManagedProfileRecovery using its persisted exact data directory. Its
three outcomes distinguish a pending recovery marker, an inspection failure
(unknown), and no observed marker. None authorizes process signalling, data
changes, or bypassing the exclusive launch/snapshot lease. The check never
creates a lease or modifies a profile.

For a disposable native-browser smoke run, trusted Go callers may explicitly
use NewWithStartupDiagnostics rather than New. Opt-in POSIX browser stderr
is collected in memory only (48 KiB prefix and 16 KiB circular tail), drained
with a strict wait bound, and classified inside the private watchdog. Only
fixed allowlisted evidence phrases, diagnosis codes, byte count, clipping and
numeric exit signal cross the watchdog pipe. The report is excluded from
Status JSON, never contains arbitrary stderr text, and does not infer a root
cause from a warning. Windows stderr capture is deliberately unsupported until
an isolated inherited-handle implementation is verified. No launch arguments
or sandbox settings are changed by diagnostics.

Windows Firefox/Camoucat uses Mozilla's fixed launcher lifecycle option
(-wait-for-browser), not a sandbox or automation option. Production launch
requires a verified non-elevated host because a Mozilla elevated launcher
without a medium token can otherwise suppress its normal de-elevation when
waiting for its child. A blocked host must reopen the application normally,
not as administrator. The supervisor never changes tokens, user accounts or
host policy. Graceful Windows stop verifies each window's owner is a member
of the owned Job Object, retains the process handle during the check, and
posts WM_CLOSE best-effort. Job cleanup/recovery rules remain authoritative.

## Ordinary Linux Chromium working directory ownership

Only the dedicated POSIX watchdog for the Chromium family on Linux creates
a fresh random `.openbrowser-supervisor-work-…` directory under its verified,
owner-only managed profile root. This is not the profile itself, a reusable
workspace, an installed-kernel path, or a renderer-controlled parameter. The
watchdog first holds the original exclusive lease and writes the usual durable
recovery marker. It verifies the private parent and lease identity, performs
exclusive mkdir (0700), opens the new child with directory-only/no-follow
descriptors and checks its exact identity and initial emptiness. A Linux
`fchdir` on that descriptor is limited to this one-browser watchdog process;
the absolute verified binary inherits that cwd using the ordinary exec path,
with the existing fixed arguments and Go's normal PWD handling. The original
watchdog cwd remains held by descriptor for restoration. Darwin, Windows and
Firefox launch cwd behavior is unchanged. No sandbox, browser environment
option or identity argument is added.

Only after the watchdog independently confirms its owned process tree is gone
(or a failed pre-exec start has no owned children), it restores the original
cwd via its held descriptor and checks the fresh workspace. A completely empty
workspace, or precisely one newly created empty directory within it, is the
only permissible cleanup. Before each nonrecursive `unlinkat(AT_REMOVEDIR)`,
the original profile/lease, scratch and sole child inode/owner/no-link and
same-filesystem identities are checked. Afterwards the still-held removed
directory must have zero links and the direct name must be absent. It cannot
remove a regular file, symbolic link, nonempty directory, arbitrary profile
contents or recursively remove a tree. Multiple/unknown/nonempty/replaced
entries, permission/identity uncertainty, unexpected crash, or lost ownership
keep the workspace and the pending recovery marker; the ordinary stopped-data
lease and backup/restore gates refuse them. Even if the marker is externally
removed, backup/import rejects the reserved workspace prefix instead of
copying or reading its contents. There is no cleanup sweep of historical or
other directories. The marker is removed only after confirmed cleanup and
parent durability. As with the existing lease implementation, hostile
same-UID concurrent filesystem mutation is not a supported security model;
Linux rmdir by name is not an atomic inode-CAS. The held-root checks, empty
directory-only deletion and post-removal evidence fail closed on detected
uncertainty, not a claim of a general same-user sandbox.

The installed kernel tree remains immutable under existing integrity checks.
A previously altered official generation is still rejected; this change never
ignores, edits or auto-removes such a generation. Obtain a new verified clean
install through normal product selection/installation, preserving existing
profile data and resolving the affected generation explicitly.
