'use strict';

const { promisify } = require('node:util');
const execFile = promisify(require('node:child_process').execFile);

// Query the installed UTF-8 locales once, without passing profile data to
// a command. A missing or slow locale utility leaves Firefox on its defaults.
let inventory;
function installedLocales() {
  if (!inventory) {
    inventory = execFile('/usr/bin/locale', ['-a'], {
      timeout: 1500, maxBuffer: 256 * 1024, env: { LC_ALL: 'C' },
    }).then(({ stdout }) => stdout.split(/\r?\n/)).catch(() => {
      inventory = null;
      return [];
    });
  }
  return inventory;
}

// An English-only Firefox installation can select English number and date
// formats even with a different requested UI locale. Gecko uses LC_TIME
// for its regional locale on Linux. Never change the host process locale.
async function firefoxLaunchEnvironment(profile, fingerprint,
  { platform = process.platform, source = process.env, listLocales = installedLocales } = {}) {
  const env = { ...source };
  if (fingerprint.timezone && platform !== 'win32') env.TZ = fingerprint.timezone;
  const mode = String(profile.privacy?.languageMode || '').trim();
  const primary = fingerprint.languages?.[0];
  if (platform !== 'linux' || /^(system|real)$/i.test(mode) || !/^[a-z]{2,3}-[A-Z]{2}$/.test(primary)) return { env };

  // Don't guess a territory for a bare language or discard script variants.
  const name = primary.replace('-', '_');
  const available = await listLocales();
  const locale = available.find(tag => tag === name + '.utf8' || tag === name + '.UTF-8');
  if (!locale) return { env };

  // LC_ALL has priority over LC_TIME. Preserve its effective value for
  // every other category, including the numeric format used by native code.
  if (env.LC_ALL) {
    for (const category of ['CTYPE', 'NUMERIC', 'COLLATE', 'MONETARY', 'MESSAGES', 'PAPER', 'NAME',
      'ADDRESS', 'TELEPHONE', 'MEASUREMENT', 'IDENTIFICATION']) {
      env['LC_' + category] = env.LC_ALL;
    }
    delete env.LC_ALL;
  }
  env.LC_TIME = locale;
  return { env, useRegionalPrefs: true };
}

module.exports = { firefoxLaunchEnvironment };
