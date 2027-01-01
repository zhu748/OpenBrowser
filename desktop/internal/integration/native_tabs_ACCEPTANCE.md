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
