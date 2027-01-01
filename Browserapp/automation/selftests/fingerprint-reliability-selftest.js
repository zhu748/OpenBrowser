'use strict';

const { LIVE_PROBE_EXPRESSION } = require('../fingerprint/delivery-probe');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const crypto = require('node:crypto');
const path = require('node:path');
const os = require('node:os');
const cdp = require('../../cdp');
const { PersistentConnection } = require('../../network/cdp-connection');
const startPage = require('../../engine/start-page');
const { readDeferredSessionUrls, saveDeferredSession, captureDeferredSessionUrls, observeSessionTab, preserveLegacySession, navigateStartupDocument, openVerifiedStartupTabs, startupNavigationUrl, runStartupNavigations } = require('../../engine/startup-session');
const { buildFingerprint, buildInjectionScript, applyFingerprintToTab } = require('../fingerprint');
const { sanitizeProfile } = require('../../engine/profile-sanitizer');
const { completeLaunchArguments } = require('../../engine/launch-arguments');
const { buildEditorUa } = require('../editor-ua');
const { evaluateFingerprintDelivery } = require('../request-header-rewriter');
const { buildFirefoxFingerprint, initializeFirefoxFingerprint, navigateFirefoxStartup } = require('../firefox-fingerprint');
const { BidiConnection, evaluateBidi, deserializeRemoteValue, localBidiEndpoint } = require('../../network/bidi-connection');

let count = 0;
const test = async (name, fn) => { await fn(); count += 1; console.log(`PASS ${name}`); };
const profile = (extra = {}) => sanitizeProfile({ id: 'reliable-01', name: 'reliable', os: 'Windows', privacy: { fontListMode: 'real' }, ...extra });
const remote = (value) => {
  if (value === null) return { type: 'null' };
  if (Array.isArray(value)) return { type: 'array', value: value.map(remote) };
  if (typeof value === 'object') return { type: 'object', value: Object.entries(value).map(([key, entry]) => [key, remote(entry)]) };
  return { type: typeof value, value };
};
function documentScope() {
  const scope = vm.createContext({});
  vm.runInContext(`
    class Navigator {};
    for (const [key,value] of Object.entries({userAgent:'native',platform:'Win32',vendor:'',deviceMemory:4,hardwareConcurrency:2,language:'en-US',languages:['en-US'],maxTouchPoints:0,webdriver:false})) {
      Object.defineProperty(Navigator.prototype,key,{configurable:true,enumerable:true,get(){return value}});
    }
    const navigator=new Navigator();const window=globalThis;const self=globalThis;
    const document={createElement(){return {getContext(){return null}}}};
    const screen={width:1920,height:1080};const location={hostname:'example.test',href:'https://example.test/'};
  `, scope);
  return scope;
}

(async () => {
  await test('safe defaults survive the production sanitizer', () => {
    const p = profile({ privacy: {} });
    assert.equal(p.privacy.webgpu, 'webgl');
    assert.equal(p.privacy.speech, 'noise');
    assert.ok(!buildFingerprint(p).consistency.issues.some((issue) => issue.code === 'webgpu-real-vs-webgl-disguised'));
  });
  await test('persistent seed rerolls identity and survives save/load', () => {
    const p = profile({ fingerprintSeed: 'seed-1' });
    assert.equal(sanitizeProfile(JSON.parse(JSON.stringify(p))).fingerprintSeed, 'seed-1');
    assert.equal(buildFingerprint(p).seed, buildFingerprint(p).seed);
    assert.notEqual(buildFingerprint(p).seed, buildFingerprint({ ...p, fingerprintSeed: 'seed-2' }).seed);
  });
  await test('start-page expectations use the actual launch identity without regenerating it', async () => {
    const p = profile();
    const fp = buildFingerprint({ ...p, fingerprintLaunchSeed: 'actual-launch', kernelVersion: '149.0.7827.114' });
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'fp-start-page-'));
    let expected;
    const engine = {
      networkInfo: new Map([[p.id, { ip: '203.0.113.8' }]]),
      ensureStartPage: async () => ({ registerSession: (_profile, extras) => { expected = extras.expectedFingerprint; return 'http://127.0.0.1:50326/'; } }),
    };
    try {
      await startPage.buildStartPageUrl.call(engine, p, root, 'Chromium', 0, fp);
      assert.equal(expected.userAgent, fp.userAgent);
      assert.equal(expected.hardwareConcurrency, fp.hardwareConcurrency);
      assert.equal(expected.webglRenderer, fp.webgl.renderer);
    } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
  });
  await test('the real randomize button generates fresh seeds on repeated clicks', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../ui/ui-editor.js'), 'utf8');
    const body = source.slice(source.indexOf('function randomizeFingerprintDraft()'), source.indexOf('\nconst profileEditorOpener'));
    const nodes = new Map();
    const $ = (selector) => { if (!nodes.has(selector)) nodes.set(selector, { value: '', dataset: {} }); return nodes.get(selector); };
    $('#editor-battery-charging').value = 'no';
    $('#editor-battery-level').value = '0.5';
    $('#editor-media-label-audio').value = 'Fixed microphone';
    const values = require('../../shared/profile-values');
    const context = vm.createContext({ $, window: { crypto: crypto.webcrypto, OpenBrowserProfileValues: values }, renderEditorSummary() {} });
    vm.runInContext(body, context);
    vm.runInContext('randomizeFingerprintDraft()', context);
    const first = $('#profile-editor-form').dataset.fingerprintSeed;
    vm.runInContext('randomizeFingerprintDraft()', context);
    assert.match(first, /^[a-f0-9]{32}$/);
    assert.notEqual(first, $('#profile-editor-form').dataset.fingerprintSeed);
    assert.equal($('#profile-editor-form').dataset.fingerprintVersion, String(values.CURRENT_FINGERPRINT_VERSION));
    assert.equal($('#editor-device-profile').value, 'persona');
    assert.equal($('#editor-battery-charging').value, 'auto');
    assert.equal($('#editor-battery-level').value, '');
    assert.equal($('#editor-media-label-audio').value, '');
  });
  await test('the classic MAC shuffle generates a six-octet local unicast address', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../renderer.js'), 'utf8');
    const start = source.indexOf("document.getElementById('editor-mac-shuffle')");
    const end = source.indexOf("document.getElementById('editor-random-fp')", start);
    let listener, mac;
    const context = vm.createContext({
      window: { OpenBrowserProfileValues: require('../../shared/profile-values') },
      crypto: crypto.webcrypto,
      document: { getElementById: () => ({ addEventListener: (_, handler) => { listener = handler; } }) },
      editorSet: (selector, value) => { assert.equal(selector, '#editor-mac');mac = value; },
      renderEditorSummary() {},
    });
    vm.runInContext(source.slice(start, end), context);
    listener();
    assert.match(mac, /^[0-9A-F][26AE](?::[0-9A-F]{2}){5}$/);
  });
  await test('real memory remains native after executing the complete injection', () => {
    const fp = buildFingerprint(profile({ privacy: { memory: 0, fontListMode: 'real' } }));
    const context = documentScope();
    vm.runInContext(buildInjectionScript(fp), context);
    assert.equal(fp.deviceMemory, null);
    assert.equal(vm.runInContext('navigator.deviceMemory', context), 4);
  });
  await test('fixed bridge token never exposes an object in the full script', () => {
    const context = documentScope();
    vm.runInContext(buildInjectionScript(buildFingerprint(profile())), context);
    assert.equal(vm.runInContext(`typeof Function.prototype.toString.call(Object.getOwnPropertyDescriptor(Navigator.prototype,'userAgent').get,'__UA_BRIDGE_TOKEN__')`, context), 'string');
  });
  await test('selected OS version preserves custom UA and Client Hints', () => {
    const p = profile({ osVersion: '11', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/149.0.0.0 CUSTOM', privacy: { fingerprint: { clientHints: { architecture: 'arm' } } } });
    const fp = buildFingerprint(p);
    assert.equal(fp.userAgent, p.userAgent);
    assert.equal(fp.userAgentMetadata.architecture, 'arm');
  });
  await test('UA generation uses the selected kernel and persists preview hints', async () => {
    const engine = { profiles: new Map(), chooseBrowser: () => ({ version: '149.0.7827.114' }) };
    const generated = await buildEditorUa(engine, { random: true, os: 'windows' });
    const saved = buildFingerprint({ ...profile({ userAgent: generated.userAgent, privacy: { fingerprint: {
      clientHints: generated.clientHints, uaGenerated: generated.kernelBound, uaVersionRandomized: generated.uaVersionRandomized,
      uaReduced: generated.uaReduced,
    } } }), kernelVersion: '149.0.7827.114' });
    assert.match(generated.userAgent, /Chrome\/149\.0\.[1-9]\d*\.\d+ /);
    assert.ok(generated.userAgent.includes(`Chrome/${generated.metadata.fullVersion} `));
    assert.equal(generated.uaPatchRandomized, false);
    assert.equal(saved.userAgent, generated.userAgent);
    assert.equal(saved.userAgentMetadata.fullVersion, generated.metadata.fullVersion);
    assert.equal(buildFingerprint({ ...profile(), kernelVersion: '150.0.1234.56' }).userAgentMetadata.fullVersion, '150.0.1234.56');
    assert.equal(buildFingerprint({ ...profile(), os: 'Android', kernelVersion: '150.0.1234.56' }).userAgentMetadata.fullVersion, '150.0.1234.56');
  });
  await test('registration failures and script exceptions reject instead of passing', async () => {
    const fp = buildFingerprint(profile());
    await assert.rejects(applyFingerprintToTab(async (method) => {
      if (method === 'Page.addScriptToEvaluateOnNewDocument') throw new Error('registration rejected');
      return {};
    }, null, fp, profile(), { applyKey: 'reliability-registration' }), /registration rejected/);
    let registrations = 0;
    const failing = async (method) => {
      if (method === 'Page.addScriptToEvaluateOnNewDocument') { registrations += 1; return { identifier: 'registered' }; }
      if (method === 'Runtime.evaluate') return { exceptionDetails: { text: 'execution rejected' } };
      return {};
    };
    for (let i = 0; i < 2; i += 1) await assert.rejects(applyFingerprintToTab(failing, null, fp, profile(), { applyKey: 'reliability-execution' }), /execution rejected/);
    assert.equal(registrations, 1, 'retry must reuse the successful document-start registration');
  });
  await test('unknown document registration outcome blocks the target without registering twice', async () => {
    const p = profile();
    const fp = buildFingerprint(p);
    for (const timeout of [true, false]) {
      const calls = [];
      const install = async (method) => {
        calls.push(method);
        if (method === 'Page.addScriptToEvaluateOnNewDocument') {
          if (timeout) throw Error('CDP timeout: ' + method);
          return {};
        }
        return {};
      };
      const options = { applyKey: 'unknown-registration' };
      await assert.rejects(applyFingerprintToTab(install, null, fp, p, options), { code: 'FINGERPRINT_REGISTRATION_UNCONFIRMED' });
      assert.equal(calls.filter(method => method === 'Page.addScriptToEvaluateOnNewDocument').length, 1);
      assert.ok(!calls.includes('Runtime.evaluate'));
      calls.length = 0;
      await assert.rejects(applyFingerprintToTab(install, null, fp, p, options), { code: 'FINGERPRINT_REGISTRATION_UNCONFIRMED' });
      assert.deepEqual(calls, []);
    }
  });
  await test('missing coordinates stay unset while valid zero coordinates work', async () => {
    const run = async (p, key) => {
      const geo = [];
      await applyFingerprintToTab(async (method, params) => {
        if (method === 'Emulation.setGeolocationOverride') geo.push(params);
        return method === 'Page.addScriptToEvaluateOnNewDocument' ? { identifier: key } : {};
      }, null, buildFingerprint(p), p, { applyKey: key });
      return geo;
    };
    assert.deepEqual(await run(profile(), 'missing-geo'), []);
    assert.equal(buildFingerprint(profile()).geoPermission, 'denied', 'missing exit coordinates must not grant access to host geolocation');
    assert.equal((await run(profile({ exitLatitude: 0, exitLongitude: 0 }), 'zero-geo'))[0].latitude, 0);
  });
  await test('empty or failed probes block, including automatic hardware mismatches', () => {
    for (const live of [null, undefined, { probeError: 'unavailable' }, {}]) {
      assert.equal(evaluateFingerprintDelivery(profile(), buildFingerprint(profile()), live, { strict: true }).ok, false);
    }
    const fp = buildFingerprint(profile());
    const result = evaluateFingerprintDelivery(profile(), fp, { userAgent: fp.userAgent, platform: fp.platform, hardwareConcurrency: 63, deviceMemory: fp.deviceMemory }, { strict: true });
    assert.ok(result.mismatches.some((m) => m.field === 'hardwareConcurrency'));
  });
  await test('initial insecure blank pages preserve native memory API gating', () => {
    const p = profile();
    const fp = buildFingerprint(p);
    const live = { userAgent: fp.userAgent, platform: fp.platform, hardwareConcurrency: fp.hardwareConcurrency,
      screenWidth: fp.screen.width, screenHeight: fp.screen.height, devicePixelRatio: fp.screen.devicePixelRatio,
      deviceMemoryPresent: false, secureContext: false, vendor: fp.vendor, timezone: fp.timezone, languages: fp.languages };
    assert.equal(evaluateFingerprintDelivery(p, fp, live, { strict: true }).ok, true);
    live.secureContext = true;
    assert.ok(evaluateFingerprintDelivery(p, fp, live, { strict: true }).mismatches.some((m) => m.field === 'deviceMemory'));
  });
  await test('CLI never opens target URLs or restores sessions before the barrier', () => {
    for (const restoreSession of [true, false]) {
      const { args } = completeLaunchArguments([], { profile: profile(), restoreSession, startUrl: 'https://first.test', customStartUrls: ['https://first.test', 'https://second.test'] });
      assert.ok(args.includes('about:blank'));
      assert.ok(!args.some((arg) => arg.includes('https://') || arg === '--restore-last-session'));
    }
  });
  await test('deferred session snapshots preserve URLs and archive legacy session bytes', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'fp-session-'));
    try {
      const item = { root, engine: 'firefox', fingerprint: {}, bidiConnection: { command: async () => ({ contexts: [{ url: 'https://one.test/' }, { url: 'https://one.test/' }, { url: 'https://internal.test/' }] }) } };
      await saveDeferredSession(item, (url) => url.includes('internal.test'));
      assert.deepEqual(await readDeferredSessionUrls(root), ['https://one.test/']);
      item.startupPending = true;
      item.sessionUrls = ['https://partial.test/'];
      item.bidiConnection.command = async () => ({ contexts: [{ url: 'about:blank' }] });
      await saveDeferredSession(item);
      assert.deepEqual(await readDeferredSessionUrls(root), ['https://one.test/']);
      item.startupPending = false;
      item.sessionUrls = undefined;
      item.bidiConnection.command = async () => { throw new Error('browser closed'); };
      await saveDeferredSession(item);
      assert.deepEqual(await readDeferredSessionUrls(root), ['https://one.test/']);
      item.sessionUrls = ['https://last-tab.test/'];
      item.bidiConnection.command = async () => ({ contexts: [] });
      await saveDeferredSession(item);
      assert.deepEqual(await readDeferredSessionUrls(root), ['https://last-tab.test/']);
      item.sessionUrls = undefined;
      await saveDeferredSession(item);
      assert.deepEqual(await readDeferredSessionUrls(root), ['https://last-tab.test/']);
      await fs.promises.mkdir(path.join(root, 'Default/Sessions'), { recursive: true });
      const legacy = path.join(root, 'Default/Sessions/Tabs_1');
      await fs.promises.writeFile(legacy, 'original session');
      const backup = await preserveLegacySession(root);
      await fs.promises.writeFile(legacy, 'new session');
      assert.equal(await preserveLegacySession(root), null);
      assert.equal(await fs.promises.readFile(path.join(backup, 'Default/Sessions/Tabs_1'), 'utf8'), 'original session');
      assert.equal(startupNavigationUrl('example.com'), 'https://example.com/');
      assert.equal(startupNavigationUrl('javascript:alert(1)'), null);
      assert.equal(startupNavigationUrl('localhost:3000'), 'http://localhost:3000/');
      assert.equal(startupNavigationUrl('example.test:8443/path'), 'https://example.test:8443/path');
      assert.equal(startupNavigationUrl('[::1]:3000'), 'http://[::1]:3000/');
    } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
  });
  await test('session capture retries unpublished Chromium tab URLs without losing the last complete set', async () => {
    const oldTabs = cdp.tabs;
    const item = { root: '/fixture', port: 1234, fingerprint: {}, sessionUrls: ['https://prior.test/'] };
    let calls = 0;
    try {
      cdp.tabs = async () => [{ url: ++calls === 1 ? '' : 'https://next.test/' }, { url: 'about:blank' }];
      assert.equal(await captureDeferredSessionUrls(item), true);
      assert.equal(calls, 2);
      assert.deepEqual(item.sessionUrls, ['https://next.test/', 'about:blank']);
      cdp.tabs = async () => [{ url: '' }, { url: 'https://partial.test/' }];
      assert.equal(await captureDeferredSessionUrls(item), false);
      assert.deepEqual(item.sessionUrls, ['https://next.test/', 'about:blank']);
    } finally { cdp.tabs = oldTabs; }
  });
  await test('an older tab list and a reused port after browser exit cannot erase a newer navigation', async () => {
    const previousTabs = cdp.tabs;
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'fp-session-exit-'));
    const item = { root, port: 1234, fingerprint: {}, child: { exitCode: null } };
    const initial = [{ id: 'first', url: 'https://prior.test/' }, { id: 'second', url: 'https://other.test/' },
      { id: 'discarded', url: 'https://replace.test/' }];
    const stale = Promise.withResolvers();
    let calls = 0;
    try {
      cdp.tabs = async () => (++calls === 1 ? initial : stale.promise);
      assert.equal(await captureDeferredSessionUrls(item), true);
      const pending = captureDeferredSessionUrls(item);
      observeSessionTab(item, { targetId: 'first', type: 'page', url: 'https://recent.test/' });
      observeSessionTab(item, { targetId: 'discarded', type: 'page', url: 'data:text/plain,' + 'x'.repeat(10000) });
      observeSessionTab(item, { targetId: 'worker', type: 'worker', url: 'https://ignore.test/' });
      assert.equal(item.sessionTabUrlsByTarget.get('discarded'), '', 'unsupported URLs should not occupy the session cache');
      stale.resolve(initial);
      assert.equal(await pending, false);

      item.workerFingerprintConnection = { closed: true };
      assert.equal(await captureDeferredSessionUrls(item), false, 'the owned socket can close before the browser child exits');
      assert.equal(calls, 2);
      item.workerFingerprintConnection.closed = false;

      cdp.tabs = async () => {
        calls++;
        item.child.exitCode = 0;
        return [{ id: 'foreign', url: 'https://different.test/' }];
      };
      assert.equal(await captureDeferredSessionUrls(item), false, 'discard a reply if the browser exited during the read');
      await saveDeferredSession(item);
      assert.equal(calls, 3, 'an exited browser must not send another request to its old port');
      assert.deepEqual(await readDeferredSessionUrls(root), ['https://recent.test/', 'https://other.test/']);
    } finally {
      cdp.tabs = previousTabs;
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });
  await test('additional startup URLs wait for injection events and reuse standard debug endpoints', async () => {
    const previousTabs = cdp.tabs;
    const previousConnect = cdp.connect;
    const calls = [];
    const first = { id: 'first', webSocketDebuggerUrl: 'ws://127.0.0.1:1234/devtools/page/first' };
    const item = { port: 1234, fpAppliedTargets: new Set([first.id]) };
    item.workerFingerprintConnection = { command: async () => {
      setImmediate(() => {
        item.fpAppliedTargets.add('extra');
        item.startupTabReadiness.ready('extra');
      });
      return { targetId: 'extra' };
    } };
    cdp.tabs = async () => assert.fail('a standard debug endpoint needs no tab discovery');
    cdp.connect = async (socket) => ({ close() {}, async command(method, params) {
      if (socket !== first.webSocketDebuggerUrl) {
        assert.equal(socket, 'ws://127.0.0.1:1234/devtools/page/extra');
        assert.ok(item.fpAppliedTargets.has('extra'));
      }
      if (method === 'Page.navigate') { calls.push(params.url); return { frameId: 'extra' }; }
    } });
    try {
      await openVerifiedStartupTabs({ keepDefaultTab: async () => first }, item, ['https://one.test', 'https://two.test']);
      assert.deepEqual(calls, ['https://one.test/', 'https://two.test/']);
      assert.equal(item.startupTabReadiness, undefined);
    } finally { cdp.tabs = previousTabs; cdp.connect = previousConnect; }
  });
  await test('startup cancellation retires the pending create command and ignores its late reply', async () => {
    const previousConnect = cdp.connect;
    const first = { id: 'first', webSocketDebuggerUrl: 'ws://127.0.0.1:1234/devtools/page/first' };
    const wire = [], calls = [], stop = new AbortController();
    const connection = new PersistentConnection('ws://test', { socket: { send(packet) { wire.push(JSON.parse(packet)); } } });
    const item = { fpAppliedTargets: new Set([first.id]), workerFingerprintConnection: connection };
    cdp.connect = async () => ({ close() {}, async command(method, params) {
      if (method === 'Page.navigate') { calls.push(params.url); return { frameId: 'frame' }; }
      return {};
    } });
    const startup = openVerifiedStartupTabs({ keepDefaultTab: async () => first }, item,
      ['https://one.test', 'https://two.test'], { signal: stop.signal }).then(() => null, error => error);
    try {
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(wire[0].method, 'Target.createTarget');
      assert.equal(connection.pending.size, 1);
      stop.abort();
      assert.equal(await startup, stop.signal.reason);
      assert.equal(connection.pending.size, 0);
      connection.handleMessage({ data: JSON.stringify({ id: wire[0].id, result: { targetId: 'extra' } }) });
      assert.equal(item.startupTabReadiness, undefined);
      assert.equal(connection.closed, false);
      assert.deepEqual(calls, ['https://one.test/']);
    } finally { cdp.connect = previousConnect; connection.close(); await startup; }
  });
  await test('only an installed startup page awaiting its own resume can use the remaining command time', async () => {
    const previousConnect = cdp.connect, timer = global.setTimeout, clock = global.performance;
    const first = { id: 'first', webSocketDebuggerUrl: 'ws://127.0.0.1:1234/devtools/page/first' };
    try {
      for (const kind of ['ready', 'expired', 'wrong-target', 'replaced', 'cancelled', 'no-resume', 'late']) {
        const calls = [], ticks = [];
        let now = 0;
        const connection = { command: async () => ({ targetId: 'extra' }) };
        const state = { targetId: 'extra', connection, startupResumeDeadline: 11250 };
        if (kind === 'wrong-target') state.targetId = 'sibling';
        if (kind === 'replaced') state.connection = {};
        if (kind === 'cancelled') state.reason = 'detached';
        if (kind === 'no-resume') delete state.startupResumeDeadline;
        if (kind === 'expired') state.startupResumeDeadline = 9500;
        const item = { fpAppliedTargets: new Set([first.id]), workerFingerprintConnection: connection,
          fingerprintSessionStates: new Map([['session', state]]) };
        global.performance = { now: () => now };
        global.setTimeout = (fn, ms, ...args) => {
          if (ms !== 10000 && ms !== 1250) return timer(fn, ms, ...args);
          ticks.push({ fn, ms });
        };
        cdp.connect = async () => ({ close() {}, async command(method, params) {
          if (method === 'Page.navigate') { calls.push(params.url); return { frameId: 'frame' }; }
          return {};
        } });
        const opened = openVerifiedStartupTabs({ keepDefaultTab: async () => first }, item,
          ['https://one.test', 'https://two.test']).then(() => null, error => error);
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(ticks.map(t => t.ms), [10000]);
        now = 10000;
        ticks.shift().fn();
        assert.deepEqual(calls, ['https://one.test/']);
        if (kind === 'ready' || kind === 'late') {
          assert.deepEqual(ticks.map(t => t.ms), [1250]);
          if (kind === 'ready') {
            item.fpAppliedTargets.add('extra');
            item.startupTabReadiness.ready('extra');
            assert.equal(await opened, null);
            assert.deepEqual(calls, ['https://one.test/', 'https://two.test/']);
            continue;
          }
          // A second session cannot keep extending the wait.
          now = 11250;
          state.startupResumeDeadline = 21000;
          ticks.shift().fn();
        }
        assert.equal(ticks.length, 0);
        assert.match((await opened).message, /新标签页指纹未就绪/);
        assert.deepEqual(calls, ['https://one.test/']);
        assert.equal(item.startupTabReadiness, undefined);
      }
    } finally { cdp.connect = previousConnect; global.setTimeout = timer; global.performance = clock; }
  });
  await test('startup retires destroyed or disconnected targets without waiting for the readiness timeout', async () => {
    const previousConnect = cdp.connect;
    const first = { id: 'first', webSocketDebuggerUrl: 'ws://127.0.0.1:1234/devtools/page/first' };
    for (const invalidation of ['destroyed-before-ack', 'destroyed-after-ack', 'disconnect', 'cancel']) {
      const item = { fpAppliedTargets: new Set([first.id]) };
      const navigation = [];
      const timeout = AbortSignal.timeout(1000);
      const controller = new AbortController();
      const cancellation = new Error('fixture startup cancelled');
      item.workerFingerprintConnection = { async command() {
        if (invalidation === 'destroyed-before-ack') item.startupTabReadiness.destroyed('extra');
        else setImmediate(() => {
          if (invalidation === 'disconnect') item.startupTabReadiness.disconnect();
          else if (invalidation === 'cancel') controller.abort(cancellation);
          else item.startupTabReadiness.destroyed('extra');
        });
        return { targetId: 'extra' };
      } };
      cdp.connect = async () => ({ close() {}, async command(method, params) {
        if (method === 'Page.navigate') { navigation.push(params.url); return { frameId: 'first' }; }
        return {};
      } });
      try {
        const expected = invalidation === 'cancel' ? cancellation : /新标签页指纹未就绪/;
        await assert.rejects(openVerifiedStartupTabs({ keepDefaultTab: async () => first }, item,
          ['https://one.test', 'https://two.test'], { signal: AbortSignal.any([timeout, controller.signal]) }), expected);
        assert.ok(!navigation.includes('https://two.test/'));
        assert.equal(item.startupTabReadiness, undefined);
      } finally { cdp.connect = previousConnect; }
    }
  });
  await test('losing injection ownership during page setup blocks the outbound navigation', async () => {
    const previousConnect = cdp.connect;
    const first = { id: 'first', webSocketDebuggerUrl: 'ws://127.0.0.1:1234/devtools/page/first' };
    const item = { fpAppliedTargets: new Set([first.id]) };
    let sent = 0;
    cdp.connect = async () => ({ close() {}, async command(method) {
      if (method === 'Page.setLifecycleEventsEnabled') item.fpAppliedTargets.delete(first.id);
      if (method === 'Page.navigate') { sent++; return { frameId: 'first' }; }
      return {};
    } });
    try {
      await assert.rejects(openVerifiedStartupTabs({ keepDefaultTab: async () => first }, item, ['https://one.test']), /指纹校验已失效/);
      assert.equal(sent, 0);
    } finally { cdp.connect = previousConnect; }
  });
  await test('startup schedules a queued URL as soon as any slot frees up', async () => {
    const gates = Array.from({ length: 4 }, () => Promise.withResolvers());
    const admitted = [];
    const loading = runStartupNavigations(['first', 'second', 'third', 'fourth'], (url, index) => {
      admitted.push(url);
      return gates[index].promise;
    });
    assert.deepEqual(admitted, ['first', 'second', 'third']);
    gates[1].resolve();
    await Promise.resolve();
    assert.deepEqual(admitted, ['first', 'second', 'third', 'fourth']);
    for (const gate of gates) gate.resolve();
    await loading;
  });
  await test('startup navigation verifies the new main-frame loader even if lifecycle events arrive before the command reply', async () => {
    const previousConnect = cdp.connect;
    const tab = { webSocketDebuggerUrl: 'ws://127.0.0.1:1234/startup' };
    let observe, closed = 0, emitEarly = false, stopCalls = 0;
    const sent = Promise.withResolvers();
    const lifecycle = (frameId, loaderId) => ({ method: 'Page.lifecycleEvent', params: { name: 'DOMContentLoaded', frameId, loaderId } });
    cdp.connect = async (_url, { onEvent }) => ({ close() { closed += 1; }, async command(method) {
      if (method === 'Page.stopLoading') stopCalls++;
      if (method !== 'Page.navigate') return {};
      observe = onEvent;
      observe(lifecycle('main', 'previous'));
      observe(lifecycle('child', 'next'));
      if (emitEarly) observe(lifecycle('main', 'next'));
      sent.resolve();
      return { frameId: 'main', loaderId: 'next' };
    } });
    try {
      const navigation = navigateStartupDocument(tab, 'https://one.test/');
      await sent.promise;
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(closed, 0, 'unrelated lifecycle events cannot complete startup');
      observe(lifecycle('main', 'next'));
      await navigation;
      emitEarly = true;
      await navigateStartupDocument(tab, 'https://one.test/');
      assert.equal(closed, 2);
      emitEarly = false;
      await assert.rejects(navigateStartupDocument(tab, 'https://one.test/', { timeout: 10 }), /DOMContentLoaded/);
      assert.equal(closed, 3);
      const warnings = [];
      await navigateStartupDocument(tab, 'https://one.test/', { timeout: 10, onNavigationError: warning => warnings.push(warning) });
      assert.equal(stopCalls, 1);
      assert.match(warnings[0], /DOMContentLoaded/);
    } finally { cdp.connect = previousConnect; }
  });
  await test('cancelling startup closes an unacknowledged navigation WebSocket handshake', async () => {
    const originalWebSocket = global.WebSocket;
    let opened = 0, closed = 0;
    global.WebSocket = class extends EventTarget {
      constructor() { super(); opened++; }
      close() { closed++; }
    };
    try {
      const controller = new AbortController();
      const reason = new Error('fixture navigation cancelled');
      const navigation = navigateStartupDocument({ webSocketDebuggerUrl: 'ws://127.0.0.1:1234/page' }, 'https://example.test/', { signal: controller.signal });
      const rejected = assert.rejects(navigation, error => error === reason);
      assert.equal(opened, 1);
      controller.abort(reason);
      await rejected;
      assert.equal(closed, 1);
    } finally { global.WebSocket = originalWebSocket; }
  });
  await test('cancelling startup aborts active navigation and never opens queued URLs', async () => {
    const previous = { tabs: cdp.tabs, connect: cdp.connect };
    const tabs = [{ id: 'first', webSocketDebuggerUrl: 'ws://127.0.0.1:1234/first' }];
    const abort = new AbortController();
    const error = Error('cancelled by caller');
    const sent = [], allSent = Promise.withResolvers();
    let closed = 0;
    const item = { port: 1234, fpAppliedTargets: new Set(['first']), workerFingerprintConnection: { async command() {
      const targetId = 'target-' + tabs.length;
      tabs.push({ id: targetId, webSocketDebuggerUrl: 'ws://127.0.0.1:1234/' + targetId });
      item.fpAppliedTargets.add(targetId);
      return { targetId };
    } } };
    cdp.tabs = async () => tabs;
    cdp.connect = async () => ({ close() { closed++; }, async command(method, params) {
      if (method !== 'Page.navigate') return {};
      sent.push(params.url);
      if (sent.length === 3) allSent.resolve();
      return { frameId: 'main', loaderId: 'not-ready' };
    } });
    try {
      const loading = openVerifiedStartupTabs({ keepDefaultTab: async () => tabs[0] }, item,
        ['https://one.test', 'https://two.test', 'https://three.test', 'https://queued.test'], { signal: abort.signal });
      await allSent.promise;
      abort.abort(error);
      await assert.rejects(loading, error);
      assert.equal(sent.length, 3);
      assert.equal(closed, 3);
    } finally { Object.assign(cdp, previous); }
  });
  await test('startup website errors warn after verified navigation while CDP failures still reject', async () => {
    const previous = { tabs: cdp.tabs, connect: cdp.connect, activateTab: cdp.activateTab };
    const { keepDefaultTab } = require('../../engine/start-page');
    const first = { id: 'first', url: 'about:blank', webSocketDebuggerUrl: 'ws://127.0.0.1:1234/first' };
    const extra = { id: 'extra', url: 'about:blank', webSocketDebuggerUrl: 'ws://127.0.0.1:1234/extra' };
    const item = { port: 1234, profile: { id: 'navigation-test' }, fpAppliedTargets: new Set(['first', 'extra']) };
    let tabs = [first];
    item.workerFingerprintConnection = { command: async () => { tabs = [first, extra]; return { targetId: extra.id }; } };
    const events = [], navResults = ['net::ERR_EMPTY_RESPONSE', 'net::ERR_CONNECTION_REFUSED'];
    const engine = { keepDefaultTab, isStartPageUrl: () => false, emit: event => events.push(event) };
    cdp.tabs = async () => tabs;
    cdp.activateTab = async () => {};
    cdp.connect = async () => ({ close() {}, command: async (method) => method === 'Page.navigate' ? { errorText: navResults.shift() } : {} });
    try {
      await openVerifiedStartupTabs(engine, item, ['https://one.test', 'https://two.test']);
      assert.deepEqual(events.map(event => [event.type, event.message]), [
        ['profile-start-page-warning', '启动网址加载失败：net::ERR_EMPTY_RESPONSE'],
        ['profile-start-page-warning', '启动网址加载失败：net::ERR_CONNECTION_REFUSED'],
      ]);
      tabs = [first];
      cdp.connect = async () => ({ close() {}, async command(method) { if (method === 'Page.navigate') throw Error('CDP socket disconnected'); } });
      await assert.rejects(openVerifiedStartupTabs(engine, item, ['https://one.test']), /CDP socket disconnected/);
    } finally { Object.assign(cdp, previous); }
  });
  const firefoxProfile = profile({ engine: 'firefox', privacy: { fontListMode: 'real', timezoneMode: 'custom', timezone: 'Asia/Shanghai' } });
  const firefox = buildFirefoxFingerprint(firefoxProfile, '145.0.1');
  await test('Firefox preserves Gecko UA and native absent APIs', () => {
    assert.match(firefox.userAgent, /Gecko\/20100101 Firefox\/145\.0$/);
    assert.equal(firefox.vendor, '');
    assert.equal(firefox.userAgentMetadata, null);
    assert.equal(firefox.deviceMemory, null);
    const context = documentScope();
    vm.runInContext('delete Navigator.prototype.deviceMemory', context);
    vm.runInContext(buildInjectionScript(firefox), context);
    assert.equal(vm.runInContext("'deviceMemory' in navigator", context), false);
    assert.equal(vm.runInContext("'chrome' in globalThis", context), false);
    assert.equal(vm.runInContext('navigator.vendor', context), '');
  });
  await test('Firefox initialization registers main-world preload before navigation', async () => {
    const calls = [];
    const connection = { command: async (method, params) => {
      calls.push({ method, params });
      if (method === 'script.addPreloadScript') return { script: 'preload' };
      if (method === 'browsingContext.getTree') return { contexts: [{ context: 'initial', url: 'about:blank' }] };
      if (method === 'script.evaluate') return { type: 'success', result: params.expression.includes(LIVE_PROBE_EXPRESSION)
        ? remote({ platform: firefox.platform, userAgent: firefox.userAgent, hardwareConcurrency: firefox.hardwareConcurrency, languages: firefox.languages, timezone: firefox.timezone, vendor: '', screenWidth: firefox.screen.width, screenHeight: firefox.screen.height, devicePixelRatio: firefox.screen.devicePixelRatio }) : { type: 'undefined' } };
      if (method === 'browsingContext.create') return { context: 'second' };
      return {};
    } };
    const initialized = await initializeFirefoxFingerprint(connection, firefox, firefoxProfile);
    assert.equal(initialized.capabilities.workerFingerprintDelivery, 'prefs-fields',
      'document initialization alone cannot certify an external worker forwarder');
    const preload = calls.find((call) => call.method === 'script.addPreloadScript');
    assert.equal(preload.params.sandbox, undefined);
    assert.equal(calls.filter((call) => call.method === 'browsingContext.navigate').length, 0);
    await navigateFirefoxStartup(connection, initialized.context, ['https://one.test', 'https://two.test']);
    assert.equal(calls.filter(call => call.method === 'browsingContext.navigate' && call.params.url !== 'about:blank').length, 2);
    assert.ok(calls.some(call => call.method === 'browsingContext.navigate' && call.params.context === 'second' && call.params.url === 'about:blank'));
    assert.ok(calls.findIndex((call) => call.method === 'script.evaluate') < calls.findIndex((call) => call.method === 'browsingContext.navigate'));
    await assert.rejects(initializeFirefoxFingerprint({ command: async (method) => {
      if (method === 'browsingContext.getTree') return { contexts: [{ context: 'initial' }] };
      if (method === 'script.addPreloadScript') throw new Error('preload failed');
      return {};
    } }, firefox, firefoxProfile), /preload failed/);
    await assert.rejects(evaluateBidi({ command: async () => ({ type: 'exception', exceptionDetails: { text: 'bad script' } }) }, { context: 'initial' }, 'bad'), /bad script/);
  });
  await test('BiDi isolates oversized command replies without dropping unrelated events or commands', async () => {
    const socket = new EventTarget();
    socket.readyState = 1;
    socket.send = () => {};
    const disconnects = [];
    const opening = new BidiConnection('ws://127.0.0.1:12345', {
      socketFactory: () => socket, onDisconnect: error => disconnects.push(error.message),
    }).open();
    socket.dispatchEvent(new Event('open'));
    const connection = await opening;
    const send = data => socket.dispatchEvent(new MessageEvent('message', { data }));
    const huge = 'x'.repeat(16 * 1024 * 1024);
    const first = connection.command('script.evaluate');
    const other = connection.command('session.status');
    const reply = '{"type":"success","id":1,"result":"' + huge + '"}';
    send(reply);
    await assert.rejects(first, { code: 'BIDI_RESPONSE_TOO_LARGE', method: 'script.evaluate' });
    send(reply); // Late duplicate.
    assert.equal(connection.successfulReplies, 0);
    assert.equal(connection.pending.size, 1);
    send('{"type":"success","id":2,"result":{"ready":false}}');
    assert.deepEqual(await other, { ready: false });
    const failed = connection.command('browsingContext.getTree');
    send('{ "id": 3, "type": "error", "message": "' + huge + '" }');
    await assert.rejects(failed, { code: 'BIDI_RESPONSE_TOO_LARGE', method: 'browsingContext.getTree' });
    assert.equal(connection.pending.size, 0);
    assert.deepEqual(disconnects, []);
    const expired = connection.command('session.status');
    connection.expireCommand(4);
    await assert.rejects(expired, { code: 'BIDI_COMMAND_TIMEOUT' });
    send('{"type":"success","id":4,"result":{"ready":false}}');
    send('{"type":"event","method":"browsingContext.load","params":{}}');
    const rejected = connection.command('session.status');
    send('{"type":"error","id":5,"error":"unknown error","message":"not available"}');
    await assert.rejects(rejected, /not available/);
    assert.equal(connection.successfulReplies, 1, 'only the timely successful command proves progress');
    const last = connection.command('session.status');
    send('{"type":"event","params":{"type":"success","id":6,"data":"' + huge + '"}}');
    await assert.rejects(last, /size limit/);
    assert.equal(connection.closed, true);
    assert.equal(disconnects.length, 1);
    assert.equal(connection.pending.size, 0);
  });
  await test('BiDi transport bounds requests and rejects pending commands on disconnect', async () => {
    class Socket extends EventTarget {
      constructor() { super(); this.readyState = 0; queueMicrotask(() => { this.readyState = 1; this.dispatchEvent(new Event('open')); }); }
      send(text) { const message = JSON.parse(text); if (message.method === 'hang') return; queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'success', id: message.id, result: { echo: message.params } }) }))); }
      close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
    }
    const connection = await new BidiConnection('ws://127.0.0.1:12345', { socketFactory: () => new Socket() }).open();
    assert.deepEqual(await connection.command('echo', { value: 7 }), { echo: { value: 7 } });
    const pending = connection.command('hang');
    connection.close();
    await assert.rejects(pending, /closed/);
    assert.equal(connection.pending.size, 0);
    assert.throws(() => localBidiEndpoint('ws://example.com:1234/session'), /loopback/);
    assert.deepEqual(deserializeRemoteValue(remote({ list: [1, null, 'ok'] })), { list: [1, null, 'ok'] });
    const graph = deserializeRemoteValue({ type: 'object', internalId: 'root', value: [
      ['first', { type: 'array', internalId: 'languages', value: [{ type: 'string', value: 'en-US' }] }],
      ['second', { type: 'array', internalId: 'languages' }],
      ['self', { type: 'object', internalId: 'root' }],
      ['__proto__', { type: 'object', value: [['polluted', { type: 'boolean', value: true }]] }],
    ] });
    assert.deepEqual(graph.first, ['en-US']);
    assert.equal(graph.second, graph.first, 'BiDi internal references retain shared values');
    assert.equal(graph.self, graph, 'recursive references resolve without recursive decoding');
    assert.equal(Object.getPrototypeOf(graph), Object.prototype);
    assert.equal({}.polluted, undefined);
    assert.deepEqual(deserializeRemoteValue({ type: 'array', internalId: 'languages' }), [], 'reference IDs are scoped to one result');
  });
  console.log(`fingerprint-reliability-selftest: OK ${count}/${count}`);
})().catch((error) => { console.error(error); process.exitCode = 1; });
