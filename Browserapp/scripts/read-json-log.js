'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { resolveUserDataRoot } = require('../main/user-data-path');

function readJsonLog({ filename, envKey, missingMessage, project }) {
  const args = process.argv.slice(2);
  const value = (name) => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const file = value('--file') || process.env[envKey] || path.join(resolveUserDataRoot({ argv: args }), 'logs', filename);
  const tail = Math.max(1, Number(value('--tail')) || 80);
  console.log('log:', file);
  let lines;
  try {
    lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    console.log(missingMessage);
    return;
  }
  const recent = lines.slice(-tail);
  for (const line of recent) {
    let row;
    try { row = JSON.parse(line); } catch { console.log(line); continue; }
    console.log(JSON.stringify(project(row)));
  }
  console.log(`--- ${recent.length}/${lines.length} lines ---`);
}

module.exports = { readJsonLog };
