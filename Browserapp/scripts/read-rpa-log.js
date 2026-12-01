#!/usr/bin/env node
'use strict';

/**
 * Print recent RPA automation diagnostic entries.
 *   node scripts/read-rpa-log.js
 *   node scripts/read-rpa-log.js --tail 80
 *   node scripts/read-rpa-log.js --file C:\\path\\rpa-automation.log
 */

const { readJsonLog } = require('./read-json-log');

readJsonLog({
  filename: 'rpa-automation.log',
  envKey: 'OPENBROWSER_RPA_LOG',
  missingMessage: '(file not found yet — run an RPA task once after this build)',
  project: row => ({
    at: row.at,
    type: row.type,
    taskId: row.taskId,
    planId: row.planId,
    profileId: row.profileId,
    processName: row.processName,
    steps: row.steps,
    error: row.error,
    rawError: row.rawError?.message,
  }),
});
