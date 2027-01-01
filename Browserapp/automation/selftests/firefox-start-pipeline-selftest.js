#!/usr/bin/env node
'use strict';

/**
 * E2E selftest for the Firefox launch pipeline (engine/_startFirefox) on
 * linux/x64 with a stub Firefox binary:
 *
 *   stub "firefox" = a Node script that copies a marker file and waits until
 *   killed, so the pipeline's spawn → watch → stop path runs for real, while
 *   probeBrowserBinary/probeFirefoxBinary are stubbed to pass (the stub is not
 *   a real browser).
 *
 * Verifies: user.js written with direct connection, UA and telemetry prefs before spawn,
 * running item shape (engine:'firefox', port:null, connection:null), start
 * progress events, stop() kills the process and releases the profile lock, and
 * startup diagnostics are written on failure.
 */

const { LIVE_PROBE_EXPRESSION } = require('../fingerprint/delivery-probe');
const assert = require('assert');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const net = require('node:net');
const { FirefoxImageFilter } = require('../firefox-image-filter');

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL  ${name}: ${error.message}`);
  }
}
const IS_LINUX = process.platform === 'linux';

// Test the production orchestration with loopback resource fixtures. Browser
// and TLS behavior are covered by the native Firefox gates, not these stubs.
const proxyModule = require('../../proxy-forwarder');
const originalBridge = proxyModule.startAuthenticatedProxy;
const proxyResources = [];
const bridgeConfigs = [];
class ProxyFixture {
  constructor() { proxyResources.push(this); }
  async start() {
    this.server = net.createServer((socket) => socket.destroy());
    await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.port = this.server.address().port;
    this.url = 'http://127.0.0.1:' + this.port;
    return this;
  }
  close() { return this.closing ||= new Promise((resolve) => { this.closed = true; this.server.close(resolve); }); }
}
proxyModule.startAuthenticatedProxy = async (config) => { bridgeConfigs.push(config); return new ProxyFixture().start(); };
const { BrowserEngine } = require('../../engine');
const { writeFirefoxLaunchPreferences } = require('../../engine/launch-preferences');
const { firefoxExtraUserPrefs } = require('../../engine/start-firefox');
const { firefoxLaunchEnvironment } = require('../../engine/firefox-locale');

async function makeEngine(tmp) {
  fs.mkdirSync(path.join(tmp, 'userData'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'userData', 'browser-profiles-v2'), { recursive: true });
  const engine = new BrowserEngine({ getPath: (name) => path.join(tmp, name === 'userData' ? 'userData' : name) }, {});
  return engine;
}

function makeStubFirefox(tmp) {
  const tree = path.join(tmp, 'userData', 'kernels', 'firefox', '141.0');
  const binary = path.join(tree, 'firefox', 'firefox');
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  const markerDir = path.join(tmp, 'markers');
  fs.mkdirSync(markerDir, { recursive: true });
  // One process with no polling subprocesses. Reading user.js proves the
  // pipeline wrote it before spawn. argv: -profile <root> --no-remote <url>
  fs.writeFileSync(binary, [
    '#!/usr/bin/env node',
    'const fs = require("node:fs");',
    'if (process.argv.includes("--version")) { console.log("Mozilla Firefox 141.0"); process.exit(0); }',
    'const root = process.argv[process.argv.indexOf("-profile") + 1];',
    'fs.copyFileSync(require("node:path").join(root, "user.js"), ' + JSON.stringify(path.join(markerDir, 'user.js.copy')) + ');',
    'fs.writeFileSync(' + JSON.stringify(path.join(markerDir, 'args.txt')) + ', process.argv.slice(2).join(" "));',
    'console.error("WebDriver BiDi listening on ws://127.0.0.1:12345");',
    'setInterval(() => {}, 10000);',
    '',
  ].join('\n'), { mode: 0o755 });
  fs.writeFileSync(path.join(tree, 'kernel.json'), JSON.stringify({
    engine: 'firefox', source: 'mozilla', version: '141.0',
  }));
  return { binary, tree, markerDir };
}

(async () => {
  if (!IS_LINUX) {
    console.log('SKIP Firefox pipeline fixture requires Linux');
    process.exitCode = 2;
    return;
  }
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ob-ffstart-'));
  const engine = await makeEngine(tmp);
  engine.ensureExitNetworkForLocale = async () => null;
  engine.prepareProfileProxyForStart = async (profile) => profile;
  // Exercise the production BiDi client and launch barriers without a network socket.
  const originalWebSocket = global.WebSocket;
  const commands = [];
  let reportedVersion = '141.0';
  let rejectPreload = false;
  let stalledPreload;
  let rejectFilter = false;
  const remote = (value) => {
    if (value === null) return { type: 'null' };
    if (Array.isArray(value)) return { type: 'array', value: value.map(remote) };
    if (typeof value === 'object') return { type: 'object', value: Object.entries(value).map(([key, entry]) => [key, remote(entry)]) };
    return { type: typeof value, value };
  };
  global.WebSocket = class extends EventTarget {
    constructor() { super(); this.readyState = 0; queueMicrotask(() => { this.readyState = 1; this.dispatchEvent(new Event('open')); }); }
    close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
    send(text) {
      const command = JSON.parse(text);
      commands.push(command);
      if (stalledPreload && command.method === 'script.addPreloadScript') {
        stalledPreload.resolve(this);
        return;
      }
      if (command.method === 'browser.close') {
        setImmediate(() => engine.running.get('env-900')?.child.kill('SIGTERM'));
      }
      let result = {};
      if (command.method === 'session.new') result = { capabilities: { browserVersion: reportedVersion } };
      if (command.method === 'script.addPreloadScript') result = { script: 'firefox-preload' };
      if (command.method === 'webExtension.install') result = { extension: 'local-workers@openbrowser.local' };
      if (command.method === 'browsingContext.getTree') result = { contexts: [{ context: 'initial', url: 'about:blank' }] };
      if (command.method === 'browsingContext.create') result = { context: 'extra' };
      if (command.method === 'script.evaluate') {
        const fp = engine.running.get('env-900').fingerprint;
        result = { type: 'success', result: command.params.expression.includes(LIVE_PROBE_EXPRESSION)
          ? remote({ platform: fp.platform, userAgent: fp.userAgent, hardwareConcurrency: fp.hardwareConcurrency, languages: fp.languages, timezone: fp.timezone, vendor: '', screenWidth: fp.screen.width, screenHeight: fp.screen.height, devicePixelRatio: fp.screen.devicePixelRatio })
          : { type: 'undefined' } };
      }
      const response = rejectFilter && command.method === 'webExtension.install'
        ? { type: 'error', id: command.id, error: 'unknown error', message: 'test Worker filter rejected' }
        : rejectPreload && command.method === 'script.addPreloadScript'
        ? { type: 'error', id: command.id, error: 'unknown error', message: 'test preload rejected' }
        : { type: 'success', id: command.id, result };
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(response) })));
    }
  };
  const { binary, markerDir } = makeStubFirefox(tmp);

  // probe stubs: the stub is not a real browser.
  engine.kernelManager.probeFirefoxBinary = async () => ({ path: binary, version: '141.0', browser: 'Firefox 141.0' });
  engine.kernelManager.meta.pin = { engine: 'firefox', version: '141.0', source: 'mozilla', path: binary };
  // A profile that must run under Firefox.
  const profile = {
    id: 'env-900',
    name: 'env-900',
    number: 900,
    engine: 'firefox',
    os: 'Windows',
    language: 'en-US',
    networkMode: 'direct',
    proxy: 'Direct',
    advanced: { showInfoPage: false, multiOpen: false, startUrls: 'https://first.test\nhttps://second.test' },
    privacy: { fingerprint: { languages: ['de-DE', 'en-US'] } },
  };
  engine.profiles.set('env-900', profile);

  const events = [];
  const unsubscribe = engine.on((event) => events.push(event));

  try {
    await check('stopping the image filter while its port binds leaves no listener or installation', async () => {
      const filter = new FirefoxImageFilter({ limit: 4096 });
      const calls = [];
      const installation = filter.install({ command: method => { calls.push(method); } }, tmp);
      const stopped = filter.close();
      assert.strictEqual(filter.close(), stopped);
      await Promise.all([stopped, assert.rejects(installation, /已停止/)]);
      assert.strictEqual(filter.server.listening, false);
      assert.deepStrictEqual(calls, []);
      await assert.rejects(filter.install({}, tmp), /已停止/);
      assert.strictEqual(fs.existsSync(path.join(tmp, 'OpenBrowserImagePolicy.xpi')), false);
    });
    await check('failed image setup always closes the local report server', async () => {
      const filter = new FirefoxImageFilter({ limit: 4096 });
      await assert.rejects(filter.install({ async command() { throw Error('fixture command failed'); } }, tmp),
        /fixture command failed/);
      assert.strictEqual(filter.server.listening, false);
      assert.strictEqual(filter.sockets.size, 0);
      assert.strictEqual(filter.installed, false);
    });
    await check('closing during a stalled command promptly ends image installation', async () => {
      const filter = new FirefoxImageFilter({ limit: 4096 });
      const started = Promise.withResolvers();
      const pending = Promise.withResolvers();
      const calls = [];
      const installation = filter.install({ command(method) {
        calls.push(method);
        started.resolve();
        return pending.promise;
      } }, tmp);
      await started.promise;
      await Promise.all([filter.close(), assert.rejects(installation, /已停止/)]);
      pending.resolve({});
      await new Promise(resolve => setImmediate(resolve));
      assert.deepStrictEqual(calls, ['network.setCacheBehavior']);
      assert.strictEqual(filter.server.listening, false);
    });
    async function withImageReports(run) {
      const reports = [], timers = new Set(), errors = [];
      const filter = new FirefoxImageFilter({ limit: 4096, onError: error => errors.push(error) });
      const slow = Promise.withResolvers();
      let onHeaders, onNetworkError, stream;
      const webRequest = {
        onHeadersReceived: { addListener(fn) { onHeaders = fn; } },
        onErrorOccurred: { addListener(fn) { onNetworkError = fn; } },
        filterResponseData(id) {
          if (id === 'missing') throw Error('unavailable');
          stream = {
            closes: 0,
            write() { this.written = true; if (id === 'failed-write') throw Error('write failed'); },
            close() { this.closes++; if (id === 'fatal') throw Error('close failed'); },
          };
          return stream;
        },
      };
      const flush = async () => {
        for (const timer of [...timers]) {
          if (timer.ms < 1000) { timers.delete(timer); timer.fn(); }
        }
        await new Promise(resolve => setImmediate(resolve));
      };
      try {
        await filter.install({ async command(method, params) {
          if (method !== 'webExtension.install') return {};
          const archive = require('../zip-reader').open(await fsp.readFile(params.extensionData.path));
          require('node:vm').runInNewContext(archive.readText('background.js'), {
            browser: { webRequest }, AbortSignal, crypto: require('node:crypto').webcrypto, console: { error() {} },
            setTimeout(fn, ms) { const timer = { fn, ms }; timers.add(timer); return timer; },
            clearTimeout(timer) { timers.delete(timer); },
            async fetch(url, options) {
              const packet = JSON.parse(options.body);
              if (packet.type === 'ready') return fetch(url, options);
              reports.push({ packet, post: (overrides = {}) => fetch(url, {
                ...options, signal: undefined, body: JSON.stringify({ ...packet, ...overrides }),
              }) });
              if (reports.length === 1) await slow.promise;
              return { ok: true };
            },
          });
          return { extension: 'image-policy@openbrowser.local' };
        } }, tmp);
        const open = requestId => onHeaders({ requestId, statusCode: 200 }) || stream;
        await run({ reports, timers, errors, filter, slow, flush, open, onNetworkError });
      } finally {
        slow.resolve();
        await filter.close();
      }
    }
    await check('Firefox image failures stay bounded while the host is slow and old reports cannot restore work', () =>
      withImageReports(async ({ reports, timers, errors, filter, slow, flush, open }) => {
        const normal = open('normal');
        normal.ondata({ data: Uint8Array.of(7, 8).buffer });
        await flush();
        assert.equal(reports[0].packet.active, 1);
        normal.onstop();
        for (let i = 0; i < 1024; i++) assert.ok(open('missing').cancel);
        await flush();
        assert.equal(reports.length, 1, 'a slow report must not spawn one fetch per failed image');
        open('fatal').onstop();
        assert.equal(reports.length, 2, 'a fatal close bypasses a stalled update');
        assert.equal(reports[1].packet.reason, 'response-filter-close');
        slow.resolve();
        await flush();
        await flush();
        assert.equal(reports.length, 3);
        assert.equal(reports[2].packet.reason, 'response-filter-create');
        // Complete a newer request before the old one, including the fatal event.
        for (const i of [2, 1, 0]) assert.ok((await reports[i].post()).ok);
        assert.equal(filter.stats.active, 0);
        assert.equal(filter.stats.buffered, 0);
        assert.equal(filter.stats.blocked, 1024);
        assert.equal(filter.stats.failures, 1025);
        assert.equal(errors.length, 2);
        assert.equal(errors.filter(error => error.fatal).length, 1);
        assert.equal(timers.size, 0);
        const broken = open('failed-write');
        broken.ondata({ data: Uint8Array.of(1).buffer });
        broken.onstop();
        broken.onerror();
        broken.onstop();
        assert.equal(broken.closes, 1, 'a failed write still releases its native response');
        assert.equal(reports[3].packet.reason, 'response-filter-close');
        assert.equal(reports[3].packet.buffered, 0);
        assert.equal(reports[3].packet.active, 0);
        await flush();
        assert.equal(timers.size, 0);
        // An extension background restart begins another sequence. A late
        // sample from the old instance must not mask the new counters.
        const instance = require('node:crypto').randomUUID();
        const counters = { instance, sequence: 1, type: 'ready', active: 0, pendingErrors: 0, buffered: 0, allowed: 0, blocked: 0, failures: 0 };
        assert.ok((await reports[0].post(counters)).ok);
        assert.equal(filter.stats.failures, 0);
        assert.ok((await reports[0].post({ ...counters, type: 'stats', sequence: 2, allowed: 2 })).ok);
        assert.ok((await reports[0].post({ sequence: 99 })).ok);
        assert.equal(filter.stats.active, 0);
        assert.equal(filter.stats.allowed, 2);
      }));
    await check('Firefox separates aborted image streams from failed transfers in either notification order', () =>
      withImageReports(async ({ reports, timers, slow, flush, open, onNetworkError }) => {
        slow.resolve();
        // When a tab disappears during headers, Gecko can drop the
        // stream silently or deliver its error before the network event.
        const abort = requestId => onNetworkError({ requestId, error: 'NS_BINDING_ABORTED' });
        const retired = open('no-delivery');
        retired.status = 'uninitialized';
        const partial = open('partial');
        partial.ondata({ data: Uint8Array.of(2, 3).buffer });
        abort('partial');
        abort('partial');
        partial.onstop();
        partial.onerror();
        assert.ok(!partial.written && partial.closes === 1, 'retire the cancelled response without writing data');
        const invalid = requestId => {
          const stream = open(requestId);
          stream.error = 'Invalid request ID';
          stream.onerror();
        };
        invalid('early-error');
        await flush();
        assert.equal(reports.at(-1).packet.active, 1, 'unrelated response is still tracked');
        assert.equal(reports.at(-1).packet.buffered, 0);
        assert.equal(reports.at(-1).packet.pendingErrors, 1);
        abort('early-error');
        abort('no-delivery');
        retired.ondata({ data: Uint8Array.of(4).buffer });
        retired.onstop();
        assert.ok(!retired.closes && !retired.written, 'a stream that never started cannot be closed');
        await flush();
        assert.equal(reports.at(-1).packet.active, 0);
        assert.equal(reports.at(-1).packet.pendingErrors, 0);
        assert.equal(reports.at(-1).packet.failures, 0, 'network aborts are not filter failures');
        assert.equal(timers.size, 0, 'no image or error timers after a confirmed abort');
        const genuine = open('genuine-error');
        onNetworkError({ requestId: 'genuine-error', error: 'NS_ERROR_NET_RESET' });
        genuine.onerror();
        await flush();
        assert.equal(reports.at(-1).packet.failures, 1);
        assert.equal(reports.at(-1).packet.reason, 'response-filter-network-error');
        invalid('no-network-confirmation');
        await flush();
        assert.equal(reports.at(-1).packet.active, 0);
        assert.equal(timers.size, 1);
        for (const timer of [...timers]) {
          assert.ok(timer.ms <= 2000);
          timers.delete(timer);
          timer.fn();
        }
        await flush();
        assert.equal(reports.at(-1).packet.failures, 2);
        assert.equal(reports.at(-1).packet.reason, 'response-filter-network-error');
        assert.equal(timers.size, 0);
        // Large bursts cannot build an unbounded list of error timers.
        for (let i = 0; i < 1024; i++) invalid('burst-' + i);
        await flush();
        assert.equal(reports.at(-1).packet.pendingErrors, 512);
        assert.equal(reports.at(-1).packet.failures, 514);
        for (let i = 0; i < 1024; i++) abort('burst-' + i);
        await flush();
        assert.equal(reports.at(-1).packet.pendingErrors, 0);
        assert.equal(timers.size, 0);
      }));
    await check('Firefox image diagnostics cannot throw into the HTTP server', async () => {
      const filter = new FirefoxImageFilter({ limit: 2048, onError() { throw Error('diagnostic observer failed'); } });
      try {
        filter.port = 1234;
        const request = require('node:stream').Readable.from([Buffer.from(JSON.stringify({
          type: 'error', reason: 'response-filter-create', limit: 2048,
          instance: require('node:crypto').randomUUID(), sequence: 1,
          active: 0, pendingErrors: 0, buffered: 0, allowed: 0, blocked: 1, failures: 1,
        }))]);
        request.method = 'POST';
        request.url = '/report/' + filter.nonce;
        request.headers = { host: '127.0.0.1:1234', 'content-type': 'application/json' };
        let status;
        await filter.handle(request, { writeHead(code) { status = code; }, end() {} });
        assert.equal(status, 204);
        assert.equal(filter.stats.failures, 1);
      } finally { await filter.close(); }
    });
    await check('Firefox regional formats are isolated per launch, including under LC_ALL', async () => {
      const source = Object.freeze({ LANG: 'en_US.utf8', LC_ALL: 'C.UTF-8', LC_TIME: 'C', LC_NUMERIC: 'C', TZ: 'UTC' });
      const options = { platform: 'linux', source, listLocales: async () => ['fr_CA.utf8', 'de_DE.UTF-8'] };
      const [fr, de] = await Promise.all(['fr-CA', 'de-DE'].map(tag =>
        firefoxLaunchEnvironment({}, { languages: [tag], timezone: 'America/New_York' }, options)));
      assert.strictEqual(fr.useRegionalPrefs, true);
      assert.strictEqual(de.useRegionalPrefs, true);
      assert.strictEqual(fr.env.LC_TIME, 'fr_CA.utf8');
      assert.strictEqual(de.env.LC_TIME, 'de_DE.UTF-8');
      assert.strictEqual(fr.env.TZ, 'America/New_York');
      assert.strictEqual(fr.env.LANG, source.LANG);
      assert.ok(!Object.hasOwn(fr.env, 'LC_ALL'));
      for (const key of ['LC_CTYPE', 'LC_NUMERIC', 'LC_MESSAGES']) assert.strictEqual(fr.env[key], source.LC_ALL);
      const minimal = await firefoxLaunchEnvironment({}, { languages: ['de-DE'] }, {
        ...options, source: { LC_NUMERIC: 'C' },
      });
      assert.deepStrictEqual(minimal.env, { LC_TIME: 'de_DE.UTF-8', LC_NUMERIC: 'C' });
      assert.strictEqual(new Map(firefoxExtraUserPrefs({}, null, fr.useRegionalPrefs))
        .get('intl.regional_prefs.use_os_locales'), true);
    });
    await check('Firefox preserves the host locale on opt-out, uninstalled and unsupported locales', async () => {
      const source = Object.freeze({ LC_ALL: 'C', LC_TIME: 'C' });
      let calls = 0;
      const listLocales = async () => { calls++; return ['fr_CA.iso88591', 'de_DE.utf8']; };
      for (const [platform, languageMode, tag] of [
        ['linux', 'system', 'de-DE'], ['linux', 'real', 'de-DE'], ['linux', 'profile', 'fr-CA'],
        ['linux', 'profile', 'zh-Hant-TW'], ['linux', 'profile', 'de'],
        ['darwin', 'profile', 'de-DE'], ['win32', 'profile', 'de-DE'],
      ]) {
        const launch = await firefoxLaunchEnvironment({ privacy: { languageMode } },
          { languages: [tag], timezone: 'Europe/Berlin' }, { platform, source, listLocales });
        assert.deepStrictEqual(launch.env, platform === 'win32' ? source : { ...source, TZ: 'Europe/Berlin' });
        assert.strictEqual(launch.useRegionalPrefs, undefined);
      }
      assert.strictEqual(calls, 1);
    });
    await check('restoring Firefox defaults clears only the released preferences', async () => {
      const root = path.join(tmp, 'firefox-prefs-restore');
      await fsp.mkdir(root);
      const filename = path.join(root, 'prefs.js');
      const unchanged = '// native preferences\r\nuser_pref("permissions.default.camera.example", 1);\r\n'
        + 'user_pref("browser.startup.custom", "a; b");\r\nuser_pref("media.block-autoplay-until-user-interaction", true);\r\n';
      await fsp.writeFile(filename, unchanged + '  user_pref("dom.maxHardwareConcurrency", 2);\r\n'
        + 'user_pref("intl.regional_prefs.use_os_locales", true);\r\n'
        + 'user_pref("permissions.default.desktop-notification", 2);\r\nuser_pref("permissions.default.camera", 2);\r\n'
        + 'user_pref("permissions.default.microphone", 2);\r\nuser_pref("font.minimum-size.x-western", 30);');
      const next = { privacy: { media: 'real', fontMode: 'default' }, advanced: { blockVideo: true, blockNotifications: false } };
      const native = { platform: 'Linux x86_64', webrtc: 'real', hardwareConcurrency: null };
      await writeFirefoxLaunchPreferences(root, { extraPrefs: firefoxExtraUserPrefs(next, native) });
      assert.strictEqual(await fsp.readFile(filename, 'utf8'), unchanged);
      const startup = await fsp.readFile(path.join(root, 'user.js'), 'utf8');
      assert.match(startup, /user_pref\("media\.block-autoplay-until-user-interaction", true\);/);
      assert.ok(!startup.includes('undefined'));
      await writeFirefoxLaunchPreferences(root, { extraPrefs: firefoxExtraUserPrefs({ ...next, advanced: {} }, native) });
      assert.strictEqual(await fsp.readFile(filename, 'utf8'), unchanged.replace(/user_pref\("media\..*\);\r\n/, ''));
    });
    await check('invalid fingerprint leaves existing browser data intact', async () => {
      const root = engine.profileRoot(profile.id);
      const cookies = path.join(root, 'cookies.sqlite');
      const invalid = { ...profile, userAgent: 'Mozilla/5.0 Gecko/20100101 Firefox/100.0',
        advanced: { ...profile.advanced, clearCookiesOnStart: true, saveCookies: false } };
      await fsp.mkdir(root, { recursive: true });
      await fsp.writeFile(cookies, 'existing cookies');
      await engine.syncProfiles([invalid]);
      try {
        await assert.rejects(engine.start(invalid), { code: 'FINGERPRINT_CONFIG_INVALID' });
        assert.equal(await fsp.readFile(cookies, 'utf8'), 'existing cookies');
        assert.equal(engine.running.has(profile.id), false);
      } finally {
        await fsp.rm(cookies, { force: true });
        await engine.syncProfiles([profile]);
      }
    });
    await check('mismatched Firefox runtime version blocks preload and startup navigation', async () => {
      const before = commands.length;
      reportedVersion = '140.0';
      try {
        await assert.rejects(engine.start(profile), { code: 'KERNEL_VERSION_MISMATCH' });
        assert.equal(engine.running.has(profile.id), false);
        assert.equal(commands.slice(before).some(command => ['script.addPreloadScript', 'browsingContext.navigate'].includes(command.method)), false);
      } finally {
        reportedVersion = '141.0';
      }
    });
    const started = await engine.start(profile);
    await check('start() launches via the firefox pipeline', () => {
      assert.strictEqual(started.running, true);
      assert.strictEqual(started.engine, 'firefox');
      assert.strictEqual(started.port, null);
      assert.ok(started.pid > 0);
    });

    const item = engine.running.get('env-900');
    await check('running item shape for firefox', () => {
      assert.strictEqual(item.engine, 'firefox');
      assert.strictEqual(item.cdpConnection, null);
      assert.strictEqual(item.port, null);
      assert.strictEqual(item.browser.engine, 'firefox');
      assert.ok(item.bidiConnection);
      assert.strictEqual(started.capabilities.fingerprintDelivery, true);
      assert.strictEqual(started.capabilities.workerFingerprintDelivery, 'browser-response-filter');
      assert.strictEqual(started.capabilities.externalHttpsTransport, 'native');
      assert.strictEqual(started.capabilities.localWorkerResponseFilter, true);
      assert.equal(item.proxyForwarder, null, 'direct mode uses the Firefox network stack');
      assert.match(item.fingerprint.userAgent, /Firefox\/141\.0$/);
    });

    await check('user.js written before spawn with direct connection, UA and telemetry prefs', () => {
      const copied = fs.readFileSync(path.join(markerDir, 'user.js.copy'), 'utf8');
      assert.ok(copied.includes('user_pref("network.proxy.type", 1);'), 'direct mode uses empty manual endpoints');
      assert.ok(copied.includes('user_pref("network.proxy.ssl", "");'), 'do not inherit a previous launch proxy');
      assert.ok(copied.includes('user_pref("general.useragent.override",'), 'UA override');
      assert.ok(copied.includes('user_pref("intl.accept_languages", "de-DE,en-US");'), 'native language list');
      assert.ok(copied.includes('user_pref("intl.locale.requested", "de-DE");'), 'native locale follows the resolved list');
      assert.ok(copied.includes('user_pref("dom.maxHardwareConcurrency", ' + item.fingerprint.hardwareConcurrency + ');'), 'native CPU cap');
      assert.ok(copied.includes('user_pref("app.update.enabled", false);'), 'no self-update');
      assert.ok(copied.includes('user_pref("toolkit.telemetry.enabled", false);'), 'no telemetry');
    });

    await check('launch args used -profile and --no-remote', () => {
      const args = fs.readFileSync(path.join(markerDir, 'args.txt'), 'utf8');
      assert.ok(args.includes('--no-remote'));
      assert.ok(args.includes('--remote-debugging-port=0'));
      assert.ok(!args.includes('https://'), 'startup URLs must not bypass preload');
    });
    await check('BiDi registers and verifies before both startup URLs navigate', () => {
      const installed = commands.findIndex((command) => command.method === 'webExtension.install');
      const registered = commands.findIndex((command) => command.method === 'script.addPreloadScript');
      const navigated = commands.findIndex((command) => command.method === 'browsingContext.navigate');
      assert.ok(installed >= 0 && registered > installed && navigated > registered);
      assert.equal(commands.filter(command => command.method === 'browsingContext.navigate' && command.params.url !== 'about:blank').length, 2);
    });

    await check('progress events were emitted', () => {
      const progress = events.filter((e) => e.type === 'profile-start-progress' && e.id === 'env-900');
      assert.ok(progress.some((e) => e.phase === 'ready' && e.percent === 100));
    });

    const stopped = await engine.stop('env-900');
    await check('stop() kills the firefox process and clears running', async () => {
      assert.strictEqual(stopped.running, false);
      assert.strictEqual(engine.running.has('env-900'), false);
      // process really gone
      await new Promise((r) => setTimeout(r, 300));
      let alive = false;
      try { process.kill(stopped.pid, 0); alive = true; } catch (_) {}
      assert.strictEqual(alive, false, 'stub firefox must be dead after stop');
      assert.ok(commands.some((command) => command.method === 'browser.close'), 'Firefox stop uses native BiDi close');
    });
    await check('status event emitted after stop', () => {
      assert.ok(events.some((e) => e.type === 'status' && e.id === 'env-900' && e.running === false));
    });
    await check('stopping during a pending preload closes BiDi and releases startup without navigation', async () => {
      stalledPreload = Promise.withResolvers();
      const before = commands.length;
      const starting = engine.start({ ...engine.profiles.get(profile.id) });
      const rejected = assert.rejects(starting, { code: 'BROWSER_START_CANCELLED' });
      try {
        const socket = await Promise.race([stalledPreload.promise, starting.then(() => assert.fail('preload did not stall'))]);
        const stopping = engine.stop(profile.id);
        assert.equal(socket.readyState, 3, 'stop must close the in-flight socket before its timeout');
        const [, result] = await Promise.all([rejected, stopping]);
        assert.equal(result.running, false);
        assert.equal(engine.running.has(profile.id), false);
        assert.equal(engine.starting.has(profile.id), false);
        assert.ok(!commands.slice(before).some(command => command.method === 'browsingContext.navigate'));
      } finally { stalledPreload = undefined; }
    });
    await check('a missing required upstream proxy blocks launch', async () => {
      const before = proxyResources.length;
      await assert.rejects(engine.start({ ...engine.profiles.get(profile.id), networkMode: 'proxy', proxy: 'Direct' }), { code: 'proxy-required' });
      assert.equal(proxyResources.length, before, 'invalid route rejected before bridge allocation');
      assert.equal(engine.running.has(profile.id), false);
    });
    for (const proxy of ['http://proxy.test:8080', 'https://proxy.test:8443', 'http://user:pass@proxy.test:8080', 'socks5://user:pass@proxy.test:1080']) {
      await check('upstream route retained: ' + new URL(proxy).protocol, async () => {
        const before = bridgeConfigs.length;
        const candidate = { ...engine.profiles.get(profile.id), networkMode: 'proxy', proxy };
        await engine.start(candidate);
        const current = engine.running.get(profile.id);
        assert.equal(bridgeConfigs.length, before + 1, 'every configured proxy must create a bridge');
        assert.equal(bridgeConfigs.at(-1).host, 'proxy.test');
        const prefs = fs.readFileSync(path.join(markerDir, 'user.js.copy'), 'utf8');
        assert.ok(prefs.includes('user_pref("network.proxy.type", 1);'));
        assert.ok(prefs.includes('user_pref("network.proxy.ssl_port", ' + current.proxyForwarder.port + ');'));
        assert.doesNotMatch(prefs, /proxy\.test|user:pass/);
        await engine.stop(profile.id);
        assert.equal(current.proxyForwarder.closed, true);
      });
    }
    await check('failed Worker filter blocks navigation and closes the explicit proxy bridge', async () => {
      rejectFilter = true;
      try {
        const before = commands.filter(command => command.method === 'browsingContext.navigate').length;
        const candidate = { ...engine.profiles.get(profile.id), networkMode: 'proxy', proxy: 'http://proxy.test:8080' };
        await assert.rejects(engine.start(candidate), /test Worker filter rejected/);
        assert.equal(commands.filter(command => command.method === 'browsingContext.navigate').length, before);
        assert.equal(engine.running.has(profile.id), false);
        assert.ok(proxyResources.every(resource => resource.closed));
      } finally { rejectFilter = false; }
    });
    rejectPreload = true;
    const beforeFailure = commands.filter((command) => command.method === 'browsingContext.navigate').length;
    await assert.rejects(engine.start({ ...engine.profiles.get(profile.id) }), /test preload rejected/);
    await check('failed Firefox preload closes the browser without target navigation', () => {
      assert.equal(engine.running.has(profile.id), false);
      assert.equal(commands.filter((command) => command.method === 'browsingContext.navigate').length, beforeFailure);
      assert.ok(proxyResources.every((resource) => resource.closed), 'failed preload releases proxy resources');
    });
  } catch (error) {
    failed += 1;
    console.error('FAIL  pipeline crashed: ' + (error && error.stack || error));
  } finally {
    unsubscribe();
    await engine.stopAll().catch(() => {});
    global.WebSocket = originalWebSocket;
    proxyModule.startAuthenticatedProxy = originalBridge;
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }

  console.log(`\nfirefox-start-pipeline-selftest: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
