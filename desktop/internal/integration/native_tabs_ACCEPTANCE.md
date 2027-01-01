# Fixed native Camoucat tab short gate

This is a test-only, exclusive opt-in `[verify-native-tabs]` in the existing
shared-generation workflow. Do not combine it with the website appearance,
abnormal-exit or 50-cycle markers. It requires the original prepared archive,
normal two-profile lifecycle gate, hosted-runner prerequisites and an entirely
new private namespace; no substitute test or previous mode's receipt is accepted.
A requested gate which is skipped, fails or has no validated receipt is incomplete
and fails its finalizer. No new browser arguments, flags, sandbox exceptions or
fixture configuration are added to product code.

The test uses one fresh synthetic profile, exact existing Camoucat ref and manager
lease/birth proof (no signal injection), one exact visible X11 window owned by
the browser PID, and a unique showing AT-SPI frame/tab strip. Only direct
PAGE_TAB siblings and STATE_SELECTED count: one A; Ctrl+T, one unselected A
and a different selected new tab; navigate to fixed B; exact A/B siblings and
B selected before Ctrl+W; one remaining selected A. Then Ctrl+R gets a
fresh challenge receipt from A, Ctrl+Shift+Q must exit normally, and the
stopped lease, immutable installed tree and single unchanged record are verified.
The two generated loopback routes use nonce challenges with strict staged
single-use POST receipts; A's reload uses the same route but a distinct challenge.
The only page script posts the challenge to its own local origin. No raw URLs,
titles, PIDs, tree, paths or PNGs are exported. Failed observation never counts
as a passed phase; no fuzzy titles, coordinate fallback, retry of native key
actions, external requests or real user data. Final cleanup remains independent
of work-phase success. Local offline contracts are not native acceptance.

Run offline:
```sh
go test -race -count=1 ./internal/integration
PYTHONDONTWRITEBYTECODE=1 python3 internal/integration/native_tabs_report.py --self-test
PYTHONDONTWRITEBYTECODE=1 python3 internal/integration/native_tabs_guards_test.py
```

Native acceptance requires separate actual GitHub-hosted execution of the exact
build in the existing isolation harness, the complete validated receipt and
successful native gate. This is not a comprehensive tab compatibility test or
a proof of any identity behavior, other kernel, OS, or remote website.


## First executed native receipt

Exact preview commit `84c8676783f6fc0e5f371fc7200ae742f6dccf8a` (tree
`076b2a34b74ced350b1ac5f6cb3d5e7346308cac`), workflow run
[53196031033](https://github.com/zhu748/OpenBrowser/actions/runs/53196031033),
actual isolated job [164732107680](https://github.com/zhu748/OpenBrowser/actions/runs/53196031033/job/164732107680).
The source checkout and binary SHA match both archived raw receipts. The ZIP
digests exactly match GitHub artifact metadata; the unmodified JSON member
bytes are in the evidence directory.

- [Native tabs artifact](https://github.com/zhu748/OpenBrowser/actions/runs/53196031033/artifacts/18424092522):
  993 bytes; ZIP SHA256 `5e3e77e2a4e0e7d45782d446490e6d462d35343532b1d69a5ca17875bc9d61b8`.
  [Original JSON](../../../docs/refactor-wails/evidence/native-tabs-84c86767.json).
- [Ordinary baseline artifact](https://github.com/zhu748/OpenBrowser/actions/runs/53196031033/artifacts/18424356684):
  1595 bytes; ZIP SHA256 `9575aaed634b4766ac6064138b0bcbb8f9f1d4487aa55ea08674d569e7a706ed`.
  [Original JSON](../../../docs/refactor-wails/evidence/shared-generation-84c86767.json).

Actual first native test lasted 23.81 seconds, exit 1. The exact single profile,
artifact/isolation, process start, birth/lease, fixture and initial A local
receipt all passed. The combined A-selected/new-tab/B-receipt phase failed after
15,075 ms; the timing is compatible with a bounded AT-SPI poll but is not enough
to identify which observation failed. No dual-tab proof, B close, A reload,
normal quit or final single-profile immutability proof was reached. All three
independent cleanup phases passed (owned shutdown, isolation postflight, profile
store closed). Ordinary separate preparation 5/5 and baseline lifecycle 25/25
passed; these are not substitute tabs evidence. Other opt-ins skipped. No
connected fallback.

The diagnostic-only follow-up separates A proof, guarded Ctrl+T dispatch, new
sibling proof, B local receipt and two-sibling B selection. Each action still
rechecks exactly the original ownership/selected shape before any key or
navigation; no extra key press, arbitrary URL or relaxed selector. Fixed
allowlisted failure classes name the last unconfirmed observation, never raw
tree/name/PID/URL. The schema is v2; the raw original v1 report remains unchanged.
No additional native execution has been performed.
