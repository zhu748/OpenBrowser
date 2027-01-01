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
  GTK3 SELECT_FOLDER does not submit a directory merely because its location
  entry was filled. Use the GtkFileChooserWidget accessible `show_location`
  action solely to expose the real browsing list. Independently prove native
  current HOME (automatic Places/Home selection from GTK's current URI) and
  the real Files/Name table contains distinct, visible sibling rows for the
  prepared snapshot, stage, frozen source and freshly created private random
  empty directory marker. Recheck all directory identities with lstat, mode,
  owner, canonical paths and no links, as well as the original three source
  file hashes. The marker is outside the snapshot and stage, is never selected
  and is never exposed in the report. Do not infer folder type from Type/Size
  cells or icon appearance; rely on the bound existing actual directory,
  GTK SELECT_FOLDER filter/selection and independent readback.
  An exact AT-SPI Table row selection happens once; no cell activation,
  navigation into a selected directory, raw keys, path entry editing, focus
  manipulation of individual cells, scrolling or guessed coordinates. Read
  back the one selected row and GTK-populated basename of the same native
  location object bound when it was uniquely focused, visible, enabled,
  editable and empty before selecting. Re-observe that exact object, name,
  role and process in the same active owned modal; it may lose focus after
  row selection, but no other entry is accepted. GTK 3.24.52's directory
  completion may append a single `/`: only the reviewed target's ASCII
  basename (`snapshot` or `stage`) or that same basename plus exactly one
  `/` is accepted byte-for-byte, with distinct fixed receipt modes. Any
  other length is never read; no absolute path, double slash, traversal,
  alternate name, trimming or normalization is allowed. The independently
  selected row and nonce-bound private parent still must prove the same
  target. No action sets focus or edits an entry. With the same
  parent/marker/file proofs wait
  at most six seconds for the unique
  Open push-button. Each poll and final observation reverify same owned active
  modal, directory identities, parent/row, exact selection, and source hashes.
  Invoke only the recognized named Open action once. Require both X11 and
  AT-SPI closure. The final receipt records both sanitized selection traces;
  an inaccessible/ambiguous widget or unsupported action remains incomplete.
  Upstream behavior: [GtkFileChooserDialog selection sensitivity](https://github.com/GNOME/gtk/blob/gtk-3-24/gtk/gtkfilechooserdialog.c#L362-L378),
  [GTK 3.24.52 chooser entry update](https://github.com/GNOME/gtk/blob/3.24.52/gtk/gtkfilechooserwidget.c#L5381-L5448),
  [GTK 3.24.52 list selection callback](https://github.com/GNOME/gtk/blob/3.24.52/gtk/gtkfilechooserwidget.c#L7992-L8008),
  [GTK 3.24.52 single directory separator in entry comparison](https://github.com/GNOME/gtk/blob/3.24.52/gtk/gtkfilechooserwidget.c#L5493-L5505),
  [GTK 3.24.52 directory entry completion](https://github.com/GNOME/gtk/blob/3.24.52/gtk/gtkfilechooserentry.c#L599-L613),
  [GTK file chooser accessibility action](https://github.com/GNOME/gtk/blob/gtk-3-24/gtk/a11y/gtkfilechooserwidgetaccessible.c#L51-L87)
  and [AT-SPI row selection](https://docs.gtk.org/atspi2/method.Table.add_row_selection.html).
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
