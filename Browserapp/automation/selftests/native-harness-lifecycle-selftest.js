'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');

async function scenario(stage) {
  const filename = require.resolve('./native-gate-harness');
  const realRequire = createRequire(filename), module = { exports: {} };
  let root, child, childTZ, removals = 0, killed = 0, disconnected = 0;
  const injected = {
    'node:fs/promises': { ...fsp,
      async mkdtemp(prefix) { root = await fsp.mkdtemp(prefix); return root; },
      async readFile() {
        if (['injection', 'success', 'baseline'].includes(stage)) return '9222\n';
        throw Object.assign(new Error('not ready'), { code: 'ENOENT' });
      },
      async rm(...args) { removals += 1; await fsp.rm(...args); },
    },
    'node:child_process': {
      spawn(_binary, _args, options) {
        childTZ = options.env.TZ;
        child = Object.assign(new EventEmitter(), { pid: 123, exitCode: null, signalCode: null, stderr: new EventEmitter(),
          kill() { killed += 1; this.signalCode = 'SIGKILL'; this.emit('exit'); },
        });
        if (stage === 'spawn') {
          child.pid = undefined;
          queueMicrotask(() => child.emit('error', new Error('spawn failed')));
        }
        if (stage === 'exit') queueMicrotask(() => { child.exitCode = 1; child.emit('exit'); });
        return child;
      },
    },
    '../../engine/launch-arguments': { buildBaseLaunchArguments() {
      if (stage === 'arguments') throw new Error('argument build failed');
      return [];
    }, completeLaunchArguments(args) { return { args }; } },
    '../../engine/fingerprint-injection': { async startWorkerFingerprintInjection(item) {
      assert.notEqual(stage, 'baseline', 'the raw baseline must not install fingerprint patches');
      item.workerFingerprintConnection = { close() { disconnected += 1; } };
      if (stage === 'injection') throw new Error('injection failed');
    } },
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, console, process, Buffer,
    require: (name) => Object.hasOwn(injected, name) ? injected[name] : realRequire(name),
    setTimeout: (callback, delay) => delay === 100 ? (queueMicrotask(callback), null) : setTimeout(callback, delay),
    clearTimeout,
  }, { filename });
  try {
    const profile = { id: 'test' };
    if (stage === 'success' || stage === 'baseline') profile.privacy = { fingerprint: { languages: ['fr-CA', 'de-DE'] } };
    const launching = module.exports.launchPersonaBrowser({ binary: 'fake', version: '156' },
      { profile, fingerprint: { timezone: 'Europe/Berlin' } },
      { injectFingerprint: stage !== 'baseline' });
    if (['success', 'baseline'].includes(stage)) {
      const session = await launching;
      assert.equal(fs.existsSync(root), true);
      if (stage === 'success') {
        const prefs = JSON.parse(await fsp.readFile(root + '/Default/Preferences', 'utf8'));
        const state = JSON.parse(await fsp.readFile(root + '/Local State', 'utf8'));
        assert.equal(prefs.intl.accept_languages, 'fr-CA,de-DE');
        assert.equal(state.intl.app_locale, 'fr-CA');
        assert.equal(childTZ, process.platform === 'win32' ? process.env.TZ : 'Europe/Berlin');
      } else {
        assert.equal(childTZ, process.env.TZ);
        assert.equal(fs.existsSync(root + '/Default/Preferences'), false);
        assert.equal(fs.existsSync(root + '/Local State'), false);
      }
      await Promise.all([session.close(), session.close()]);
    } else {
      const messages = { arguments: /argument build failed/, spawn: /spawn failed/, exit: /exited before CDP/, timeout: /did not publish/, injection: /injection failed/ };
      await assert.rejects(launching, messages[stage]);
    }
    assert.equal(fs.existsSync(root), false, `${stage}: temporary browser profile must be removed`);
    assert.equal(removals, 1, `${stage}: cleanup runs exactly once`);
    assert.equal(killed, ['timeout', 'injection', 'success', 'baseline'].includes(stage) ? 1 : 0);
    assert.equal(disconnected, ['injection', 'success'].includes(stage) ? 1 : 0);
    if (child) assert.equal(child.listenerCount('exit'), 0);
  } finally { if (root) await fsp.rm(root, { recursive: true, force: true }); }
}

(async () => {
  // Check the requested inputs as well as what the browser observes. A
  // fixture and its expected fingerprint can otherwise lose the same values.
  const { buildPersona } = require('./native-gate-harness');
  const { regionalFormatSource, verifyRegionalFormats } = require('./region-format-probe');
  const formats = vm.runInNewContext(regionalFormatSource, { navigator: { language: 'zh-CN' } });
  const sample = { ...formats.requested, dateLocale: 'zh-Hans-CN', numberLocale: 'zh-Hans-CN' };
  const checkFormats = fields => verifyRegionalFormats({ ...formats, actual: { ...sample, ...fields } }, 'zh-CN', 'probe');
  checkFormats({});
  assert.throws(() => checkFormats({ dateLocale: 'zh-Hant-CN' }), /dateLocale/);
  assert.throws(() => checkFormats({ dateLocale: 'zh' }), /dateLocale region/);
  assert.throws(() => checkFormats({ numberLocale: 'zh-TW' }), /numberLocale region/);
  assert.throws(() => checkFormats({ number: 'bad' }), /number format/);
  assert.throws(() => checkFormats({ date: 'bad' }), /date format/);
  const languages = ['fr-CA', 'de-DE', 'en'];
  const { profile, fingerprint } = buildPersona('native-fixture', { dpr: 1.75, languages, timezone: 'Europe/Paris' });
  assert.equal(profile.privacy.fingerprint.devicePixelRatio, 1.75);
  assert.equal(fingerprint.screen.devicePixelRatio, 1.75);
  assert.deepEqual(fingerprint.languages, languages);
  assert.equal(fingerprint.timezone, 'Europe/Paris');
  assert.equal(fingerprint.connection.rtt, 250);
  for (const stage of ['arguments', 'spawn', 'exit', 'timeout', 'injection', 'success', 'baseline']) await scenario(stage);
  console.log('NATIVE_HARNESS_LIFECYCLE_SELFTEST OK 9/9');
})().catch((error) => { console.error(error); process.exitCode = 1; });
