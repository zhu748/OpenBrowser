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
  selected browser receives only its profile-directory argument(s); no shell,
  debugging port, fingerprint overrides, or browser sandbox weakening.
- Concurrent launches of the same profile or directory are rejected. An
  OS-released exclusive lock on a stable file also coordinates managers using
  the same physical data directory. The lock does not replace the browser's
  own profile lock and does not police third-party programs.
- Shutdown stops admission first. Stop requests graceful exit (Unix SIGTERM,
  Windows WM_CLOSE), then forces termination after a three-second grace or
  earlier caller deadline. A deadline error is not confirmation of exit;
  wait for a terminal state or call Shutdown again to wait for active runs.
- Linux/macOS launch a distinct process group. The waiter observes the exited
  leader **without reaping it** (Linux waitid; macOS kqueue NOTE_EXIT),
  signals remaining group members, then reaps:
  it never kills a reused PID/PGID. Windows creates the process suspended,
  assigns it to a kill-on-close job, and resumes it only after containment.
- A terminal event confirms the leader was waited for and group/job cleanup
  was issued. This is not an audit of all host processes. A Unix descendant
  that deliberately changes process groups is outside this contract; Unix
  supervisor crashes also require separate recovery, rather than killing
  stale PIDs. These are not security boundaries for hostile executables.
- The event stream is bounded. If a subscriber falls behind, it receives the
  latest event instead of blocking starts/exits; a sequence gap means refresh
  List. Status history is bounded to 128 terminal profiles plus active ones.

Run the native-process contract (no network, real disposable subprocesses):
`go test -race ./internal/processes` from the desktop module. Windows/macOS
cross-compiles check types, not native job/window or macOS runtime semantics.
The package alone does not verify either third-party browser's compatibility.
