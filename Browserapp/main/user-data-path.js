'use strict';

const os = require('node:os');
const path = require('node:path');

const dataArgument = '--openbrowser-user-data=';

function resolveUserDataRoot({ appData, argv = process.argv, env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  const argument = argv.find(value => value.startsWith(dataArgument))?.slice(dataArgument.length);
  const override = argument || env.OPENBROWSER_USER_DATA;
  if (override) return path.resolve(override);

  if (appData) return path.join(appData, 'openbrowser');
  if (platform === 'win32') return path.win32.join(env.APPDATA || path.win32.join(home, 'AppData', 'Roaming'), 'openbrowser');
  if (platform === 'darwin') return path.posix.join(home, 'Library', 'Application Support', 'openbrowser');
  return path.posix.join(env.XDG_CONFIG_HOME || path.posix.join(home, '.config'), 'openbrowser');
}

module.exports = { resolveUserDataRoot };
