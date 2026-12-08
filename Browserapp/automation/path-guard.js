'use strict';

// Single source of truth for the path-containment predicate shared by the
// kernel archive extractor and the RPA sandbox. Both call sites are security
// gates (archive link targets, RPA file writes) and previously carried two
// byte-identical copies that could have drifted apart silently.
const path = require('node:path');

function isPathInsideRoot(candidate, root) {
  const normalize = (value) => (process.platform === 'win32' ? value.toLowerCase() : value);
  const child = normalize(path.resolve(candidate));
  const base = normalize(path.resolve(root));
  return child === base || child.startsWith(base + path.sep);
}

module.exports = { isPathInsideRoot };
