#!/usr/bin/env node
'use strict';

/**
 * Print recent browser-startup.log entries.
 *   node scripts/read-startup-log.js
 *   node scripts/read-startup-log.js --tail 80
 *   node scripts/read-startup-log.js --file C:\\path\\browser-startup.log
 */

const { readJsonLog } = require('./read-json-log');

readJsonLog({
  filename: 'browser-startup.log',
  envKey: 'OPENBROWSER_STARTUP_LOG',
  missingMessage: '(file not found yet — start an environment once after this build)',
  project: row => ({
    at: row.at,
    type: row.type,
    profileId: row.profileId,
    browser: row.browser,
    source: row.source,
    pid: row.pid,
    exitCode: row.exitCode,
    signal: row.signal,
    cleanupReason: row.cleanupReason,
    executable: row.executable,
    profileRoot: row.profileRoot,
    error: row.error,
    stderr: row.stderr,
    stdout: row.stdout,
    spawnError: row.spawnError,
  }),
});
