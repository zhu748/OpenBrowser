# Windows preview root trust gate

OpenBrowser Migration Preview creates/uses only the dedicated local
`OpenBrowser-Migration-Preview` subdirectory of the current user's existing
configuration directory. The Windows gate checks directory permissions before
returning a trusted path to preview catalogs. It does not open actual legacy
application data, change an existing ACL/owner, use elevation, or weaken an
existing protection. A new child is created only relative to the pinned,
validated parent and uses inherited ACLs; if the resulting child is not
private enough, the operation stops without creating catalog data. On such
a host the approved per-user root must be prepared securely through a
separate, user-controlled process; do not automatically repair its ACL.

## Windows policy

- Open the local existing parent and dedicated child using Win32 file handles
  with `FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS`; reject
  final reparse points, non-directory objects, inaccessible handles, remote
  drives and volumes without persistent ACL support. Determine canonical DOS
  path from the validated handle. Compare parent handles, rooted relative
  child identity and all visible paths again before returning.
- Read owner and DACL using `GetSecurityInfo` for the opened handles. Trusted
  principals are exactly the current process-token user SID, Local System,
  and built-in Administrators. Owner mismatch, absent/NULL/empty DACL and
  unsupported object/callback/conditional/unknown ACE semantics fail
  closed. Parse only bounded ordinary allow/deny ACEs with valid SID and
  known file rights; normalize generic grants into concrete file rights.
- The existing configuration parent **may** grant inherited read or traverse
  permissions to enterprise principals; untrusted applicable allows for
  write/add/delete/delete-child, ACL/owner modification or other rights are
  rejected. An inherit-only ACE does not grant access to that parent; the
  resulting real child DACL is independently validated. No broad inheritance
  prohibition: standard private OI/CI ACLs are accepted.
- At the dedicated preview root, untrusted allows of content/list/control/
  write/delete rights are rejected, including inherit-only grants that could
  become effective on children (SYNCHRONIZE alone confers no data access). Require
  meaningful trusted read/write/execute allow rights propagated to both files
  and containers beyond one generation (OI/CI, not NO_PROPAGATE). Separate
  equivalent OI and CI entries are allowed. A root with only private but
  non-propagating rights is not a proven inheritance boundary.
  Inherit-only Creator Owner is accepted as a trusted descendant-owner
  placeholder. Ordinary denies cannot be relied on to offset an unsafe
  allow. The current process must also be able to obtain a read/write handle
  to the same root, not merely inspect its DACL.
- Recheck ACLs and path/object identities before trusting the canonical
  directory. Errors describe the failed gate, not the user's absolute
  configuration path, account SID, or security descriptor.

This gate establishes trust in the selected parent/root at validation time,
not against a malicious process with the same user privileges, System or
Administrators. It does not recursively attest existing descendants with
separately customized ACLs, prove filesystem-wide trust of every ancestor,
or repair ACL inheritance policy. Existing downstream catalog path/identity
and process synchronization protections remain necessary. The root now requires meaningful trusted OI/CI propagation for future
created catalogs, but custom ACLs or inheritance overrides on existing
descendants still require their own separately validated ACL policy; do
not treat a root DACL check as a recursive grant audit. This is independent of the prior
Linux/macOS preview checks.

## Native Windows CI acceptance

Run in the Windows checkout, without elevation or access to any actual
user folders:

```powershell
go test -count=1 -v -run '^TestWindowsPreview' .
```

The test cases construct empty synthetic owned directories in temporary
storage. They set ACLs **only on those synthetic fixtures**; no live
`%APPDATA%` is read. Required acceptance cases:

1. Redirect the test process's `APPDATA` to a synthetic Roaming subdirectory
   created normally by the OS beneath a standard private per-user template
   (User/System/Admin, inheritable file/container rights + Creator Owner).
   Verify actual inherited ACE flags without assigning an explicit ACL to
   the Roaming directory. First creation and reopen succeed;
   parent and child ACLs remain unchanged.
2. Synthetic enterprise inherited read/traverse on config parent, with a
   protected private existing child, accepted. Creating a child inheriting
   broad read fails closed, leaves the new root empty, and does not rewrite
   the parent.
3. Untrusted parent generic write, delete-child, delete, WRITE_DAC,
   WRITE_OWNER and all; dedicated broad read/write, inheritable read or ACL
   read-control all rejected. Existing source ACLs and files unchanged.
4. True NULL-DACL fixture rejected, with synthetic fixture ACL restored
   for cleanup. Trusted System/Admin owners accepted in descriptor policy;
   unrelated owner SID and object ACE rejected on synthetic descriptors
   (no privileged owner assignment). Deny plus unsafe allow still rejected.
5. Two equally private identities must not be interchangeable; rename/swap
   of a pinned synthetic directory is rejected if the host allows that
   rename (otherwise the native handle blocks the swap).
6. Dedicated root ACLs granting private rights only to the current directory,
   only files, only containers, or NO_PROPAGATE are rejected; equivalent
   separate propagated OI and CI trusted entries are accepted.
7. Native synthetic junction using FSCTL_SET_REPARSE_POINT is rejected in
   parent or dedicated root position; target marker preserved. If the
   host/filesystem explicitly disallows junction construction, the fixture
   records that limitation rather than claiming runtime junction coverage.

Cross-compilation confirms source/API compatibility only, not these Windows
runtime ACL behaviors. Linux regression `TestPreviewRejectsWritableSharedRoot`
is a separate test. Actual Windows CI must run and inspect each synthetic
fixture before claiming this Windows protection validated on that host.
