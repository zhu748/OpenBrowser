'use strict';
// Fixture only: pinned old modules, expected fresh dedicated root, no real data.
// Both desktop variants have local API off and an explicit exit behavior.
const fs = require('node:fs');
const path = require('node:path');
const [app, root] = process.argv.slice(2);
if (process.argv.length !== 4 || !path.isAbsolute(app) || !path.isAbsolute(root) ||
    path.resolve(process.env.OPENBROWSER_USER_DATA || '.') !== root ||
    !/^[a-f0-9]{64}$/.test(process.env.OPENBROWSER_MASTER_KEY || '') ||
    fs.existsSync(root) || path.basename(root) !== 'legacy-data')
  throw new Error('refusing anything except a new harness-owned legacy data root');
const credentials = require(path.join(app, 'credential-crypto'));
const { localStorePath, encodeLocalStore } = require(path.join(app, 'rebuild/local-store'));
fs.mkdirSync(root, { mode: 0o700 });
fs.writeFileSync(path.join(root, 'openbrowser-local-settings.json'),
  credentials.encryptCredentialJson({ version: 2, closeAction:'exit' }), { flag:'wx', mode:0o600 });
fs.writeFileSync(localStorePath(root), encodeLocalStore({
  version:1, groups:[], templates:[], filters:[], skills:[], tasks:[],
  settings:{localApi:{open:false,apiAllowLan:false,port:50325}},
}), { flag:'wx', mode:0o600 });
