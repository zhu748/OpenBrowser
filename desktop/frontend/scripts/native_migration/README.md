# Native synthetic group-name acceptance (Ubuntu Linux x64)

This independent, opt-in workflow builds the real production Wails binary,
existing native visual settings fixture and offline snapshot CLI. It prepares
a fresh non-root private synthetic SQLite database with exactly two groups and
one unrelated synthetic profile, then uses the released native directory
choosers and real app accessibility tree. No product test API, mock Wails
binding, browser launch, external site, or user's files are involved.

- Reuses normal GTK/WebKit/AT-SPI and private Xvfb/DBus plus HOME/config for a
  disposable GitHub-hosted runner. No weakened browser/OS sandbox and no
  claim of a network namespace. GIO file chooser is restricted to the local
  VFS for this test process.
- Each native modal must have the known exact Wails title, unique matching
  X11 window, same app PID, transient owner equal to the owned main window,
  and actual accessible dialog / file-chooser under the same app PID.
  The native Ctrl+L location entry must be uniquely focused, editable, and
  read back exactly as the prepared private snapshot or stage directory.
  The exact Open push-button is observed until enabled for a bounded six
  seconds; every poll and final read repeat the same owned active modal,
  private directory identity, unique focused entry and exact path checks.
  Only its recognized named action is invoked once, never an Enter fallback.
  Loss of ownership, focus or path while waiting fails closed. Both X11 and AT-SPI
  must confirm closure; a different accessibility/toolkit presentation
  remains an incomplete phase, with no blind retry or guessed mouse target.
- Confirms both independent affirmative UI gates, the native read-only
  snapshot and stage digest/record review, verifies the isolated store
  has not changed before final consent, then requires the real added-count
  status and actual two group names in project management. The profile page
  remains empty. Closes the app normally, reads only its owned synthetic
  store, checks the exact deterministic IDs/names/revisions and import
  receipt, then reopens the same private config without re-seeding and
  verifies actual native project names and empty profile page again.
- Final store bytes must be identical after ordinary reopen. All three
  synthetic source/standalone SQLite/stage files remain hash-identical
  with no extra snapshot/stage/source entries. Successful orderly closes
  required before removing the private, randomly created runner root.
- Report contains only fixed phases, bounded elapsed times, hashes, counts,
  and sanitized failure categories; no stage paths, names from real data,
  raw accessibility dumps, screenshots, logs containing private data, or
  user/browser files. A missing/unsupported accessibility control or
  failure is always incomplete and job failure, never a passing mock.

Offline pure policy tests:

    PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s desktop/frontend/scripts/native_migration -p 'test_*.py'

Native run is limited to the isolated refactor branch's explicitly triggered
workflow. It has not been executed locally when GTK/WebKit, Xvfb and AT-SPI
are unavailable. A successful receipt applies only to this exact synthetic
names-only import path on that runner; it is not a full-data migration,
visual-parity, native Windows/macOS, or crash/power-loss guarantee.
