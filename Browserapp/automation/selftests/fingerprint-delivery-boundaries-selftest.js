'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const cdp = require('../../cdp');
const { FrameLoads } = require('../../network/cdp-operation');
const runtime = require('../../engine/runtime-settings');
const injection = require('../../engine/fingerprint-injection');
const lifecycle = require('../../engine/lifecycle-cleanup');
const startPage = require('../../engine/start-page');
const { waitForLaunchProbe } = require('../../engine/launch-preparation');
const { reconcileOnConnection } = require('../../engine/extension-pipe');
const { importProfileCookies } = require('../../engine/profile-store-api');
const { sanitizeProfile } = require('../../engine/profile-sanitizer');
const { buildFingerprint } = require('../fingerprint');
const { RequestHeaderRewriter, evaluateFingerprintDelivery, normalizePlatformFamily, detectUaPlatform, normalizeTimezone } = require('../request-header-rewriter');
const { PersistentConnection } = require('../../network/cdp-connection');
const { ImageSizeFilter } = require('../image-size-filter');
const { CssFontResponseRewriter } = require('../css-font-response-rewrite');
const { LIVE_PROBE_EXPRESSION } = require('../fingerprint-debug-log');
const { BidiConnection } = require('../../network/bidi-connection');

const profile = sanitizeProfile({ id: 'delivery-boundaries', name: 'delivery-boundaries', os: 'Windows', privacy: { fontListMode: 'real', timezoneMode: 'custom', timezone: 'Asia/Shanghai' } });
const fp = buildFingerprint(profile);
const liveFor = () => ({
  userAgent: fp.userAgent, platform: fp.platform, vendor: fp.vendor,
  languages: fp.languages, timezone: fp.timezone, hardwareConcurrency: fp.hardwareConcurrency,
  deviceMemory: fp.deviceMemory, screenWidth: fp.screen.width, screenHeight: fp.screen.height,
  devicePixelRatio: fp.screen.devicePixelRatio, webglVendor: fp.webgl.vendor,
  webglRenderer: fp.webgl.renderer, webglUnmasked: true,
});
const paused = (sessionId = 's1', headers = {}, extra = {}) => ({
  method: 'Fetch.requestPaused', sessionId,
  params: { requestId: 'same-id', request: { url: 'https://example.test/', headers, ...extra } },
});
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };
const turn = () => new Promise((resolve) => setImmediate(resolve));
let count = 0;
async function test(name, fn) { await fn(); console.log('PASS ' + name); count += 1; }

async function workerHarness(type, behavior = {}) {
  const saved = { connect: cdp.connect, browserSocket: cdp.browserSocket, targets: cdp.targets };
  const commands = [];
  let onEvent;
  const item = { port: 12345, profile: behavior.profile || profile, fingerprint: fp };
  const engine = {
    emit() {}, networkInfo: new Map(),
    applyFingerprintToSession: async () => {},
    handleBrowserGone: async () => { engine.stopped = true; },
  };
  const targetInfo = { targetId: 'target', type, url: 'https://example.test/worker.js' };
  const event = { method: 'Target.attachedToTarget', params: { sessionId: 'worker-session', targetInfo, waitingForDebugger: true } };
  const connection = {
    close() { behavior.close?.(); },
    async command(method, params, options = {}) {
      commands.push({ method, params, options });
      if (method === 'Target.getTargets') {
        if (behavior.getTargets) return behavior.getTargets();
        if (behavior.discoveryFailure) throw new Error('target discovery failed');
        return { targetInfos: [targetInfo] };
      }
      if (method === 'Target.setAutoAttach' && !options.sessionId) {
        if (behavior.onAutoAttach) behavior.onAutoAttach();
        else queueMicrotask(() => onEvent(event, connection));
      }
      if (method === 'Fetch.enable' && behavior.fetch) return behavior.fetch(item);
      if (method === 'Runtime.evaluate' && behavior.evaluate) return behavior.evaluate(params);
      if (method === 'Target.closeTarget') return { success: behavior.canClose !== false };
      return {};
    },
  };
  cdp.browserSocket = async () => 'ws://127.0.0.1:12345/devtools/browser/test';
  cdp.targets = async () => { behavior.onFallback?.(); throw new Error('target fallback failed'); };
  cdp.connect = async (_url, options) => { onEvent = options.onEvent; return connection; };
  const startup = injection.startWorkerFingerprintInjection.call(engine, item, fp, { signal: behavior.signal });
  startup.catch(() => {});
  return { item, engine, commands, startup, dispatch: (event) => onEvent(event, connection), duplicate: () => onEvent(event, connection), cleanup() { Object.assign(cdp, saved); item.workerFingerprintConnection?.close(); } };
}

async function startupHarness(fault) {
  // Exercise the actual startup routine with process/protocol boundaries replaced.
  // No executable is launched and exit-network discovery never leaves this fixture.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-start-boundary-'));
  const child = Object.assign(new EventEmitter(), { pid: 999999, exitCode: null, stdout: new EventEmitter(), stderr: new EventEmitter() });
  child.stdout.setEncoding = child.stderr.setEncoding = () => {};
  child.kill = () => { child.killed = true; };
  let spawns = 0, persistCalls = 0;
  const abortController = new AbortController();
  const cancelled = Object.assign(new Error('fixture startup cancelled'), { code: 'BROWSER_START_CANCELLED' });
  const cancelledCommand = {
    'cancel-version': 'Browser.getVersion', 'cancel-cookie': 'Storage.setCookies', 'cancel-extension': 'Extensions.loadUnpacked',
  }[fault];
  const commandReply = deferred();
  const commands = [];
  let fallbackReply;
  let closed = false;
  const connection = {
    close() { closed = true; },
    async command(method, _params, _timeout, { signal } = {}) {
      commands.push(method);
      if (method === cancelledCommand) {
        setImmediate(() => abortController.abort(cancelled));
        // Make a missed cancellation fail the test instead of hanging it.
        fallbackReply = setTimeout(() => commandReply.resolve({ id: 'late' }), 1000);
        assert.equal(signal, abortController.signal);
        return waitForLaunchProbe(commandReply.promise, signal);
      }
      if (method === 'Browser.getVersion') {
        return { product: fault === 'runtime-version' ? 'Chrome/150.0.0.0' : 'Chrome/149.0.0.0' };
      }
      assert.equal(method, 'Extensions.getExtensions');
      return { extensions: [] };
    },
  };
  const actualRequire = Module.createRequire(require.resolve('../../engine/start'));
  let spawnConfig, deliveredFingerprint;
  const replacements = {
    child_process: { spawn: (_binary, args, options) => { spawns += 1; spawnConfig = { args, options }; return child; } },
    '../automation/browser-kernel': { ensureKernelReadyForLaunch: async () => {} },
    '../automation/env-icon': { normalizeEnvNumber: () => '1', prepareMarkerExtension: async () => null },
    '../automation/isolation': { validateProfileRootSecure: async () => ({ ok: true }), acquireProfileLock: async () => ({}), updateProfileLock: async () => ({}) },
    './extension-pipe': { browserConnection: () => connection, reconcileOnConnection },
    './resource-gate': { assertResourceGateForLaunch: async () => {} },
    './startup-session': { openVerifiedStartupTabs: async (engine) => { engine.navigations += 1; } },
  };
  const filename = require.resolve('../../engine/start');
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.require = (name) => replacements[name] || actualRequire(name);
  compiled._compile(fs.readFileSync(filename, 'utf8'), filename);
  const p = sanitizeProfile({ ...profile, advanced: { showInfoPage: false } });
  if (fault === 'cancel-cookie') p.cookies = '[{"name":"fixture","value":"1","url":"https://example.test"}]';
  if (!fault) p.privacy.customArgs = '--time-zone-for-testing=Asia/Tokyo --time-zone-for-testing=Europe/Paris';
  if (fault === 'config') { p.os = 'Linux'; p.userAgent = fp.userAgent; }
  if (fault === 'url-config') p.advanced.allowUrls = '*';
  const engine = {
    profiles: new Map(), running: new Map(), extensions: new Map(), networkInfo: new Map(),
    starting: new Map([[p.id, { abortController }]]), events: [],
    app: { getPath: () => root }, navigations: 0, watches: 0, attempts: 0,
    sanitizeProfile, resolveStoredProxyProfile: (value) => value, prepareProfileProxyForStart: async (value) => value,
    assertStartGenerationActive() {}, assertProxyConcurrencyAvailable() {}, emit(event) { this.events.push(event); }, emitStartProgress() {},
    profileRoot: () => root, applyResolvedLocale: (value) => value,
    ensureExitNetworkForLocale: async () => null, persist: async () => {
      persistCalls += 1;if (fault === 'seed' && persistCalls === 2) throw new Error('fixture seed disk failure');
    }, assignedExtensions: () => fault === 'cancel-extension' ? [{ id: 'fixture-extension', path: root }] : [],
    kernelStatus: () => ({ installed: true }), chooseBrowser: () => ({ name: 'fixture', path: '/fixture/chromium', version: '149.0.0.0' }),
    prepareProfileFilesForStart: async () => {}, resolveStartupUrls: () => ['https://example.test/'], proxyConfig: () => null,
    waitForDevToolsEndpoint: async () => ({ port: 12345, webSocketUrl: 'ws://127.0.0.1:12345/devtools/browser/fixture' }),
    startNativeProfileMarker: () => null, suppressStartupExtensionPages: async () => {},
    importProfileCookies,
    applyRuntimeSettings: async (_port, _profile, candidate, { signal }) => {
      assert.equal(signal, abortController.signal);
      engine.attempts += 1;
      if (fault === 'cancel-pre') {
        abortController.abort(cancelled);
        signal.throwIfAborted();
      }
      if (fault === 'inject') throw new Error('fixture inject failed');
      if (fault === 'registration') throw Object.assign(new Error('fixture registration unconfirmed'), { code: 'FINGERPRINT_REGISTRATION_UNCONFIRMED' });
      deliveredFingerprint = candidate;
      return candidate;
    },
    startWorkerFingerprintInjection: async () => {},
    verifyStartupFingerprintDelivery: async (_item, _profile, _fp, { signal }) => {
      assert.equal(signal, abortController.signal);
      if (fault === 'cancel-probe') {
        abortController.abort(cancelled);
        signal.throwIfAborted();
      }
      if (fault === 'probe') throw new Error('fixture probe failed');
      return fault === 'verify' ? { ok: false, mismatches: [{ message: 'fixture mismatch' }] } : { ok: true };
    },
    ensureStartPageFingerprint: async (_item, _profile, _fp, { signal }) => {
      assert.equal(signal, abortController.signal);
      if (fault === 'cancel-post') {
        abortController.abort(cancelled);
        signal.throwIfAborted();
      }
    },
    cleanupStartupResources: async resources => {
      engine.startupCleanups = (engine.startupCleanups || 0) + 1;
      resources.connection?.close();
      return {};
    },
    publicRunning: () => ({ running: engine.running.has(p.id) }), startRunningWatch: () => { engine.watches += 1; },
    async handleBrowserGone(id, item, _reason, options) {
      assert.equal(options.kill, true);
      engine.cleanupOptions = options;
      item.stopping = true; child.kill(); engine.running.delete(id);
    },
  };
  try {
    if (fault === 'seed') {
      await assert.rejects(compiled.exports._start.call(engine, p), { code: 'FINGERPRINT_SEED_PERSIST_FAILED' });
      assert.equal(spawns, 0);assert.equal(engine.navigations, 0);assert.equal(engine.startupCleanups, 1);
    } else if (fault === 'runtime-version') {
      await assert.rejects(compiled.exports._start.call(engine, p), { code: 'KERNEL_VERSION_MISMATCH' });
      assert.equal(spawns, 1); assert.equal(engine.navigations, 0); assert.equal(engine.attempts, 0);
      assert.equal(engine.startupCleanups, 1);
    } else if (fault === 'config' || fault === 'url-config') {
      await assert.rejects(compiled.exports._start.call(engine, p), fault === 'config' ? /指纹配置不一致/ : /无效网站规则/);
      assert.equal(spawns, 0); assert.equal(engine.navigations, 0); assert.equal(engine.running.size, 0);
      assert.equal(engine.startupCleanups || 0, fault === 'config' ? 1 : 0);
    } else if (cancelledCommand) {
      await assert.rejects(compiled.exports._start.call(engine, p), error => error === cancelled);
      assert.equal(engine.startupCleanups, 1);
      assert.equal(closed, true);
      assert.equal(engine.running.size, 0);
      assert.equal(engine.navigations, 0);
      assert.equal(engine.attempts, 0);
      commandReply.resolve({ id: 'late' });
      await turn();
      const expected = ['Browser.getVersion'];
      if (fault === 'cancel-cookie') expected.push('Storage.setCookies');
      if (fault === 'cancel-extension') expected.push('Extensions.getExtensions', cancelledCommand);
      assert.deepEqual(commands, expected);
      assert.deepEqual(engine.events.filter(event => event.type === 'sync-error' || event.type === 'profile-extension-warning'), []);
    } else if (fault) {
      await assert.rejects(compiled.exports._start.call(engine, p), /fixture/);
      assert.equal(engine.navigations, fault === 'cancel-post' ? 1 : 0); assert.equal(child.killed, true);
      assert.equal(engine.running.size, 0); assert.equal(engine.watches, 0);
      if (fault === 'inject') assert.equal(engine.attempts, 3);
      if (fault === 'registration') assert.equal(engine.attempts, 1);
      if (fault.startsWith('cancel-')) {
        assert.equal(engine.cleanupOptions?.expected, true);
        assert.ok(engine.events.some(event => event.errorCode === 'BROWSER_START_CANCELLED'));
        assert.ok(!engine.events.some(event => event.type === 'fingerprint-verification-failed'));
        assert.ok(!engine.events.some(event => event.type === 'fingerprint-injection-failed'));
      }
    } else {
      assert.equal((await compiled.exports._start.call(engine, p)).running, true);
      assert.equal(engine.navigations, 1); assert.equal(engine.watches, 1);
      assert.deepEqual(spawnConfig.args.filter(arg => arg.startsWith('--time-zone-for-testing=')), ['--time-zone-for-testing=Europe/Paris']);
      if (process.platform !== 'win32') assert.equal(spawnConfig.options.env.TZ, 'Europe/Paris');
      assert.equal(deliveredFingerprint.timezone, 'Europe/Paris');
      assert.equal(deliveredFingerprint.dynamicConfig.timezone, 'Europe/Paris');
    }
  } finally {
    clearTimeout(fallbackReply);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

(async () => {
  await test('duplicate pauses share one sanitized continuation; session IDs stay independent', async () => {
    const gate = deferred(); const commands = [];
    const connection = { command(method, params) { commands.push({ method, params }); return gate.promise; } };
    const rewriter = new RequestHeaderRewriter({ profile, fingerprint: fp });
    const first = rewriter.handleEvent(paused(), connection);
    assert.equal(rewriter.handleEvent(paused(), connection), first);
    const other = rewriter.handleEvent(paused('s2'), connection);
    await turn();
    assert.equal(commands.length, 2);
    assert.equal(rewriter.inFlight.size, 2);
    assert.ok(commands.every((call) => call.params.headers.some((header) => header.name === 'User-Agent' && header.value === fp.userAgent)));
    gate.resolve({}); await Promise.all([first, other]);
    assert.equal(rewriter.inFlight.size, 0);
  });
  await test('late header cleanup never drops a replacement with the same request id', async () => {
    const rewriter = new RequestHeaderRewriter({ profile, fingerprint: fp });
    const connection = new PersistentConnection('ws://test', { socket: { send() {}, close() {} } });
    try {
      const first = rewriter.handleEvent(paused(), connection);
      rewriter.cleanupSession('s1');
      const second = rewriter.handleEvent(paused(), connection);
      await first;
      assert.equal(connection.pending.size, 1);
      assert.equal(rewriter.handleEvent(paused(), connection), second);
      assert.equal(rewriter.inFlightBySession.get('s1').size, 1);
      rewriter.destroy();
      await second;
      assert.equal(connection.pending.size, 0);
    } finally { rewriter.destroy(); connection.close(); }
  });
  await test('failed loads cancel Fetch work but still dispose a late image handle in its own session', async () => {
    const calls = [];
    const connection = new PersistentConnection('ws://test', { socket: {
      send(payload) { calls.push(JSON.parse(payload)); }, close() {},
    } });
    const failed = { method: 'Network.loadingFailed', sessionId: 'page', params: { requestId: 'load', type: 'Document' } };
    const make = (sessionId, resourceType, response) => ({
      ...paused(), sessionId, params: { ...paused().params, requestId: 'fetch-' + resourceType, networkId: 'load', resourceType,
        ...(response ? { responseStatusCode: 200 } : {}) },
    });
    const headers = new RequestHeaderRewriter({ profile, fingerprint: fp });
    const css = new CssFontResponseRewriter();
    const filter = new ImageSizeFilter({ limit: 16 });
    const owners = [headers, css, filter];
    try {
      const pending = [
        headers.handleEvent(make(undefined, 'Document', false), connection),
        headers.handleEvent(make(undefined, 'Script', false), connection),
        headers.handleEvent(make('another', 'Document', false), connection),
        css.handleEvent(make('page', 'Document', true), connection),
        filter.handlePaused(make('images', 'Image', true), connection),
      ];
      await turn();
      for (const owner of owners) owner.cleanupFailedRequest({ ...failed, params: { requestId: 'other' } });
      assert.equal(connection.pending.size, 5);
      for (const owner of owners) owner.cleanupFailedRequest(failed);
      assert.equal(connection.pending.size, 3);
      assert.equal(headers.operations.size, 2);
      assert.equal(css.operations.size, 0);
      filter.cleanupFailedRequest({ ...failed, sessionId: 'images', params: { requestId: 'load', type: 'Image' } });
      assert.equal(filter.queue.size + filter.operations.size, 0);
      const open = calls.find(c => c.method === 'Fetch.takeResponseBodyAsStream');
      const reply = (id, result) => connection.handleMessage({ data: JSON.stringify({ id, result, sessionId: 'images' }) });
      reply(open.id, { stream: 'delayed' });
      await turn();
      assert.deepEqual(calls.slice(5).map(c => [c.sessionId, c.method, c.params]), [
        ['images', 'IO.close', { handle: 'delayed' }],
      ], 'the failed request owns no reads or retries, only stream disposal');
      reply(calls[5].id, {});
      await turn();
      assert.equal(filter.reading, 0);
      assert.equal(connection.pending.size, 2);
      for (const owner of owners) owner.destroy();
      await Promise.all(pending);
      assert.equal(connection.pending.size, 0);
      assert.equal(calls.length, 6, 'no retries on cancelled requests');
    } finally { for (const owner of owners) owner.destroy(); connection.close(); }
  });
  await test('cancelled image opens can yield capacity to a live tab without unbounded handoffs', async () => {
    // The full limit leaves exactly one decoded body slot.
    const filter = new ImageSizeFilter({ limit: 8 * 1024 * 1024 });
    const calls = [], opens = new Map(), closed = [], reads = [];
    const connection = { command(method, params, { sessionId }) {
      const id = params.requestId || params.handle;
      assert.equal(id, sessionId);
      calls.push([id, method, params.errorReason]);
      if (method === 'Fetch.takeResponseBodyAsStream') {
        const gate = deferred();
        opens.set(id, gate);
        return gate.promise;
      }
      if (method === 'IO.read') { reads.push(id); return { data: 'ok', eof: true }; }
      if (method === 'IO.close') closed.push(id);
      return {};
    } };
    const start = id => filter.handlePaused({ sessionId: id, params: {
      requestId: id, frameId: 'frame', networkId: 'load', responseStatusCode: 200,
    } }, connection);
    const tasks = [start('failed'), start('removed'), start('live')];
    try {
      await turn();
      assert.deepEqual([...opens.keys()], ['failed']);
      filter.cleanupFailedRequest({ sessionId: 'failed', params: { requestId: 'load' } });
      await turn();
      assert.deepEqual([...opens.keys()], ['failed', 'removed'], 'cancelled open must yield before it returns a handle');
      filter.observe({ method: 'Page.frameDetached', sessionId: 'removed', params: { frameId: 'frame', reason: 'remove' } });
      await turn();
      assert.equal(filter.reading, 2);
      assert.equal(filter.queue.size, 1, 'limit unfinished handoffs to one extra slot');
      opens.get('failed').resolve({ stream: 'failed' });
      await turn();
      assert.deepEqual([...opens.keys()], ['failed', 'removed', 'live']);
      opens.get('live').resolve({ stream: 'live' });
      await tasks[2];
      assert.deepEqual(reads, ['live']);
      assert.deepEqual(closed, ['failed', 'live']);
      opens.get('removed').resolve({ stream: 'removed' });
      await Promise.all(tasks);
      assert.deepEqual(reads, ['live']);
      assert.deepEqual(closed, ['failed', 'live', 'removed']);
      assert.deepEqual(calls.filter(([, m]) => m === 'Fetch.failRequest'), [['removed', 'Fetch.failRequest', 'Aborted']]);
      assert.equal(filter.reading + filter.queue.size + filter.operations.size, 0);
    } finally { filter.destroy(); await Promise.allSettled(tasks); }
  });
  await test('lost image handles do not disconnect healthy tabs and detach cancels a pending handoff', async () => {
    const calls = [], errors = [];
    const connection = new PersistentConnection('ws://test', { socket: {
      send(payload) { calls.push(JSON.parse(payload)); }, close() {},
    } });
    const filter = new ImageSizeFilter({ limit: 1024, onError: e => errors.push(e) });
    const tasks = [];
    try {
      for (const id of ['a', 'b', 'c', 'd']) {
        tasks.push(filter.handlePaused({ sessionId: id, params: {
          requestId: 'fetch', networkId: 'image', responseStatusCode: 200,
        } }, connection));
      }
      await turn();
      assert.equal(filter.reading, 4);
      for (const { id, sessionId } of calls.slice()) {
        filter.cleanupFailedRequest({ sessionId, params: { requestId: 'image' } });
        if (sessionId === 'd') filter.cleanupSession(sessionId);
        else connection.expireCommand(id);
      }
      await turn();
      assert.equal(connection.closed, false);
      assert.equal(connection.pending.size + filter.operations.size + filter.reading, 0);
      assert.deepEqual(errors, []);
      assert.deepEqual(calls.map(c => c.method), Array(4).fill('Fetch.takeResponseBodyAsStream'));
    } finally {
      filter.destroy();
      connection.close();
      await Promise.all(tasks);
    }
  });
  await test('stylesheet retirement matches the old frame, loader and session without cancelling a new document', async () => {
    const writer = new CssFontResponseRewriter();
    const calls = [], signals = new Map();
    const connection = { command(method, params, options) {
      calls.push([method, params.requestId]);
      if (method === 'Fetch.getResponseBody') {
        signals.set(params.requestId, options.signal);
        return new Promise(() => {});
      }
      if (method === 'Fetch.failRequest') {
        assert.equal(params.errorReason, 'Aborted');
        assert.equal(options.trackTimeouts, false);
      }
      return {};
    } };
    const begin = (id, sessionId, frameId, loaderId, resourceType = 'Stylesheet') => {
      writer.handleEvent({ method: 'Network.requestWillBeSent', sessionId, params: {
        requestId: id, type: resourceType, frameId, loaderId,
      } }, connection);
      return () => writer.handleEvent({ method: 'Fetch.requestPaused', sessionId, params: {
        requestId: id, networkId: id, frameId, resourceType, responseStatusCode: 200,
      } }, connection);
    };
    const old = begin('old', 'a', 'main', 'before')();
    const late = begin('late', 'a', 'main', 'before');
    const live = [
      begin('new', 'a', 'main', 'after')(), begin('other', 'b', 'main', 'before')(),
      begin('child', 'a', 'child', 'before')(), begin('unidentified', 'a', 'main', '')(),
      begin('document', 'a', 'main', 'before', 'Document')(),
    ];
    await turn();
    const commit = { method: 'Page.frameNavigated', sessionId: 'a', params: { frame: { id: 'main', loaderId: 'after' } } };
    writer.handleEvent(commit, connection);
    writer.handleEvent(commit, connection);
    await Promise.all([old, late()]);
    assert.equal(signals.get('old').aborted, true);
    assert.equal(signals.has('late'), false);
    assert.deepEqual(calls.filter(([method]) => method === 'Fetch.failRequest').map(([, id]) => id).sort(), ['late', 'old']);
    for (const id of ['new', 'other', 'child', 'unidentified', 'document']) assert.equal(signals.get(id).aborted, false, id);
    assert.equal(writer.operations.size, 5);
    writer.cleanupSession('a');
    assert.equal(writer.operations.size, 1);
    writer.destroy();
    await Promise.all(live);
    assert.equal(writer.stylesheetLoads.size, 0);
  });
  await test('early response pauses bind late loader ids without interrupting the new document', async () => {
    const writer = new CssFontResponseRewriter();
    const images = new ImageSizeFilter({ limit: 1024 });
    const signals = new Map(), released = [], closed = [];
    const connection = { command(method, params, options) {
      if (method === 'Fetch.takeResponseBodyAsStream') return { stream: params.requestId };
      if (method === 'Fetch.getResponseBody' || method === 'IO.read') {
        signals.set(params.requestId || params.handle, options.signal);
        return new Promise(() => {});
      }
      if (method === 'Fetch.failRequest') released.push([params.requestId, params.errorReason]);
      if (method === 'IO.close') closed.push(params.handle);
      return {};
    } };
    const start = (id, resourceType = 'Stylesheet') => {
      const event = { method: 'Fetch.requestPaused', sessionId: 's', params: {
        requestId: 'pause-' + id, networkId: id, frameId: 'f', resourceType, responseStatusCode: 200,
      } };
      return resourceType === 'Image' ? images.handlePaused(event, connection) : writer.handleEvent(event, connection);
    };
    const observe = event => { writer.handleEvent(event, connection); images.observe(event); };
    const identify = (requestId, loaderId, type = 'Stylesheet', sessionId = 's', frameId = 'f') =>
      observe({ method: 'Network.requestWillBeSent', sessionId, params: { requestId, frameId, loaderId, type } });
    const old = start('old'), late = start('late'), live = start('live'), image = start('img', 'Image');
    try {
      await turn();
      assert.equal(signals.size, 4);
      identify('old', 'before');
      identify('img', 'before', 'Image');
      identify('live', 'before', 'Stylesheet', 'other');
      observe({ method: 'Page.frameNavigated', sessionId: 's', params: { frame: { id: 'f', loaderId: 'current' } } });
      assert.equal(signals.get('pause-old').aborted, true);
      assert.equal(signals.get('pause-img').aborted, true);
      assert.equal(signals.get('pause-late').aborted, false);
      identify('late', 'before');
      identify('live', 'current');
      assert.equal(signals.get('pause-late').aborted, true);
      assert.equal(signals.get('pause-live').aborted, false);
      await Promise.all([old, late, image]);
      assert.deepEqual(released.sort(), [['pause-img', 'Aborted'], ['pause-late', 'Aborted'], ['pause-old', 'Aborted']]);
      assert.deepEqual(closed, ['pause-img']);
      assert.equal(images.loads.size, 0);
      writer.cleanupSession('other');
      assert.equal(writer.stylesheetLoads.size, 0);
    } finally {
      writer.destroy();
      images.destroy();
      await Promise.all([old, late, live, image]);
    }
  });
  await test('Fetch may name a parent while Network names the frame that owns the response', async () => {
    const writer = new CssFontResponseRewriter(), images = new ImageSizeFilter({ limit: 64 });
    const reads = new Map(), aborted = [], closed = [], jobs = [];
    const connection = { command(method, params, options) {
      if (method === 'Fetch.takeResponseBodyAsStream') return { stream: params.requestId };
      if (method === 'Fetch.getResponseBody' || method === 'IO.read') {
        reads.set(params.requestId || params.handle, options.signal);
        return new Promise(() => {});
      }
      if (method === 'Fetch.failRequest') aborted.push(params.requestId);
      if (method === 'IO.close') closed.push(params.handle);
      return {};
    } };
    const emit = (method, params, sessionId = 's') => {
      const event = { method, sessionId, params };
      writer.handleEvent(event, connection);
      images.observe(event);
    };
    const start = (id, type, frame = 'parent', networkId = id) => {
      const event = { method: 'Fetch.requestPaused', sessionId: 's', params: {
        requestId: id, resourceType: type, frameId: frame, networkId, responseStatusCode: 200,
      } };
      jobs.push(type === 'Image' ? images.handlePaused(event, connection) : writer.handleEvent(event, connection));
    };
    const identify = (id, frameId, type, loaderId = 'old') =>
      emit('Network.requestWillBeSent', { type, requestId: id, frameId, loaderId });
    const remove = frameId => emit('Page.frameDetached', { frameId, reason: 'remove' });
    try {
      emit('Page.frameAttached', { frameId: 'child', parentFrameId: 'parent' });
      emit('Page.frameNavigated', { frame: { id: 'peer', parentId: 'parent', loaderId: 'old' } });
      emit('Page.frameAttached', { frameId: 'unrelated', parentFrameId: 'parent' }, 'other-session');
      identify('sheet', 'child', 'Stylesheet');
      start('sheet', 'Stylesheet');
      start('early', 'Image');
      identify('sibling', 'peer', 'Image');
      start('sibling', 'Image');
      identify('unrelated', 'unrelated', 'Stylesheet');
      start('unrelated', 'Stylesheet');
      start('anonymous', 'Stylesheet', 'child', null);
      start('next', 'Image');
      await turn();
      assert.equal(reads.size, 6);
      remove('unrelated');
      remove('child');
      assert.equal(reads.get('sheet').aborted, true);
      assert.equal(reads.get('anonymous').aborted, true);
      assert.equal(reads.get('early').aborted, false, 'a parent id alone cannot select a child');
      identify('early', 'child', 'Image');
      assert.equal(reads.get('early').aborted, true);
      assert.equal(reads.get('unrelated').aborted, false, 'never borrow another session’s frame tree');
      assert.equal(reads.get('sibling').aborted, false);
      emit('Page.frameNavigated', { frame: { id: 'peer', parentId: 'parent', loaderId: 'new' } });
      identify('next', 'peer', 'Image', 'new');
      assert.equal(reads.get('next').aborted, false);
      assert.equal(reads.get('sibling').aborted, true);
      await turn();
      assert.deepEqual(aborted.sort(), ['anonymous', 'early', 'sheet', 'sibling']);
      assert.deepEqual(closed.sort(), ['early', 'sibling']);
    } finally {
      writer.destroy();
      images.destroy();
      await Promise.all(jobs);
    }
  });
  await test('parent relationships expire on removal, remain bounded and never cross sessions', () => {
    const loads = new FrameLoads('Image'), operations = new Map();
    const observe = (method, params, sessionId = 's') =>
      loads.observe({ method, params, sessionId }, operations, () => assert.fail('no live load has expired'));
    const attach = (frameId, sessionId) => observe('Page.frameAttached', { frameId, parentFrameId: 'top' }, sessionId);
    for (let i = 0; i < 1400; i++) attach('child' + i);
    assert.equal(loads.children.size, 1024);
    loads.cleanupSession('s');
    assert.equal(loads.children.size, 0);
    attach('child', 'other');
    attach('child', 's');
    const load = loads.take({ sessionId: 's', params: { frameId: 'top', networkId: 'late' } }, 'fetch');
    operations.set('fetch', { load });
    observe('Page.frameDetached', { frameId: 'child', reason: 'remove' });
    assert.equal(loads.children.size, 2, 'a late Network record may still name the departed child');
    assert.equal(loads.retireTimer.hasRef(), false);
    loads.sweep(performance.now() + 10000);
    assert.equal(loads.children.size, 1);
    assert.equal(loads.retireTimer, null);
    observe('Network.requestWillBeSent', { type: 'Image', requestId: 'late', frameId: 'child', loaderId: 'old' });
    assert.equal(load.frameId, 'top');
    assert.equal(load.loaderId, undefined);
    loads.cleanupSession('s');
    assert.equal(loads.children.size, 1);
    loads.clear();
    assert.equal(loads.children.size + loads.size, 0);
  });
  await test('late traffic cannot recreate a permanent load for an explicitly removed child', () => {
    const loads = new FrameLoads('Image'), operations = new Map(), aborted = [];
    const observe = (method, params) =>
      loads.observe({ method, params, sessionId: 's' }, operations, key => aborted.push(key));
    const attach = () => observe('Page.frameAttached', { frameId: 'child', parentFrameId: 'top' });
    const identify = requestId => observe('Network.requestWillBeSent',
      { type: 'Image', requestId, frameId: 'child', loaderId: 'old' });
    const take = (networkId, frameId = 'child') =>
      loads.take({ sessionId: 's', params: { networkId, frameId } }, 'pause');
    attach();
    const load = take('early');
    operations.set('pause', { load });
    observe('Page.frameDetached', { frameId: 'child', reason: 'remove' });
    assert.deepEqual(aborted, ['pause']);
    loads.release(load);
    operations.clear();
    // Both the pause and a terminal notification can be missing by now.
    identify('early');
    identify('arrives-late');
    assert.equal(take('arrives-late', 'top')?.ended, true);
    assert.equal(take('no-start')?.ended, true);
    assert.equal(take(null)?.ended, true);
    attach();
    const next = take('replacement');
    assert.ok(!next.ended);
    loads.sweep(performance.now() + 10000);
    assert.equal(loads.size, 1);
    assert.equal(loads.children.size, 1);
    assert.equal(loads.retireTimer, null);
    loads.release(next);
    assert.equal(loads.size, 0);
    loads.clear();
  });
  await test('unknown network ownership survives a commit or frame swap until an explicit removal', () => {
    const loads = new FrameLoads('Stylesheet'), operations = new Map();
    const state = { load: loads.take({ sessionId: 's', params: { frameId: 'f' } }, 'fetch') };
    operations.set('fetch', state);
    const ended = [];
    const emit = (method, params, sessionId = 's') =>
      loads.observe({ method, params, sessionId }, operations, key => ended.push(key));
    emit('Page.frameNavigated', { frame: { id: 'f', loaderId: 'next' } });
    emit('Page.frameDetached', { frameId: 'f', reason: 'swap' });
    emit('Page.frameDetached', { frameId: 'f', reason: 'remove' }, 'other');
    assert.deepEqual(ended, []);
    emit('Page.frameDetached', { frameId: 'f', reason: 'remove' });
    emit('Page.frameDetached', { frameId: 'f', reason: 'remove' });
    assert.deepEqual(ended, ['fetch']);
    assert.equal(loads.size, 0);
    loads.cleanupSession('s');
    assert.equal(loads.children.size, 1, 'retain the other session’s removal record');
    assert.ok(loads.retireTimer);
    loads.cleanupSession('other');
    assert.equal(loads.retireTimer, null);
    assert.equal(loads.children.size, 0);
  });
  await test('the last early response releases its metadata without losing a replacement', async () => {
    const writer = new CssFontResponseRewriter();
    const early = { method: 'Fetch.requestPaused', sessionId: 'page', params: {
      requestId: 'pause', networkId: 'net', frameId: 'main', resourceType: 'Stylesheet', responseStatusCode: 200,
    } };
    const body = deferred();
    const connection = { command: method => method === 'Fetch.getResponseBody' ? body.promise : {} };
    const previous = writer.handleEvent(early, connection);
    writer.cleanupSession('page');
    const current = writer.handleEvent(early, connection);
    try {
      await previous;
      assert.equal(writer.stylesheetLoads.size, 1);
      assert.equal(writer.operations.size, 1);
      body.resolve({ body: 'body { color: green }' });
      await current;
      assert.equal(writer.operations.size, 0);
      assert.equal(writer.stylesheetLoads.size, 0);
    } finally { writer.destroy(); }
  });
  await test('obsolete frame metadata expires without a network completion and cannot invalidate a reused id', async () => {
    const images = new ImageSizeFilter({ limit: 1024 });
    const start = (requestId, loaderId) => images.observe({ method: 'Network.requestWillBeSent', sessionId: 's',
      params: { requestId, loaderId, frameId: 'f', type: 'Image' } });
    start('missing', 'previous');
    start('reused', 'previous');
    start('live', 'current');
    images.observe({ method: 'Page.frameNavigated', sessionId: 's', params: { frame: { id: 'f', loaderId: 'current' } } });
    assert.equal(images.loads.size, 3, 'keep metadata for racing response pauses');
    assert.equal(images.loads.retireTimer.hasRef(), false);
    start('reused', 'current');
    images.loads.sweep(performance.now() + 10_000);
    assert.equal(images.loads.size, 2);
    assert.equal(images.loads.retireTimer, null);
    images.observe({ method: 'Page.frameDetached', sessionId: 's', params: { frameId: 'f' } });
    assert.ok(images.loads.retireTimer);
    images.cleanupSession('s');
    assert.equal(images.loads.size, 0);
    assert.equal(images.loads.retireTimer, null);
    images.destroy();
  });
  await test('two extra small image reads stay within the byte budget and verify actual decoded size', async () => {
    const filter = new ImageSizeFilter({ limit: 1024 });
    const reads = new Map(), calls = [];
    const connection = { command(method, params) {
      const id = params.requestId || params.handle;
      calls.push([method, id]);
      if (method === 'Fetch.takeResponseBodyAsStream') return { stream: id };
      if (method === 'IO.read') {
        const gate = deferred();
        reads.set(id, gate);
        return gate.promise;
      }
      return {};
    } };
    const start = (id, headers = []) => filter.handlePaused({ sessionId: id, params: {
      requestId: id, responseStatusCode: 200, responseHeaders: headers,
    } }, connection);
    const size = value => ({ name: 'Content-Length', value: String(value) });
    const work = [1, 2, 3, 4].map(i => start('slow-' + i));
    await turn();
    work.push(start('encoded', [size(1500), { name: 'Content-Encoding', value: 'gzip' }]),
      start('conflict', [size(15), size(16)]), start('chunked', [size(10), { name: 'Transfer-Encoding', value: 'chunked' }]));
    const mismatch = start('mismatch', [size(8)]);
    work.push(start('small', [size(1024)]), start('waiting', [size(100)]));
    await turn();
    assert.deepEqual([...reads.keys()].slice(4), ['mismatch', 'small']);
    assert.equal(filter.reading, 6);
    assert.equal(filter.queue.size, 4);
    assert.equal(filter.smallQueue.size, 1);
    assert.ok(!calls.some(([, id]) => id === 'encoded'));
    reads.get('mismatch').resolve({ data: 'x'.repeat(1025), eof: true });
    await mismatch;
    await turn();
    assert.ok(calls.some(([method, id]) => method === 'Fetch.failRequest' && id === 'mismatch'));
    assert.ok(reads.has('waiting'));
    filter.destroy();
    await Promise.all(work);
    await turn();
    assert.equal(filter.reading, 0);
    assert.equal(filter.smallQueue.size, 0);
    for (const limit of [1400000, 1800000, 2 * 1024 * 1024, 8 * 1024 * 1024]) {
      const bounded = new ImageSizeFilter({ limit });
      assert.ok(bounded.totalSlots * limit <= 8 * 1024 * 1024);
    }
  });
  await test('a detached image read and queued work cannot delay or retire their replacements', async () => {
    const filter = new ImageSizeFilter({ limit: 8 });
    const event = paused();
    event.params.responseStatusCode = 200;
    const read = deferred(), resumed = deferred();
    const calls = [];
    const connection = { command(method, params, { signal }) {
      calls.push(method);
      if (method === 'Fetch.takeResponseBodyAsStream') return { stream: 'image' };
      if (method === 'IO.read') {
        if (calls.length === 2) { read.resolve(signal); return new Promise(() => {}); }
        return resumed.promise;
      }
      return {};
    } };
    const old = filter.handlePaused(event, connection);
    const signal = await read.promise;
    const queued = filter.handlePaused(paused('queued'), connection);
    filter.cleanupSession('queued');
    await queued;
    filter.cleanupSession('s1');
    const fresh = filter.handlePaused(event, connection);
    await old;
    await turn();
    assert.ok(signal.aborted);
    assert.deepEqual(calls, ['Fetch.takeResponseBodyAsStream', 'IO.read', 'Fetch.takeResponseBodyAsStream', 'IO.read']);
    assert.equal(filter.handlePaused(event, connection), fresh);
    resumed.resolve({ data: '12345678', eof: true });
    await fresh;
    assert.deepEqual(calls.slice(4), ['Fetch.fulfillRequest', 'IO.close']);
    assert.equal(filter.operations.size, 0);
  });
  await test('8 MiB images share a single read slot and overflow blocks only the excess', async () => {
    const filter = new ImageSizeFilter({ limit: 8 * 1024 * 1024 });
    const calls = [];
    const connection = { command(method, params, options) {
      calls.push({ method, params, options });
      if (options.sessionId === 'overflow') return {};
      return new Promise(() => {});
    } };
    const image = id => {
      const event = paused(id);
      event.params.responseStatusCode = 200;
      return event;
    };
    const queued = Array.from({ length: 512 }, (_, i) => filter.handlePaused(image(String(i)), connection));
    const extra = filter.handlePaused(image('overflow'), connection);
    assert.equal(filter.handlePaused(image('overflow'), connection), extra);
    await extra;
    assert.equal(filter.operations.size, 512);
    assert.deepEqual(calls.map(call => call.method), ['Fetch.failRequest', 'Fetch.takeResponseBodyAsStream']);
    assert.deepEqual(calls[0].params, { requestId: 'same-id', errorReason: 'BlockedByClient' });
    const pending = filter.handlePaused(image('detached'), connection);
    filter.cleanupSession('detached');
    await pending;
    assert.ok(calls[2].options.signal.aborted);
    filter.cleanupSession('1');
    queued.push(filter.handlePaused(image('next'), connection));
    await turn();
    assert.equal(calls.length, 3);
    filter.destroy();
    await Promise.all(queued);
    assert.equal(filter.operations.size, 0);
    assert.equal(filter.queue.size, 0);
  });
  await test('slow images cannot hold redirects or smaller responses and failed loads close streams', async () => {
    const filter = new ImageSizeFilter({ limit: 2 * 1024 * 1024 });
    const calls = [], closed = [];
    const image = (requestId, extra = {}) => ({ sessionId: 'p', params: {
      requestId, networkId: requestId, responseStatusCode: 200, ...extra,
    } });
    const connection = { command(method, params, options) {
      const id = params.requestId || params.handle;
      calls.push([id, method]);
      if (method === 'Fetch.takeResponseBodyAsStream') return { stream: id };
      if (method === 'IO.read') return id === 'quick' ? { data: 'ok', eof: true } : new Promise(() => {});
      if (method === 'IO.close') {
        assert.ok(!options.signal?.aborted);
        closed.push(id);
      }
      return {};
    } };
    const slow = [1, 2, 3, 4].map(id => filter.handlePaused(image(String(id)), connection));
    await turn();
    assert.equal(filter.reading, 4);
    const quick = filter.handlePaused(image('quick'), connection);
    const decisions = [
      filter.handlePaused(image('redirect', { responseStatusCode: 302 }), connection),
      filter.handlePaused(image('oversize', { responseHeaders: [{ name: 'Content-Length', value: '2500000' }] }), connection),
    ];
    await turn();
    assert.deepEqual(calls.slice(-2), [['redirect', 'Fetch.continueRequest'], ['oversize', 'Fetch.failRequest']]);
    assert.equal(filter.queue.size, 1);
    filter.cleanupFailedRequest({ sessionId: 'p', params: { requestId: '1' } });
    await turn();
    assert.deepEqual(closed, ['1', 'quick']);
    assert.equal(filter.reading, 3);
    filter.destroy();
    await Promise.all([...decisions, ...slow, quick]);
    await turn();
    assert.equal(filter.reading, 0);
    assert.equal(filter.operations.size, 0);
  });
  await test('committed frame changes retire only the old document including queued and late images', async () => {
    const filter = new ImageSizeFilter({ limit: 8 * 1024 * 1024 });
    const calls = [], gates = new Map();
    const connection = { command(method, params, options) {
      const id = params.requestId || params.handle;
      calls.push([id, method, params.errorReason]);
      if (method === 'Fetch.takeResponseBodyAsStream') return { stream: id };
      if (method === 'IO.read') {
        const gate = deferred();
        gates.set(id, gate);
        return gate.promise;
      }
      if (method === 'Fetch.failRequest') {
        assert.equal(options.trackTimeouts, false);
        assert.equal(params.errorReason, 'Aborted');
      }
      return {};
    } };
    const request = (id, sessionId = 'a', frameId = 'frame', loaderId = 'old') => {
      filter.observe({ method: 'Network.requestWillBeSent', sessionId,
        params: { type: 'Image', frameId, loaderId, requestId: id } });
      return () => filter.handlePaused({ sessionId, params: {
        requestId: id, networkId: id, frameId, responseStatusCode: 200,
      } }, connection);
    };
    const current = request('active')();
    const queued = request('queued')();
    const late = request('late');
    await turn();
    const commit = loaderId => filter.observe({ method: 'Page.frameNavigated', sessionId: 'a',
      params: { frame: { id: 'frame', loaderId } } });
    commit('old');
    assert.ok(gates.has('active'));
    assert.equal(filter.queue.size, 1);
    const fresh = request('new', 'a', 'frame', 'new')();
    const sibling = request('sibling', 'a', 'sibling')();
    const other = request('other', 'b')();
    commit('new');
    await Promise.all([current, queued, late()]);
    await turn();
    assert.deepEqual(calls.filter(c => c[1] === 'Fetch.failRequest').map(c => c[0]).sort(), ['active', 'late', 'queued']);
    assert.ok(calls.some(c => c[0] === 'active' && c[1] === 'IO.close'));
    assert.ok(gates.has('new'));
    gates.get('new').resolve({ data: 'small', eof: true });
    await fresh;
    await turn();
    assert.ok(gates.has('sibling'));
    filter.observe({ method: 'Page.frameDetached', sessionId: 'a', params: { frameId: 'sibling' } });
    await sibling;
    await turn();
    assert.ok(gates.has('other'));
    gates.get('other').resolve({ data: 'small', eof: true });
    await other;
    assert.deepEqual(calls.filter(c => c[1] === 'Fetch.fulfillRequest').map(c => c[0]), ['new', 'other']);
    assert.equal(filter.operations.size, 0);
    assert.equal(filter.loads.size, 0);
    assert.equal(filter.reading, 0);
  });
  for (const type of ['Stylesheet', 'Image']) {
    await test(type + ' read capacity returns before an obsolete abort is acknowledged', async () => {
      const image = type === 'Image';
      const handler = image ? new ImageSizeFilter({ limit: 8 * 1024 * 1024 }) : new CssFontResponseRewriter();
      if (!image) handler.stylesheets.concurrency = 1;
      const close = deferred(), ack = deferred(), reads = [], closed = [], aborts = [];
      const connection = { command(method, params, options) {
        if (method === 'Fetch.takeResponseBodyAsStream') return { stream: params.requestId };
        if (method === 'IO.read' || method === 'Fetch.getResponseBody') {
          const id = params.requestId || params.handle;
          reads.push(id);
          if (id === 'old') return new Promise(() => {});
          return image ? { data: 'ok', eof: true } : { body: 'body { color: red }' };
        }
        if (method === 'Fetch.failRequest') {
          aborts.push({ ...params, signal: options.signal });
          return ack.promise;
        }
        if (method === 'IO.close') {
          closed.push(params.handle);
          if (params.handle === 'old') return close.promise;
        }
        return {};
      } };
      const start = id => {
        const event = { method: 'Fetch.requestPaused', sessionId: 'page', params: {
          requestId: id, frameId: id, resourceType: type, responseStatusCode: 200,
        } };
        return image ? handler.handlePaused(event, connection) : handler.handleEvent(event, connection);
      };
      const tasks = [start('old'), start('live')];
      try {
        await turn();
        assert.deepEqual(reads, ['old']);
        const detach = { method: 'Page.frameDetached', sessionId: 'page', params: { frameId: 'old', reason: 'remove' } };
        if (image) handler.observe(detach);
        else handler.handleEvent(detach, connection);
        await turn();
        assert.equal(aborts.length, 1);
        assert.equal(aborts[0].requestId, 'old');
        assert.equal(aborts[0].errorReason, 'Aborted');
        if (image) {
          assert.deepEqual(closed, ['old'], 'close the abandoned stream without waiting for the abort reply');
          assert.deepEqual(reads, ['old'], 'keep the slot until the stream is closed');
          close.resolve({});
          await turn();
        }
        assert.deepEqual(reads, ['old', 'live']);
        assert.equal(image ? handler.reading : handler.stylesheets.active, 0);
        assert.equal(handler.operations.size, 1, 'only the old abort is still pending');
        assert.equal(aborts[0].signal.aborted, false);
        handler.cleanupSession('page');
        assert.equal(aborts[0].signal.aborted, true);
        assert.equal(handler.operations.size, 0);
      } finally {
        close.resolve({});
        ack.resolve({});
        handler.destroy();
        await Promise.all(tasks);
      }
    });
  }
  await test('a removed image cannot escalate an unanswered command into a browser stop', async () => {
    for (const phase of ['open', 'fulfill', 'continue', 'block', 'release']) {
      const filter = new ImageSizeFilter({ limit: 16 });
      const withheld = Promise.withResolvers();
      const stops = [], closed = [];
      const connection = { command(method, params, options) {
        if (method === 'Fetch.takeResponseBodyAsStream' && phase !== 'open') return { stream: 'old' };
        if (method === 'IO.read') return { data: 'ok', eof: true };
        if (method === 'IO.close') { closed.push(params.handle); return {}; }
        if (method === 'Fetch.fulfillRequest' && phase === 'release') throw new Error('could not fulfill');
        if (params.errorReason === 'Aborted') {
          stops.push([method, options.sessionId, options.trackTimeouts]);
          if (stops.length === 1) throw new Error('CDP timeout: Fetch.failRequest');
          throw new Error('Invalid InterceptionId.');
        }
        return withheld.promise;
      } };
      const pending = filter.handlePaused({ sessionId: 'page', params: {
        requestId: 'old', networkId: 'load', frameId: 'frame', responseStatusCode: phase === 'continue' ? 302 : 200,
        responseHeaders: phase === 'block' ? [{ name: 'Content-Length', value: '1000' }] : [],
      } }, connection);
      try {
        await turn();
        filter.observe({ method: 'Page.frameDetached', sessionId: 'page', params: { frameId: 'frame', reason: 'remove' } });
        withheld.reject(new Error('lost reply after frame removal'));
        await pending;
        assert.deepEqual(stops, Array(2).fill(['Fetch.failRequest', 'page', false]), phase);
        assert.deepEqual(closed, ['release', 'fulfill'].includes(phase) ? ['old'] : [], phase);
        assert.equal(filter.operations.size + filter.reading, 0);
      } finally { filter.destroy(); }
    }
  });
  await test('retired images and stylesheets retry one lost abort reply only while attached', async () => {
    for (const outcome of ['expired', 'released', 'detached', 'timeout', 'failure']) {
      const errors = [], calls = [], closed = [];
      const images = new ImageSizeFilter({ limit: 16, onError: e => errors.push(e.message) });
      const css = new CssFontResponseRewriter({ logger: e => { if (e.type === 'abort-error') errors.push(e.error); } });
      const connection = { command(method, params, options) {
        if (method === 'Fetch.takeResponseBodyAsStream') return { stream: 'stream' };
        if (method === 'IO.close') { closed.push(params.handle); return {}; }
        if (method === 'IO.read' || method === 'Fetch.getResponseBody') return new Promise(() => {});
        calls.push({ method, ...params, ...options });
        if (outcome === 'failure') throw new Error('protocol failure');
        if (outcome === 'detached') return new Promise(() => {});
        if (outcome === 'timeout' || calls.filter(c => c.requestId === params.requestId).length === 1) {
          throw Object.assign(new Error('lost response'), { code: 'CDP_COMMAND_TIMEOUT', method });
        }
        if (outcome === 'expired') throw new Error('Invalid InterceptionId.');
        return {};
      } };
      const observe = event => { images.observe(event); css.handleEvent(event, connection); };
      const start = type => {
        observe({ method: 'Network.requestWillBeSent', sessionId: 's',
          params: { requestId: type, type, frameId: 'frame', loaderId: 'old' } });
        const event = { method: 'Fetch.requestPaused', sessionId: 's', params: {
          requestId: type, networkId: type, frameId: 'frame', resourceType: type, responseStatusCode: 200,
        } };
        return type === 'Image' ? images.handlePaused(event, connection) : css.handleEvent(event, connection);
      };
      const active = [start('Image'), start('Stylesheet')];
      await turn();
      observe({ method: 'Page.frameNavigated', sessionId: 's', params: { frame: { id: 'frame', loaderId: 'new' } } });
      await turn();
      if (outcome === 'detached') {
        assert.deepEqual(closed, ['stream'], 'the stream must close while the session is still attached');
        images.cleanupSession('s');
        css.cleanupSession('s');
        assert.ok(calls.every(c => c.signal.aborted));
      }
      await Promise.all(active);
      assert.ok(calls.every(c => c.method === 'Fetch.failRequest' && c.errorReason === 'Aborted'
        && c.sessionId === 's' && c.trackTimeouts === false && c.timeout === 2000));
      const attempts = ['failure', 'detached'].includes(outcome) ? 1 : 2;
      assert.deepEqual(calls.map(c => c.requestId).sort(), [...Array(attempts).fill('Image'), ...Array(attempts).fill('Stylesheet')]);
      assert.deepEqual(closed, ['stream'], 'do not close the same handle again after detach or retry');
      assert.deepEqual(errors, outcome === 'timeout' ? ['lost response', 'lost response']
        : outcome === 'failure' ? ['protocol failure', 'protocol failure'] : []);
      assert.equal(images.operations.size + images.reading + css.operations.size, 0);
    }
  });
  await test('late stream handles close on navigation and network metadata stays bounded', async () => {
    const filter = new ImageSizeFilter({ limit: 1024 });
    const opened = deferred();
    const calls = [];
    const start = requestId => filter.observe({ method: 'Network.requestWillBeSent', sessionId: 'p',
      params: { type: 'Image', frameId: 'main', loaderId: 'old', requestId } });
    for (let i = 0; i < 1500; i++) start(String(i));
    assert.equal(filter.loads.size, 1024);
    filter.observe({ method: 'Network.loadingFinished', sessionId: 'p', params: { requestId: '1499' } });
    assert.equal(filter.loads.size, 1023);
    start('opening');
    const reading = filter.handlePaused({ sessionId: 'p', params: {
      requestId: 'opening', networkId: 'opening', responseStatusCode: 200,
    } }, { command(method) {
      calls.push(method);
      return method === 'Fetch.takeResponseBodyAsStream' ? opened.promise : {};
    } });
    await turn();
    filter.observe({ method: 'Page.frameNavigated', sessionId: 'p', params: { frame: { id: 'main', loaderId: 'next' } } });
    opened.resolve({ stream: 'late' });
    await reading;
    assert.deepEqual(calls, ['Fetch.takeResponseBodyAsStream', 'Fetch.failRequest', 'IO.close']);
    filter.cleanupSession('p');
    assert.equal(filter.loads.size, 0);
  });
  await test('destroying a filter retires stalled stream disposal even after the load was cancelled', async () => {
    const started = deferred(), closing = deferred(), errors = [];
    const filter = new ImageSizeFilter({ limit: 16, onError: error => errors.push(error) });
    const pending = filter.handlePaused({ sessionId: 'p', params: {
      requestId: 'image', networkId: 'net', responseStatusCode: 200,
    } }, { command(method, params, options) {
      if (method === 'Fetch.takeResponseBodyAsStream') return { stream: 'pending' };
      if (method === 'IO.read') { started.resolve(); return new Promise(() => {}); }
      if (method === 'IO.close') { closing.resolve(options); return new Promise(() => {}); }
      throw new Error('unexpected ' + method);
    } });
    await started.promise;
    filter.cleanupFailedRequest({ sessionId: 'p', params: { requestId: 'net' } });
    const options = await closing.promise;
    assert.equal(options.trackTimeouts, false);
    assert.equal(options.signal.aborted, false);
    filter.destroy();
    await pending;
    await turn();
    assert.equal(options.signal.aborted, true);
    assert.equal(filter.reading, 0);
    assert.deepEqual(errors, []);
  });
  await test('a failed load followed by same-turn detach cannot block a queued tab on a late IO.close', async () => {
    const filter = new ImageSizeFilter({ limit: 8 * 1024 * 1024 });
    const started = deferred(), calls = [];
    const start = id => filter.handlePaused({ sessionId: id, params: {
      requestId: 'image', networkId: 'load', responseStatusCode: 200,
    } }, { command(method) {
      calls.push([id, method]);
      if (method === 'Fetch.takeResponseBodyAsStream') return { stream: id };
      if (method === 'IO.read' && id === 'old') { started.resolve(); return new Promise(() => {}); }
      if (method === 'IO.close' && id === 'old') return new Promise(() => {});
      return { data: 'ok', eof: true };
    } });
    const tasks = [start('old'), start('live')];
    try {
      await started.promise;
      assert.equal(filter.queue.size, 1);
      filter.cleanupFailedRequest({ sessionId: 'old', params: { requestId: 'load' } });
      filter.cleanupSession('old');
      await turn();
      assert.deepEqual(calls, [
        ['old', 'Fetch.takeResponseBodyAsStream'], ['old', 'IO.read'],
        ['live', 'Fetch.takeResponseBodyAsStream'], ['live', 'IO.read'], ['live', 'Fetch.fulfillRequest'], ['live', 'IO.close'],
      ]);
      assert.equal(filter.reading + filter.operations.size + filter.queue.size, 0);
    } finally { filter.destroy(); await Promise.all(tasks); }
  });
  await test('detaching one page retires only its outstanding image stream close', async () => {
    const filter = new ImageSizeFilter({ limit: 16 });
    const closing = new Map();
    const start = id => filter.handlePaused({ sessionId: id, params: {
      requestId: 'image', networkId: 'net', responseStatusCode: 200,
    } }, { command(method, params, options) {
      if (method === 'Fetch.takeResponseBodyAsStream') return { stream: id };
      if (method === 'IO.read') return { data: 'ok', eof: true };
      if (method === 'IO.close') {
        closing.set(id, options);
        return new Promise(() => {});
      }
      return {};
    } });
    const tasks = [start('a'), start('b')];
    try {
      await turn();
      assert.equal(filter.reading, 2);
      assert.equal(closing.get('a').trackTimeouts, false);
      filter.cleanupFailedRequest({ sessionId: 'a', params: { requestId: 'net' } });
      assert.equal(closing.get('a').signal.aborted, false, 'a network failure still has to dispose of a live stream');
      filter.cleanupSession('a');
      await turn();
      assert.equal(closing.get('a').signal.aborted, true);
      assert.equal(closing.get('b').signal.aborted, false);
      assert.equal(filter.reading, 1);
    } finally { filter.destroy(); await Promise.all(tasks); await turn(); }
    assert.equal(filter.reading, 0);
  });
  await test('fragmented images stay byte-exact across buffer growth and enforce the decoded limit', async () => {
    const filter = new ImageSizeFilter({ limit: 5010 });
    for (const size of [0, 5000, 5010, 5011]) {
      const bytes = Buffer.alloc(size, 0xfe);
      let offset = 0;
      const calls = [];
      await filter.handlePaused(paused(), { command(method, params, options) {
        calls.push(method);
        if (method === 'Fetch.takeResponseBodyAsStream') return { stream: 'image' };
        if (method === 'IO.read') {
          assert.equal(options.trackTimeouts, false);
          const chunk = bytes.subarray(offset, offset + Math.min(31, params.size));
          offset += chunk.length;
          return { data: chunk.toString('base64'), base64Encoded: true, eof: offset === size };
        }
        if (method === 'Fetch.fulfillRequest') assert.deepEqual(Buffer.from(params.body, 'base64'), bytes);
        return {};
      } });
      assert.deepEqual(calls.slice(-2), [size > filter.limit ? 'Fetch.failRequest' : 'Fetch.fulfillRequest', 'IO.close']);
    }
  });
  await test('rejected header overrides block requests without retrying raw headers', async () => {
    const commands = [];
    const rewriter = new RequestHeaderRewriter({ profile, fingerprint: fp });
    await rewriter.handleEvent(paused(), { async command(method, params) {
      commands.push({ method, params });
      if (method === 'Fetch.continueRequest') throw new Error('Invalid header');
      return {};
    } });
    assert.deepEqual(commands.map((call) => call.method), ['Fetch.continueRequest', 'Fetch.failRequest']);
    assert.equal(commands[1].params.errorReason, 'BlockedByClient');
    assert.equal(rewriter.operations.size, 0);
  });
  await test('image filtering releases the stream when a page cancels a response', async () => {
    for (const [fulfillError, releaseError, fatal] of [
      ['Invalid InterceptionId.', null, false],
      ['Failed to fulfill', 'Invalid InterceptionId.', false],
      ['Failed to fulfill', 'CDP timeout: Fetch.failRequest', true],
    ]) {
      const filter = new ImageSizeFilter({ limit: 1024 });
      const calls = [];
      const operation = filter.handlePaused({ sessionId: 'page', params: {
        requestId: 'image', resourceType: 'Image', responseStatusCode: 200,
      } }, { async command(method) {
        calls.push(method);
        if (method === 'Fetch.takeResponseBodyAsStream') return { stream: 'image-stream' };
        if (method === 'IO.read') return { data: 'image bytes', eof: true };
        if (method === 'Fetch.fulfillRequest') throw new Error(fulfillError);
        if (method === 'Fetch.failRequest') throw new Error(releaseError || 'Retried an expired interception');
        return {};
      } });
      if (fatal) await assert.rejects(operation, /Image filter failed and could not release request/);
      else await operation;
      assert.equal(calls.at(-1), 'IO.close');
      assert.equal(calls.includes('Fetch.failRequest'), Boolean(releaseError));
      assert.equal(filter.operations.size, 0);
    }
  });
  await test('hung continuations are bounded and failed blocking escalates to the host', async () => {
    const commands = []; let fatal = 0;
    const rewriter = new RequestHeaderRewriter({ profile, fingerprint: fp, commandTimeout: 15, onFatalError() { fatal += 1; } });
    const keepAlive = setInterval(() => {}, 1000);
    try {
      await rewriter.handleEvent(paused(), { command(method) { commands.push(method); return new Promise(() => {}); } });
      assert.deepEqual(commands, ['Fetch.continueRequest', 'Fetch.failRequest']);
      assert.equal(fatal, 1); assert.equal(rewriter.inFlight.size, 0);
    } finally { clearInterval(keepAlive); rewriter.destroy(); }
  });
  await test('a closed CDP session ends its interception without stopping other tabs', async () => {
    for (const endedDuringContinue of [true, false]) {
      const commands = [], fatal = [];
      const rewriter = new RequestHeaderRewriter({ profile, fingerprint: fp, onFatalError: error => fatal.push(error) });
      await rewriter.handleEvent(paused(), { async command(method) {
        commands.push(method);
        if (endedDuringContinue || method === 'Fetch.failRequest') throw new Error('No session with given id');
        throw new Error('Failed to continue request');
      } });
      assert.deepEqual(commands, endedDuringContinue ? ['Fetch.continueRequest'] : ['Fetch.continueRequest', 'Fetch.failRequest']);
      assert.deepEqual(fatal, []);
      assert.equal(rewriter.inFlight.size, 0);
    }
  });
  await test('detaching a session cancels pending work without late protocol commands', async () => {
    const commands = [];
    const rewriter = new RequestHeaderRewriter({ profile, fingerprint: fp });
    const pending = rewriter.handleEvent(paused(), { command(method) { commands.push(method); return new Promise(() => {}); } });
    await turn(); rewriter.cleanupSession('s1'); await pending;
    assert.deepEqual(commands, ['Fetch.continueRequest']);
    assert.equal(rewriter.operations.size, 0);
  });
  await test('Client Hints retain native eligibility on insecure requests and preflights', async () => {
    const rewriter = new RequestHeaderRewriter({ profile, fingerprint: fp });
    for (const request of [{ url: 'http://example.test/' }, { method: 'OPTIONS' }]) {
      let headers;
      await rewriter.handleEvent(paused('s1', {}, request), { async command(_method, params) { headers = params.headers; return {}; } });
      assert.ok(!headers.some((header) => header.name.startsWith('sec-ch-ua')));
    }
    let headers;
    await rewriter.handleEvent(paused('s1', { 'Sec-CH-UA': 'host', 'Sec-CH-UA-Platform': 'host' }), { async command(_method, params) { headers = params.headers; return {}; } });
    assert.ok(headers.some((header) => header.name === 'sec-ch-ua-platform' && header.value === '"Windows"'));
  });
  await test('strict delivery rejects missing timezone/languages and same-brand GPU mismatches', () => {
    assert.equal(evaluateFingerprintDelivery(profile, fp, liveFor(), { strict: true }).ok, true);
    assert.equal(evaluateFingerprintDelivery({ ...profile, os: 'Linux' }, fp, liveFor(), { strict: true }).ok, true,
      'effective OS takes precedence over the raw profile field');
    for (const patch of [{ timezone: '' }, { languages: [] }, { language: 'ja-JP' }, { platform: 'Win64' }, { webglRenderer: fp.webgl.renderer + ' WRONG' }]) {
      assert.equal(evaluateFingerprintDelivery(profile, fp, { ...liveFor(), ...patch }, { strict: true }).ok, false);
    }
    assert.equal(evaluateFingerprintDelivery(profile, fp, { ...liveFor(), webglUnmasked: false, webglRenderer: 'WebKit WebGL', webglVendor: 'WebKit' }, { strict: true }).ok, true);
  });
  await test('regional format drift is visible without rejecting the rest of a live document', () => {
    const check = (tag, dateLocale, numberLocale, languageMode = 'profile') => {
      const languages = [tag];
      const value = evaluateFingerprintDelivery({ ...profile, privacy: { ...profile.privacy, languageMode } },
        { ...fp, languages }, { ...liveFor(), languages, dateLocale, numberLocale }, { strict: true });
      assert.equal(value.ok, true);
      return value.warnings.filter(text => text.includes('区域格式'));
    };
    assert.equal(check('fr-CA', 'fr-CA', 'en-US').length, 1);
    assert.equal(check('fr-CA', 'fr-FR', 'fr-CA').length, 1);
    assert.equal(check('fr-CA', 'fr', 'fr').length, 1);
    assert.equal(check('zh-CN', 'zh-Hans-CN', 'zh-CN').length, 0);
    assert.equal(check('zh-CN', 'zh-Hant-CN', 'zh-CN').length, 1);
    assert.equal(check('ja', 'ja-JP', 'ja-JP').length, 0);
    assert.equal(check('de-DE', 'en-US', 'en-US', 'system').length, 0);
    assert.equal(check('de-DE', null, null).length, 1);
    assert.equal(check('de-DE', 'bad tag', 'bad tag').length, 1);
  });
  await test('strict delivery verifies native DNT while accepting each engine’s inactive value', () => {
    const enabled = { ...fp, doNotTrack: '1' };
    const check = (expected, actual, dntMode = 'default') => evaluateFingerprintDelivery({
      ...profile, privacy: { ...profile.privacy, dntMode },
    }, expected, { ...liveFor(), doNotTrack: actual }, { strict: true });
    assert.equal(check(enabled, '1').ok, true);
    for (const inactive of [null, '0', 'unspecified', undefined]) {
      assert.equal(check(fp, inactive, 'off').ok, true);
      assert.ok(check(enabled, inactive).mismatches.some(({ field }) => field === 'doNotTrack'));
    }
    assert.ok(check(fp, '1', 'off').mismatches.some(({ field }) => field === 'doNotTrack'));
    assert.equal(check(fp, '1').ok, true, 'default preserves the native browser’s policy');
  });
  await test('strict probe checks configured blocking independently of WebGL pixel noise and raw profile settings', () => {
    const current = { ...fp, webgl: { ...fp.webgl, mode: 'blocked', metaMode: 'real' } };
    const verify = (expected, patch) => evaluateFingerprintDelivery(profile, expected, { ...liveFor(), ...patch }, { strict: true });
    assert.equal(verify(current, { webglContextPresent: true }).ok, false);
    assert.equal(verify(current, { webglContextPresent: false }).ok, true);
    const hideMetadata = { ...fp, webgl: { ...fp.webgl, mode: 'real', metaMode: 'blocked' } };
    assert.equal(verify(hideMetadata, { webglContextPresent: true }).ok, false);
    assert.equal(verify(hideMetadata, { webglContextPresent: true, webglUnmasked: false }).ok, true);
    const retainNoise = { ...fp, webgl: { ...fp.webgl, mode: 'real', metaMode: 'noise' } };
    assert.equal(verify(retainNoise, { webglRenderer: fp.webgl.renderer + ' WRONG', webglContextPresent: true }).ok, false);
    const unavailable = verify(retainNoise, { webglContextPresent: false, webglUnmasked: false, webglVendor: null, webglRenderer: null });
    assert.equal(unavailable.ok, true);
    assert.ok(unavailable.warnings.some(warning => warning.includes('WebGL')));
  });
  await test('strict WebGL verification checks both API versions', () => {
    const webgl1 = { webglContextPresent: true, webglUnmasked: true, webglRenderer: fp.webgl.renderer, webglVendor: fp.webgl.vendor };
    const webgl2 = { ...webgl1, webglRenderer: 'Different WebGL2 renderer' };
    const check = (fingerprint, primary, secondary) => evaluateFingerprintDelivery(profile, fingerprint, {
      ...liveFor(), ...primary, webglContexts: { webgl: primary, webgl2: secondary },
    }, { strict: true });
    assert.ok(check(fp, webgl1, webgl2).mismatches.some(({ field }) => field === 'webgl2.webglRenderer'));
    const hidden = { ...fp, webgl: { ...fp.webgl, metaMode: 'blocked' } };
    assert.ok(check(hidden, { ...webgl1, webglUnmasked: false }, webgl2).mismatches.some(({ field }) => field === 'webglUnmasked'));
    const blocked = { ...fp, webgl: { ...fp.webgl, mode: 'blocked' } };
    assert.ok(check(blocked, { webglContextPresent: false }, webgl2).mismatches.some(({ field }) => field === 'webglContext'));
  });
  await test('platform classification and timezone aliases avoid false delivery failures', () => {
    assert.equal(normalizePlatformFamily('Darwin'), 'macos');
    assert.equal(detectUaPlatform('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)'), 'ios');
    assert.equal(normalizeTimezone('US/Pacific'), normalizeTimezone('America/Los_Angeles'));
    assert.equal(normalizeTimezone('Etc/UTC'), normalizeTimezone('UTC'));
  });
  await test('timezone delivery verifies the effective launch value and ignores invalid stored values', () => {
    const invalid = { ...profile, exitTimezone: 'Not/AZone', privacy: {
      ...profile.privacy, timezone: 'Invalid/Zone',
    } };
    const invalidFp = buildFingerprint(invalid);
    assert.equal(invalidFp.timezone, null);
    assert.equal(evaluateFingerprintDelivery(invalid, invalidFp, liveFor(), { strict: true }).ok, true);
    assert.equal(buildFingerprint({ ...invalid, exitTimezone: 'Europe/Paris' }).timezone, 'Europe/Paris');
    const real = { ...profile, privacy: { ...profile.privacy, timezoneMode: 'real' } };
    const explicit = buildFingerprint(real, { timezone: 'Europe/Paris' });
    assert.ok(evaluateFingerprintDelivery(real, explicit, liveFor(), { strict: true }).mismatches
      .some(({ field }) => field === 'timezone'));
    assert.equal(evaluateFingerprintDelivery(real, explicit, { ...liveFor(), timezone: explicit.timezone }, { strict: true }).ok, true);
  });
  await test('runtime bookkeeping requires a valid live probe and can recheck without reinjection', async () => {
    const saved = { call: cdp.call, tabs: cdp.tabs, connect: cdp.connect };
    const tab = { id: 'probe-target', url: 'about:blank', webSocketDebuggerUrl: 'ws://127.0.0.1:12345/devtools/page/abcd1234' };
    let live = liveFor(); let registrations = 0; let probes = 0; let installCheck = false;
    cdp.tabs = async () => [tab];
    cdp.call = async (_url, method, params) => {
      if (method === 'Page.addScriptToEvaluateOnNewDocument') { registrations += 1; return { identifier: 'script' }; }
      if (method === 'Runtime.evaluate' && params.expression.includes(LIVE_PROBE_EXPRESSION)) {
        probes += 1;
        installCheck = params.expression.includes("'documentInstalled'");
        return { result: { value: live } };
      }
      return {};
    };
    cdp.connect = async (url) => ({ command: (method, params) => cdp.call(url, method, params), close() {} });
    const applied = new Set(); const trackOn = {};
    const run = (extra = {}) => runtime.applyRuntimeSettings.call({ networkInfo: new Map() }, 12345, profile, fp, { appliedTargetIds: applied, trackOn, ...extra });
    try {
      await run(); assert.equal(applied.has(tab.id), true);
      await run({ verifyApplied: true }); assert.equal(probes, 2); assert.equal(registrations, 1);
      assert.equal(installCheck, true);
      tab.url = 'http://127.0.0.1/site';
      await run({ verifyApplied: true });
      assert.equal(installCheck, false, 'website diagnostics compare live values without depending on the installer check');
      live = null;
      await assert.rejects(run({ verifyApplied: true }), /指纹交付校验失败/);
      assert.equal(applied.has(tab.id), false);
      live = { ...liveFor(), hardwareConcurrency: 99 };
      await assert.rejects(run(), /核心数/);
      cdp.tabs = async () => [];
      await assert.rejects(run({ phase: 'pre-startpage' }), /No page target/);
      await assert.rejects(run({ phase: 'post-startpage', verifyApplied: true }), /No page target/);
      let reads = 0;
      cdp.tabs = async () => ++reads === 1 ? [tab] : [];
      live = null;
      await assert.rejects(run({ phase: 'post-startpage', verifyApplied: true }), /No startup page remained/);
    } finally { Object.assign(cdp, saved); }
  });
  await test('the runtime watcher reuses its tab snapshot and retains newer attached targets', async () => {
    const savedTabs = cdp.tabs;
    const observedTabs = [{ id: 'existing', url: 'about:blank', webSocketDebuggerUrl: 'ws://localhost/page' }];
    const connection = {};
    const applied = new Set(['existing', 'just-attached', 'closed']);
    const trackOn = {
      workerFingerprintConnection: connection,
      fingerprintSessionStates: new Map([['new-session', { targetId: 'just-attached', connection, ready: true }]]),
    };
    let lookups = 0;
    cdp.tabs = async () => { lookups += 1; return observedTabs; };
    try {
      await runtime.applyRuntimeSettings.call({ networkInfo: new Map() }, 12345, profile, fp, {
        phase: 'watch-ensure', trackOn, appliedTargetIds: applied, observedTabs,
      });
      assert.equal(lookups, 0);
      assert.deepEqual([...applied], ['existing', 'just-attached']);
    } finally { cdp.tabs = savedTabs; }
  });
  await test('a confirmed closed page is verified zero times while the remaining page still passes', async () => {
    const saved = { tabs: cdp.tabs, connect: cdp.connect };
    const gone = { id: 'closing-tab', url: 'about:blank', webSocketDebuggerUrl: 'ws://localhost/closing' };
    const live = { id: 'remaining-tab', url: 'about:blank', webSocketDebuggerUrl: 'ws://localhost/remaining' };
    const launched = { ...profile, advanced: { ...profile.advanced, blockVideo: true } };
    for (const owner of ['page-socket', 'browser-session']) {
      for (const stillListed of [false, true]) {
        let closedCalls = 0, liveProbes = 0, lookups = 0;
        const trackOn = {};
        const goneConnection = { async command() { closedCalls++; throw new Error('Target closed'); }, close() {} };
        const liveConnection = { async command(method) {
          if (method === 'Runtime.evaluate') { liveProbes++; return { result: { value: liveFor() } }; }
          return {};
        }, close() {} };
        if (owner === 'browser-session') {
          trackOn.workerFingerprintConnection = goneConnection;
          trackOn.fingerprintTargetSessions = new Map([['old-session', { targetId: gone.id, type: 'page' }]]);
        }
        cdp.connect = async url => url === gone.webSocketDebuggerUrl ? goneConnection : liveConnection;
        cdp.tabs = async () => { lookups++; return stillListed ? [gone, live] : [live]; };
        const applied = new Set([gone.id, live.id]);
        try {
          const checked = runtime.applyRuntimeSettings.call({ networkInfo: new Map() }, 12345, launched, fp, {
            phase: 'post-startpage', verifyApplied: true, observedTabs: [gone, live], trackOn, appliedTargetIds: applied,
          });
          if (stillListed) {
            await assert.rejects(checked, /Target closed/);
            assert.equal(liveProbes, 0);
          } else {
            await checked;
            assert.equal(liveProbes, 1);
            assert.deepEqual([...applied], [live.id]);
          }
          assert.equal(closedCalls, 1);
          assert.equal(lookups, 1);
        } finally { Object.assign(cdp, saved); }
      }
    }
  });
  await test('the runtime watcher defers to a flat owner that finishes attaching while a direct connection opens', async () => {
    const saved = { tabs: cdp.tabs, connect: cdp.connect };
    const tab = { id: 'handover', url: 'about:blank', webSocketDebuggerUrl: 'ws://localhost/page' };
    for (const blockVideo of [true, false]) {
      const applied = new Set();
      const flat = {};
      const trackOn = {
        workerFingerprintConnection: flat,
        fingerprintSessionStates: new Map(),
        fingerprintTargetSessions: new Map(),
      };
      let directOpens = 0, lookups = 0;
      cdp.tabs = async () => { lookups += 1; return [tab]; };
      cdp.connect = async () => {
        directOpens += 1;
        trackOn.fingerprintSessionStates.set('new', { targetId: tab.id, connection: flat, ready: true });
        trackOn.fingerprintTargetSessions.set('new', { targetId: tab.id, type: 'page' });
        applied.add(tab.id);
        throw new Error('Direct page connection retired by flat owner');
      };
      try {
        const activeProfile = { ...profile, advanced: { ...profile.advanced, blockVideo } };
        await runtime.applyRuntimeSettings.call({ networkInfo: new Map() }, 12345, activeProfile, fp, {
          phase: 'watch-ensure', trackOn, appliedTargetIds: applied, observedTabs: [tab],
        });
        assert.equal(directOpens, 1);
        assert.equal(lookups, 0, 'handover is confirmed by the live owner');
        assert.ok(applied.has(tab.id), 'the sweep must preserve the new owner’s verification');
      } finally { Object.assign(cdp, saved); }
    }
  });
  await test('a late probe from a detached CDP session cannot mark or invalidate the new target owner', async () => {
    const savedTabs = cdp.tabs;
    const tab = { id: 'swapping-session', url: 'about:blank', webSocketDebuggerUrl: 'ws://localhost/page' };
    const hash = injection.fingerprintConfigHash(fp);
    for (const successor of ['closed-tab', 'missing', 'pending', 'different-config', 'verified']) {
      const started = deferred(), reply = deferred(), applied = new Set([tab.id]);
      const previous = { async command(method, params, { sessionId }) {
        assert.equal(sessionId, 'old');
        if (method === 'Runtime.addBinding') {
          assert.equal(params.name, fp.fontBlobBridge.channelName);
          return {};
        }
        assert.equal(method, 'Runtime.evaluate');
        started.resolve();return reply.promise;
      } };
      const current = {};
      const trackOn = { fpAppliedHash: hash, fpAppliedTargets: applied, workerFingerprintConnection: previous,
        fingerprintTargetSessions: new Map([['old', { targetId: tab.id, type: 'page' }]]),
        fingerprintSessionStates: new Map([['old', { targetId: tab.id, connection: previous, ready: true, fingerprintHash: hash }]]) };
      cdp.tabs = async () => successor === 'closed-tab' ? [] : [tab];
      const sweep = runtime.applyRuntimeSettings.call({ networkInfo: new Map() }, 12345, profile, fp, {
        phase: 'watch-ensure', verifyApplied: true, trackOn, appliedTargetIds: applied, observedTabs: [tab],
      });
      const failed = ['missing', 'pending', 'different-config'].includes(successor);
      const result = failed ? assert.rejects(sweep, { code: 'FINGERPRINT_TARGET_CLOSED' }) : sweep;
      result.catch(() => {});
      try {
        await Promise.race([started.promise, result.then(() => { throw Error('probe never reached the old session'); })]);
        applied.delete(tab.id);
        trackOn.workerFingerprintConnection = current;
        trackOn.fingerprintTargetSessions = new Map();
        trackOn.fingerprintSessionStates = new Map();
        if (['pending', 'different-config', 'verified'].includes(successor)) {
          applied.add(tab.id);
          trackOn.fingerprintSessionStates.set('new', { targetId: tab.id, connection: current,
            ready: successor !== 'pending', fingerprintHash: successor === 'different-config' ? 'old-config' : hash });
        }
        reply.resolve({ result: { value: liveFor() } });
        await result;
        assert.equal(applied.has(tab.id), successor === 'verified', successor);
      } finally { reply.resolve({});cdp.tabs = savedTabs;await result.catch(() => {}); }
    }
  });
  for (const type of ['worker', 'shared_worker', 'service_worker']) {
    await test(`${type} startup waits for network setup and evaluation before resume`, async () => {
      const gate = deferred(); const harness = await workerHarness(type, { evaluate: () => gate.promise });
      try {
        let completed = false; harness.startup.then(() => { completed = true; });
        await turn(); assert.equal(completed, false);
        assert.ok(harness.commands.some((call) => call.method === 'Fetch.enable'));
        assert.ok(!harness.commands.some((call) => call.method === 'Runtime.runIfWaitingForDebugger'));
        gate.resolve({}); await harness.startup;
        await harness.duplicate();
        assert.equal(harness.commands.filter((call) => call.method === 'Runtime.evaluate').length, 1);
        assert.equal(harness.commands.at(-1).method, 'Runtime.runIfWaitingForDebugger');
      } finally { harness.cleanup(); }
    });
  }
  await test('worker exceptions close targets; failed closure stops the browser', async () => {
    const harness = await workerHarness('service_worker', { evaluate: () => ({ exceptionDetails: { text: 'worker script failed' } }), canClose: false });
    try {
      await assert.rejects(harness.startup, /worker script failed/);
      assert.equal(harness.engine.stopped, true);
      assert.ok(!harness.commands.some((call) => call.method === 'Runtime.runIfWaitingForDebugger'));
    } finally { harness.cleanup(); }
  });
  for (const type of ['worker', 'shared_worker', 'service_worker']) {
    await test(`${type} port protection completes before resume and detaches cleanly`, async () => {
      const harness = await workerHarness(type, { profile: { ...profile, privacy: { ...profile.privacy, portScanProtect: true } } });
      try {
        await harness.startup;
        const policyIndex = harness.commands.findIndex((call) => call.method === 'Runtime.evaluate' && call.params.expression.includes('const initial ='));
        const resumeIndex = harness.commands.findIndex((call) => call.method === 'Runtime.runIfWaitingForDebugger');
        assert.ok(policyIndex >= 0 && policyIndex < resumeIndex);
        assert.equal(harness.item.fingerprintTargetSessions.get('worker-session').type, type);
        await harness.dispatch({ method: 'Target.detachedFromTarget', params: { sessionId: 'worker-session', targetId: 'target' } });
        assert.equal(harness.item.fingerprintTargetSessions.size, 0);
        await harness.dispatch({ method: 'Target.attachedToTarget', params: { sessionId: 'reattached-session', waitingForDebugger: true,
          targetInfo: { targetId: 'target', type, url: 'https://example.test/worker.js' } } });
        assert.equal(harness.item.fingerprintTargetSessions.get('reattached-session').type, type);
        assert.equal(harness.commands.filter((call) => call.method === 'Runtime.evaluate' && call.params.expression.includes('const initial =')).length, 2, 'reattaching must reapply the policy in the new session');
      } finally { harness.cleanup(); }
    });
  }
  await test('failed worker port policy blocks debugger resume', async () => {
    const harness = await workerHarness('worker', {
      profile: { ...profile, privacy: { ...profile.privacy, portScanProtect: true } },
      evaluate: (params) => params.expression.includes('const initial =') ? { exceptionDetails: { text: 'port policy failed' } } : {},
    });
    try {
      await assert.rejects(harness.startup, /port policy failed/);
      assert.equal(harness.item.fingerprintTargetSessions.size, 0);
      assert.equal(harness.commands.some((call) => call.method === 'Runtime.runIfWaitingForDebugger'), false);
    } finally { harness.cleanup(); }
  });
  for (const type of ['page', 'iframe', 'worker', 'shared_worker', 'service_worker']) {
    await test(`${type} shares access policy with headers before Fetch readiness and debugger resume`, async () => {
      const gate = deferred();
      const restricted = { ...profile, advanced: { ...profile.advanced, allowUrls: 'allowed.test' } };
      const harness = await workerHarness(type, { profile: restricted, fetch: () => gate.promise });
      try {
        await turn();
        assert.ok(harness.commands.some((call) => call.method === 'Fetch.enable'));
        assert.equal(harness.commands.some((call) => call.method === 'Runtime.runIfWaitingForDebugger'), false);
        harness.dispatch({ method: 'Fetch.requestPaused', sessionId: 'worker-session', params: {
          requestId: 'access-denied', resourceType: 'Fetch', request: { url: 'https://blocked.test/', method: 'GET', headers: {} },
        } });
        await turn();
        assert.ok(harness.commands.some((call) => call.method === 'Fetch.failRequest' && call.params.requestId === 'access-denied'));
        assert.equal(harness.commands.some((call) => call.method === 'Fetch.continueRequest' && call.params.requestId === 'access-denied'), false);
        gate.resolve({});
        await harness.startup;
        harness.engine.profiles = new Map([[profile.id, { ...restricted, advanced: { ...restricted.advanced, allowUrls: 'next.test' } }]]);
        harness.dispatch({ method: 'Fetch.requestPaused', sessionId: 'worker-session', params: {
          requestId: 'changed-policy', resourceType: 'Fetch', request: { url: 'https://allowed.test/', method: 'GET', headers: {} },
        } });
        await turn();
        assert.ok(harness.commands.some((call) => call.method === 'Fetch.failRequest' && call.params.requestId === 'changed-policy'), 'saved edits apply before a watcher sweep');
      } finally { gate.resolve({}); harness.cleanup(); }
    });
  }
  await test('access policy exempts only the actual managed start-page server', async () => {
    const harness = await workerHarness('page', { profile: { ...profile, advanced: { ...profile.advanced, allowUrls: 'allowed.test' } } });
    try {
      harness.engine.startPageServer = { server: {}, isStartPageUrl: (value) => new URL(value).origin === 'http://127.0.0.1:50326' };
      await harness.startup;
      for (const [requestId, url] of [['internal', 'http://127.0.0.1:50326/api/session'], ['different-port', 'http://127.0.0.1:50327/'], ['external-name', 'https://evil.test/openbrowser-start.html']]) {
        harness.dispatch({ method: 'Fetch.requestPaused', sessionId: 'worker-session', params: {
          requestId, resourceType: 'Fetch', request: { url, method: 'GET', headers: {} },
        } });
        await turn();
        assert.ok(harness.commands.some((call) => call.params.requestId === requestId && call.method === (requestId === 'internal' ? 'Fetch.continueRequest' : 'Fetch.failRequest')));
      }
      harness.engine.startPageServer.server = null;
      harness.dispatch({ method: 'Fetch.requestPaused', sessionId: 'worker-session', params: {
        requestId: 'stopped-server', resourceType: 'Fetch', request: { url: 'http://127.0.0.1:50326/', method: 'GET', headers: {} },
      } });
      await turn();
      assert.ok(harness.commands.some((call) => call.params.requestId === 'stopped-server' && call.method === 'Fetch.failRequest'));
    } finally { harness.cleanup(); }
  });
  await test('worker request interception failures never resume an unconfigured target', async () => {
    const harness = await workerHarness('worker', { fetch() { throw new Error('Fetch unavailable'); } });
    try {
      await assert.rejects(harness.startup, /Fetch unavailable/);
      assert.ok(harness.commands.some((call) => call.method === 'Target.closeTarget'));
      assert.ok(!harness.commands.some((call) => call.method === 'Runtime.runIfWaitingForDebugger'));
    } finally { harness.cleanup(); }
  });
  await test('failed target discovery cannot resolve an empty startup barrier', async () => {
    const harness = await workerHarness('worker', { discoveryFailure: true });
    try { await assert.rejects(harness.startup, /target fallback failed/); }
    finally { harness.cleanup(); }
  });
  await test('failed responses are released by the response handler without request-stage rewriting', async () => {
    const harness = await workerHarness('worker');
    try {
      await harness.startup;
      const before = harness.commands.length;
      await harness.dispatch({ method: 'Fetch.requestPaused', sessionId: 'worker-session', params: {
        requestId: 'failed-response', responseErrorReason: 'ConnectionRefused', request: { url: 'https://example.test/' },
      } });
      await turn();
      const commands = harness.commands.slice(before);
      assert.equal(commands.length, 1);
      assert.equal(commands[0].method, 'Fetch.continueRequest');
      assert.equal(commands[0].params.headers, undefined);
    } finally { harness.cleanup(); }
  });
  await test('page readiness is published only after Fetch setup and debugger resume', async () => {
    const gate = deferred(); const harness = await workerHarness('page', { fetch: (item) => { assert.ok(!item.fpAppliedTargets?.has('target')); return gate.promise; } });
    try {
      await turn(); assert.ok(!harness.item.fpAppliedTargets?.has('target'));
      gate.resolve({}); await harness.startup;
      assert.equal(harness.item.fpAppliedTargets.has('target'), true);
      assert.equal(harness.commands.at(-1).method, 'Runtime.runIfWaitingForDebugger');
    } finally { harness.cleanup(); }
  });
  await test('Firefox watcher stays on BiDi and never invokes the Chromium injection pass', async () => {
    const savedTimeout = global.setTimeout;
    let tick; let applies = 0;
    global.setTimeout = (fn) => { tick = fn; return 1; };
    const item = { profile, fingerprint: fp, engine: 'firefox', bidiConnection: { command: async () => ({ contexts: [{ url: 'about:blank' }] }) } };
    const engine = { running: new Map([[profile.id, item]]), applyRuntimeSettings() { applies += 1; }, emit() {} };
    try { lifecycle.startRunningWatch.call(engine, item); await tick(); assert.equal(applies, 0); }
    finally { global.setTimeout = savedTimeout; }
  });
  await test('Firefox keeps the last valid tabs while a large snapshot backs off and still detects a lost connection', async () => {
    const savedTimeout = global.setTimeout;
    const clock = global.performance;
    let tick, now = 0;
    const calls = [], reasons = [];
    const item = { profile, engine: 'firefox', sessionUrls: ['https://before.test/'], bidiConnection: {
      async command(method) {
        calls.push(method);
        if (method === 'session.status') return { ready: false };
        if (calls.length === 1) throw Object.assign(new Error('size limit'), { code: 'BIDI_RESPONSE_TOO_LARGE', method });
        return { contexts: [{ url: 'https://after.test/' }] };
      },
    } };
    const engine = { running: new Map([[profile.id, item]]), emit() {},
      async handleBrowserGone(_id, _item, reason) { reasons.push(reason); } };
    try {
      global.performance = { now: () => now };
      global.setTimeout = fn => { tick = fn; return 1; };
      lifecycle.startRunningWatch.call(engine, item);
      await tick(); await tick(); await tick();
      assert.deepEqual(calls, ['browsingContext.getTree', 'session.status', 'session.status']);
      assert.deepEqual(reasons, []);
      assert.deepEqual(item.sessionUrls, ['https://before.test/']);
      now += 31000;
      await tick();
      assert.deepEqual(item.sessionUrls, ['https://after.test/']);
      item.bidiConnection.closed = true;
      await tick(); await tick();
      assert.deepEqual(reasons, ['bidi-dead']);
    } finally { global.setTimeout = savedTimeout; global.performance = clock; }
  });
  await test('clearing a Firefox watch cancels only its probe and ignores a late reply', async () => {
    const socket = new EventTarget();
    socket.readyState = 1;
    socket.send = () => {};
    const opening = new BidiConnection('ws://127.0.0.1:12345', { socketFactory: () => socket }).open();
    socket.dispatchEvent(new Event('open'));
    const connection = await opening;
    const reply = (id, result) => socket.dispatchEvent(new MessageEvent('message', {
      data: JSON.stringify({ id, type: 'success', result }),
    }));
    const item = { profile, engine: 'firefox', bidiConnection: connection, sessionUrls: ['https://previous.test/'] };
    const engine = { running: new Map([[profile.id, item]]), emit() {} };
    const savedTimeout = global.setTimeout;
    let tick;
    try {
      for (const confirm of [false, true]) {
        global.setTimeout = fn => { tick = fn; return 1; };
        lifecycle.startRunningWatch.call(engine, item);
        global.setTimeout = savedTimeout;
        item.watchDeadTicks = confirm ? 1 : 0;
        const before = connection.successfulReplies;
        const watching = tick();
        const id = connection.nextId - 1;
        assert.equal(connection.pending.get(id).method, confirm ? 'session.status' : 'browsingContext.getTree');
        const other = connection.command('session.status');
        const peer = connection.nextId - 1;
        lifecycle.clearRunningWatch.call(engine, item);
        const cancelled = !connection.pending.has(id);
        assert.ok(connection.pending.has(peer), 'queries from another caller must survive');
        reply(id, confirm ? { ready: false } : { contexts: [{ url: 'https://stale.test/' }] });
        reply(peer, { ready: false });
        assert.deepEqual(await other, { ready: false });
        await watching;
        assert.ok(cancelled, 'a stopped watch must not occupy a pending command slot');
        assert.equal(connection.successfulReplies, before + 1, 'a stopped watch cannot prove fresh progress');
        assert.deepEqual(item.sessionUrls, ['https://previous.test/']);
        assert.equal(item.watchTimer, null);
        assert.equal(connection.pending.size, 0);
      }
    } finally {
      global.setTimeout = savedTimeout;
      lifecycle.clearRunningWatch.call(engine, item);
      connection.close();
    }
  });
  await test('a missed Firefox tab snapshot requires an independent liveness failure before shutdown', async () => {
    const savedTimeout = global.setTimeout;
    let tick, stalled = false;
    const calls = [], reasons = [];
    const item = { profile, engine: 'firefox', sessionUrls: ['https://last.test/'], bidiConnection: {
      async command(method, params, { timeout }) {
        calls.push([method, timeout]);
        if (method === 'session.status' && !stalled) return { ready: false };
        throw new Error('BiDi timeout: ' + method);
      },
    } };
    const engine = { running: new Map([[profile.id, item]]), emit() {},
      async handleBrowserGone(_id, _item, reason) { reasons.push(reason); } };
    try {
      global.setTimeout = fn => { tick = fn; return 1; };
      lifecycle.startRunningWatch.call(engine, item);
      await tick(); await tick();
      assert.deepEqual(calls, [['browsingContext.getTree', 2000], ['session.status', 5000]]);
      assert.equal(item.watchDeadTicks, 0);
      assert.deepEqual(reasons, []);
      assert.deepEqual(item.sessionUrls, ['https://last.test/']);
      stalled = true;
      await tick(); await tick();
      assert.deepEqual(calls.slice(-2), [['session.status', 2000], ['session.status', 5000]]);
      assert.deepEqual(reasons, ['bidi-dead']);
    } finally { global.setTimeout = savedTimeout; }
  });
  for (const engineName of ['chromium', 'firefox']) {
    await test(engineName + ' allows a single watch recheck only after fresh replies on the same connection', async () => {
      const saved = { timer: global.setTimeout, browserSocket: cdp.browserSocket };
      const firefox = engineName === 'firefox';
      const endpoint = 'ws://127.0.0.1:12345/devtools/browser/watch';
      try {
        for (const scenario of ['recover', 'persistent', 'stale', 'replacement', 'closed', 'failure', 'mismatch', 'no-pid']) {
          const reasons = [];
          let tick, count = 0;
          global.setTimeout = fn => { tick = fn; return 1; };
          const connection = { webSocketUrl: endpoint, successfulReplies: 5, async command(method) {
            count++;
            if (scenario === 'recover' && count === 3) return firefox ? { ready: false } : {
              targetInfos: [{ type: 'page', targetId: 't', url: 'https://live.test/' }],
            };
            if (count >= 2) {
              if (scenario !== 'stale') this.successfulReplies++;
              if (scenario === 'closed') this.closed = true;
              if (scenario === 'replacement') {
                if (firefox) item.bidiConnection = { ...this };
                else item.workerFingerprintConnection = { ...this };
              }
            }
            if (scenario === 'failure' || (firefox && scenario === 'mismatch')) throw Error('broken transport');
            throw Object.assign(Error('missed watch reply'), {
              code: firefox ? 'BIDI_COMMAND_TIMEOUT' : 'CDP_COMMAND_TIMEOUT', method,
            });
          } };
          const item = { profile, engine: engineName, pid: scenario === 'no-pid' ? undefined : process.pid,
            port: 12345, sessionUrls: ['https://previous.test/'],
            ...(firefox ? { bidiConnection: connection } : { cdpConnection: connection, workerFingerprintConnection: connection }) };
          cdp.browserSocket = async () => {
            if (scenario === 'mismatch') return endpoint + '-other';
            throw Error('CDP HTTP timeout');
          };
          const engine = { running: new Map([[profile.id, item]]), emit() {},
            async handleBrowserGone(_id, _item, reason) { reasons.push(reason); } };
          try {
            lifecycle.startRunningWatch.call(engine, item);
            await tick();
            assert.equal(item.watchDeadTicks, 1);
            connection.successfulReplies++;
            await tick();
            assert.deepEqual(item.sessionUrls, ['https://previous.test/']);
            if (scenario === 'recover' || scenario === 'persistent') {
              assert.deepEqual(reasons, []);
              assert.equal(item.watchDeadTicks, 2, 'a reply is not a valid snapshot');
              await tick();
              if (scenario === 'recover') {
                assert.equal(item.watchDeadTicks, 0);
                assert.deepEqual(reasons, []);
                continue;
              }
            }
            assert.deepEqual(reasons, [firefox ? 'bidi-dead' : 'cdp-dead'], scenario);
          } finally { lifecycle.clearRunningWatch.call(engine, item); }
        }
      } finally {
        global.setTimeout = saved.timer;
        cdp.browserSocket = saved.browserSocket;
      }
    });
  }
  await test('Firefox watcher cleans up a live process with a closed BiDi connection', async () => {
    const savedTimeout = global.setTimeout;
    let tick;
    global.setTimeout = (fn) => { tick = fn; return 1; };
    const item = { profile, fingerprint: fp, engine: 'firefox', bidiConnection: { closed: true } };
    const reasons = [];
    const engine = { running: new Map([[profile.id, item]]),
      async handleBrowserGone(_id, _item, reason) { reasons.push(reason); }, emit() {} };
    try {
      lifecycle.startRunningWatch.call(engine, item);
      await tick();
      assert.deepEqual(reasons, []);
      await tick();
      assert.deepEqual(reasons, ['bidi-dead']);
    } finally { global.setTimeout = savedTimeout; }
  });
  await test('clearing a running watcher prevents in-flight probes from scheduling another tick', async () => {
    const saved = { timeout: global.setTimeout, clearTimeout: global.clearTimeout, tabs: cdp.tabs, json: cdp.json };
    const timers = [];
    let probeSignal, versionLookups = 0;
    global.setTimeout = (fn) => { timers.push(fn); return timers.length; };
    global.clearTimeout = () => {};
    cdp.tabs = (_port, { signal }) => {
      probeSignal = signal;
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    };
    cdp.json = async () => { versionLookups++; return {}; };
    const item = { profile, engine: 'chromium', port: 12345, sessionUrls: ['about:blank'] };
    const engine = { running: new Map([[profile.id, item]]), emit() {} };
    try {
      lifecycle.startRunningWatch.call(engine, item);
      const previous = timers[0]();
      lifecycle.startRunningWatch.call(engine, item);
      assert.equal(timers.length, 1, 'a polling watcher is still active');
      lifecycle.clearRunningWatch.call(engine, item);
      lifecycle.startRunningWatch.call(engine, item);
      assert.equal(probeSignal.aborted, true);
      await previous;
      assert.equal(timers.length, 2);
      assert.equal(versionLookups, 0);
      assert.deepEqual(item.sessionUrls, ['about:blank']);
    } finally { global.setTimeout = saved.timeout; global.clearTimeout = saved.clearTimeout; cdp.tabs = saved.tabs; cdp.json = saved.json; }
  });
  await test('Chromium watcher skips all debug requests once the browser PID is gone', async () => {
    const saved = { timeout: global.setTimeout, kill: process.kill, tabs: cdp.tabs, json: cdp.json };
    let tick, requests = 0;
    global.setTimeout = fn => { tick = fn; return 1; };
    process.kill = () => { throw Object.assign(new Error('fixture exited'), { code: 'ESRCH' }); };
    cdp.tabs = cdp.json = async () => { requests++; return []; };
    const item = { profile, engine: 'chromium', port: 12345, pid: 999999 };
    const reasons = [];
    const engine = { running: new Map([[profile.id, item]]), async handleBrowserGone(_id, _item, reason) { reasons.push(reason); } };
    try {
      lifecycle.startRunningWatch.call(engine, item);
      await tick();
      assert.equal(requests, 0);
      assert.deepEqual(reasons, ['process-exit']);
    } finally { global.setTimeout = saved.timeout; process.kill = saved.kill; cdp.tabs = saved.tabs; cdp.json = saved.json; }
  });
  await test('Chromium watcher requires consecutive confirmed empty lists before closing', async () => {
    const saved = { timeout: global.setTimeout, json: cdp.json, tabs: cdp.tabs };
    let tick, listError = false, stops = 0, applies = 0, versionLookups = 0;
    global.setTimeout = (fn) => { tick = fn; return 1; };
    cdp.json = async () => { versionLookups += 1; return {}; };
    cdp.tabs = async () => {
      if (listError) throw new Error('CDP tab list timeout');
      return [];
    };
    const item = { profile, fingerprint: fp, engine: 'chromium', port: 12345 };
    const engine = { running: new Map([[profile.id, item]]),
      async stop() { stops += 1; }, async applyRuntimeSettings() { applies += 1; }, emit() {} };
    try {
      lifecycle.startRunningWatch.call(engine, item);
      await tick();
      assert.equal(item.watchEmptyTicks, 1);
      assert.equal(versionLookups, 0);
      listError = true;
      await tick(); await tick(); await tick();
      assert.equal(stops, 0);
      assert.equal(applies, 0);
      assert.equal(versionLookups, 3);
      listError = false;
      await tick();
      assert.equal(stops, 0);
      await tick();
      assert.equal(stops, 1);
    } finally { global.setTimeout = saved.timeout; cdp.json = saved.json; cdp.tabs = saved.tabs; }
  });
  await test('Chromium watcher reads only the owned browser and ignores hidden or non-page targets', async () => {
    const saved = { timeout: global.setTimeout, tabs: cdp.tabs, browserSocket: cdp.browserSocket };
    let tick, httpReads = 0;
    const observed = [], commands = [];
    global.setTimeout = fn => { tick = fn; return 1; };
    cdp.tabs = cdp.browserSocket = async () => { httpReads++; throw new Error('unrelated HTTP listener'); };
    const endpoint = 'ws://127.0.0.1:12345/devtools/browser/owned';
    const item = { profile, fingerprint: fp, engine: 'chromium', port: 12345,
      cdpConnection: { webSocketUrl: endpoint, async command() { assert.fail('a healthy worker connection should be reused'); } },
      workerFingerprintConnection: { webSocketUrl: endpoint, async command(method, params, { timeout, signal, trackTimeouts }) {
        assert.equal(signal, item.watchController.signal);
        assert.equal(trackTimeouts, false);
        commands.push([method, params, timeout]);
        return { targetInfos: [
          { type: 'page', targetId: 'owned', url: 'https://example.test/' },
          { type: 'page', targetId: 'hidden', subtype: 'prerender' },
          { type: 'worker', targetId: 'worker' },
        ] };
      } },
    };
    const engine = { running: new Map([[profile.id, item]]), emit() {},
      async applyRuntimeSettings(_port, _profile, _fp, { observedTabs }) { observed.push(...observedTabs); } };
    try {
      lifecycle.startRunningWatch.call(engine, item);
      await tick();
      assert.deepEqual(commands, [['Target.getTargets', { filter: [{ type: 'page' }] }, 2500]]);
      assert.deepEqual(observed.map(tab => [tab.id, tab.webSocketDebuggerUrl]), [['owned', 'ws://127.0.0.1:12345/devtools/page/owned']]);
      assert.equal(httpReads, 0);
      assert.equal(item.watchDeadTicks, 0);
    } finally { global.setTimeout = saved.timeout; cdp.tabs = saved.tabs; cdp.browserSocket = saved.browserSocket; }
  });
  await test('Chromium watcher discards an HTTP list if the listener changed before or during the read', async () => {
    const saved = { timeout: global.setTimeout, tabs: cdp.tabs, browserSocket: cdp.browserSocket };
    let tick;
    global.setTimeout = fn => { tick = fn; return 1; };
    const owned = 'ws://127.0.0.1:12345/devtools/browser/owned';
    const foreign = 'ws://127.0.0.1:12345/devtools/browser/foreign';
    try {
      for (const endpoints of [[foreign], [owned, foreign], [owned, owned]]) {
        const result = { lists: 0, endpoints: 0, runtime: 0 };
        const item = { profile, fingerprint: fp, engine: 'chromium', port: 12345, cdpConnection: {
          webSocketUrl: owned, async command() { throw new Error('GetTargets unsupported'); },
        } };
        cdp.tabs = async (_port, { signal }) => { signal.throwIfAborted(); result.lists++; return [{ id: 'page', url: 'about:blank' }]; };
        cdp.browserSocket = async (_port, { signal }) => { signal.throwIfAborted(); return endpoints[result.endpoints++]; };
        const engine = { running: new Map([[profile.id, item]]), async applyRuntimeSettings() { result.runtime++; }, emit() {} };
        lifecycle.startRunningWatch.call(engine, item);
        await tick();
        const valid = endpoints.every(endpoint => endpoint === owned);
        assert.equal(result.runtime, valid ? 1 : 0);
        assert.equal(result.lists, endpoints[0] === owned ? 1 : 0);
        assert.equal(result.endpoints, endpoints.length);
        assert.equal(item.watchDeadTicks, valid ? 0 : 1);
        assert.equal(item.sessionTabUrlsByTarget?.has('page') || false, valid);
      }
    } finally { global.setTimeout = saved.timeout; cdp.tabs = saved.tabs; cdp.browserSocket = saved.browserSocket; }
  });
  await test('an obsolete watcher failure cannot report or stop a restarted profile', async () => {
    const saved = { timeout: global.setTimeout, tabs: cdp.tabs };
    let tick, reject, stops = 0;
    const events = [];
    const pending = new Promise((_resolve, fail) => { reject = fail; });
    global.setTimeout = (fn) => { tick = fn; return 1; };
    cdp.tabs = async () => [{ id: 'page', url: 'about:blank' }];
    const item = { profile, fingerprint: fp, engine: 'chromium', port: 12345 };
    const engine = {
      running: new Map([[profile.id, item]]),
      applyRuntimeSettings: () => pending,
      async handleBrowserGone() { stops += 1; },
      emit(event) { events.push(event); },
    };
    try {
      lifecycle.startRunningWatch.call(engine, item);
      await tick();
      assert.equal(item.fpEnsureBusy, true);
      engine.running.set(profile.id, { ...item, port: 12346 });
      reject(new Error('old page connection closed'));
      await turn();
      assert.equal(stops, 0);
      assert.deepEqual(events, []);
      assert.equal(item.cdpError, undefined);
    } finally { global.setTimeout = saved.timeout; cdp.tabs = saved.tabs; }
  });
  await test('BiDi repeated opens share one socket and constructor failures close transport state', async () => {
    let sockets = 0;
    class Socket extends EventTarget { constructor() { super(); queueMicrotask(() => this.dispatchEvent(new Event('open'))); } close() {} }
    const connection = new BidiConnection('ws://127.0.0.1:12345', { socketFactory() { sockets += 1; return new Socket(); } });
    await Promise.all([connection.open(), connection.open()]); assert.equal(sockets, 1); connection.close();
    const failed = new BidiConnection('ws://127.0.0.1:12345', { socketFactory() { throw new Error('factory failed'); } });
    await assert.rejects(failed.open(), /factory failed/); assert.equal(failed.closed, true);
  });
  for (const step of ['target discovery', 'initial target barrier']) {
    await test(`cancelling Chromium ${step} closes its setup connection`, async () => {
      const controller = new AbortController();
      const reason = Object.assign(new Error('fixture close'), { code: 'BROWSER_START_CANCELLED' });
      const reached = deferred(), reply = Promise.withResolvers();
      let closed = false, fallbacks = 0;
      const behavior = {
        signal: controller.signal,
        close() { closed = true; if (step === 'target discovery') reply.reject(Error('socket closed')); },
        onFallback() { fallbacks++; },
      };
      if (step === 'target discovery') behavior.getTargets = () => { reached.resolve(); return reply.promise; };
      else behavior.onAutoAttach = reached.resolve;
      const fixture = await workerHarness('page', behavior);
      try {
        const rejected = assert.rejects(fixture.startup, error => error === reason);
        await Promise.race([reached.promise, fixture.startup.then(() => assert.fail('setup completed without an initial target'))]);
        controller.abort(reason);
        assert.equal(closed, true);
        await Promise.race([rejected, turn().then(() => assert.fail('setup could not be cancelled immediately'))]);
        assert.equal(fallbacks, 0);
        assert.equal(fixture.item.workerFingerprintConnection, null);
        assert.equal(fixture.item.fingerprintSessionStates.size, 0);
        assert.ok(!fixture.engine.stopped, 'explicit cancellation does not signal unexpected disconnect');
      } finally { fixture.cleanup(); }
    });
  }
  await test('cancelling Chromium verification releases the probe waiter and ignores a late mismatch', async () => {
    const saved = { tabs: cdp.tabs, call: cdp.call };
    const controller = new AbortController();
    const reason = Object.assign(new Error('fixture close'), { code: 'BROWSER_START_CANCELLED' });
    const dispatched = deferred(), lateReply = deferred();
    const tab = { id: 'initial', url: 'about:blank', webSocketDebuggerUrl: 'ws://127.0.0.1:12345/devtools/page/initial' };
    const previousTime = Date.now();
    const engine = {
      deliveryVerificationFailures: new Map([[profile.id, 1]]),
      deliveryVerificationFailureTimestamps: new Map([[profile.id, previousTime]]),
    };
    cdp.tabs = async (_port, options) => { assert.equal(options.signal, controller.signal); return [tab]; };
    cdp.call = (_url, _method, _params, { signal }) => {
      assert.equal(signal, controller.signal);
      dispatched.resolve();
      return waitForLaunchProbe(lateReply.promise, signal);
    };
    try {
      const item = { port: 12345, fpAppliedTargets: new Set([tab.id]) };
      const verification = injection.verifyStartupFingerprintDelivery.call(engine, item, profile, fp, { signal: controller.signal });
      const rejected = assert.rejects(verification, error => error === reason);
      await Promise.race([dispatched.promise, verification.then(() => assert.fail('probe did not dispatch'))]);
      controller.abort(reason);
      await Promise.race([rejected, turn().then(() => assert.fail('probe must cancel while the reply is pending'))]);
      lateReply.resolve({ result: { value: { platform: 'incorrect' } } });
      await turn();
      assert.equal(engine.deliveryVerificationFailures.get(profile.id), 1);
      assert.equal(engine.deliveryVerificationFailureTimestamps.get(profile.id), previousTime);
    } finally {
      lateReply.resolve({});
      Object.assign(cdp, saved);
    }
  });
  for (const phase of ['pre-startpage', 'post-startpage']) {
    await test(`cancelling Chromium ${phase} retires the pending page operation`, async () => {
      const saved = { tabs: cdp.tabs, connect: cdp.connect };
      const controller = new AbortController();
      const reason = Object.assign(new Error('fixture close'), { code: 'BROWSER_START_CANCELLED' });
      const dispatched = deferred(), lateReply = deferred(), commands = [];
      const tab = { id: 'initial', url: 'about:blank', webSocketDebuggerUrl: 'ws://127.0.0.1:12345/devtools/page/initial' };
      let reads = 0;
      const post = phase === 'post-startpage';
      const stalledMethod = post ? 'Runtime.evaluate' : 'Page.enable';
      const connection = { async command(method, _params, { signal }) {
        assert.equal(signal, controller.signal);
        commands.push(method);
        if (method !== stalledMethod) return {};
        dispatched.resolve();
        return waitForLaunchProbe(lateReply.promise, signal);
      } };
      const applied = new Set(post ? [tab.id] : []);
      const item = { port: 12345, fpAppliedTargets: applied };
      if (post) {
        item.workerFingerprintConnection = connection;
        item.fingerprintTargetSessions = new Map([['session', { targetId: tab.id, type: 'page' }]]);
      }
      cdp.tabs = async (_port, { signal }) => { assert.equal(signal, controller.signal); reads++; return [tab]; };
      cdp.connect = async (_url, { signal }) => { assert.equal(signal, controller.signal); return connection; };
      try {
        const applying = runtime.applyRuntimeSettings.call({ networkInfo: new Map() }, item.port, profile, fp,
          { trackOn: item, appliedTargetIds: applied, phase, verifyApplied: post, signal: controller.signal });
        const rejected = assert.rejects(applying, error => error === reason);
        await Promise.race([dispatched.promise, applying.then(() => assert.fail('no page command was sent'))]);
        assert.equal(commands.at(-1), stalledMethod);
        const before = [...commands];
        controller.abort(reason);
        await Promise.race([rejected, turn().then(() => assert.fail('page setup did not cancel promptly'))]);
        lateReply.resolve({ result: { value: liveFor() } });
        await turn();
        assert.deepEqual(commands, before);
        assert.equal(reads, 1, 'cancelled commands do not start a new target discovery');
        assert.equal(applied.has(tab.id), post, 'cancelled operations do not change verification markers');
      } finally {
        lateReply.resolve({});
        Object.assign(cdp, saved);
      }
    });
  }
  await test('post-navigation verification shares one tab listing and refreshes only the same local document', async () => {
    const saved = { tabs: cdp.tabs, call: cdp.call };
    const internal = 'http://127.0.0.1:50326/?pid=fixture';
    const external = 'https://example.test/';
    const tabs = [
      { url: internal, webSocketDebuggerUrl: 'ws://localhost/local' },
      { url: internal, webSocketDebuggerUrl: 'ws://localhost/navigated' },
      { url: external, webSocketDebuggerUrl: 'ws://localhost/external' },
    ];
    const pending = new Map([
      ['ws://localhost/local', { href: internal, document: { title: 'local' }, phases: [] }],
      ['ws://localhost/navigated', { href: external, document: { title: 'external' }, phases: [] }],
    ]);
    let reads = 0, verified = false;
    const calls = [];
    const engine = { ...startPage, async applyRuntimeSettings(_port, _profile, _fp, options) {
      assert.equal(options.observedTabs, tabs);
      assert.equal(options.verifyApplied, true);
      verified = true;
    } };
    cdp.tabs = async () => { reads++; return tabs; };
    cdp.call = async (socket, method, params) => {
      assert.equal(verified, true);
      calls.push([socket, method]);
      const page = pending.get(socket);
      vm.runInNewContext(params.expression, { document: page.document, location: { href: page.href },
        window: { __openbrowserCollectFingerprint: phase => page.phases.push(phase) } });
    };
    try {
      await injection.ensureStartPageFingerprint.call(engine, { port: 12345 }, profile, fp);
      assert.equal(verified, true);
      assert.equal(reads, 1);
      assert.deepEqual(calls, [...pending.keys()].map(socket => [socket, 'Runtime.evaluate']));
      assert.equal(pending.get('ws://localhost/local').document.title, engine.envWindowTitle(profile));
      assert.deepEqual(pending.get('ws://localhost/local').phases, ['post-inject']);
      assert.equal(pending.get('ws://localhost/navigated').document.title, 'external');
      assert.deepEqual(pending.get('ws://localhost/navigated').phases, []);
    } finally { Object.assign(cdp, saved); }
  });
  await test('clearing a running item cancels an outstanding extension page scan and prevents late close commands', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-extension-stop-'));
    fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ action: { default_popup: 'popup.html' } }));
    const installed = [{ path: root, chromeExtensionId: 'fixture' }];
    const item = { startupExtensionGuardController: new AbortController() };
    const { signal } = item.startupExtensionGuardController;
    const commands = [], events = [];
    const sent = deferred(), late = deferred();
    const connection = {
      command(method, _params, timeout, options) {
        assert.equal(options.signal, signal);
        assert.ok(timeout > 0 && timeout <= 1000);
        commands.push(method);
        sent.resolve();
        return waitForLaunchProbe(late.promise, signal);
      },
    };
    try {
      const scanning = startPage.suppressStartupExtensionPages.call({ emit: event => events.push(event) }, connection, installed,
        { durationMs: 1000, signal });
      const cancelled = assert.rejects(scanning, error => error === signal.reason);
      await sent.promise;
      lifecycle.clearRunningWatch.call({}, item);
      await cancelled;
      late.resolve({ targetInfos: [{ targetId: 'late', type: 'page', url: 'chrome-extension://fixture/open.html' }] });
      await turn();
      assert.deepEqual(commands, ['Target.getTargets']);
      assert.deepEqual(events, []);
      assert.equal(item.startupExtensionGuardController, null);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  for (const fault of ['inject', 'verify', 'probe']) {
    await test(`Chromium ${fault} failure rejects startup and kills its process without navigation`, () => startupHarness(fault));
  }
  await test('cancelling Chromium during the probe uses normal cleanup and emits a cancellation receipt', () => startupHarness('cancel-probe'));
  for (const stage of ['version', 'cookie', 'extension']) {
    await test(`Chromium cancellation interrupts an unacknowledged startup ${stage} command`, () => startupHarness(`cancel-${stage}`));
  }
  await test('Chromium cancelled during pre-injection closes without navigation', () => startupHarness('cancel-pre'));
  await test('Chromium cancelled after navigation closes without reporting injection failure', () => startupHarness('cancel-post'));
  await test('Chromium closes an unconfirmed registration without retrying the same target', () => startupHarness('registration'));
  await test('seed persistence failure stops Chromium before process spawn and releases launch resources', () => startupHarness('seed'));
  await test('verified Chromium startup navigates and starts its watcher', () => startupHarness(null));
  await test('a stale Chromium kernel record blocks injection and navigation', () => startupHarness('runtime-version'));
  await test('contradictory Chromium configuration is rejected before process spawn', () => startupHarness('config'));
  await test('invalid website rules are rejected before Chromium process spawn or resource acquisition', () => startupHarness('url-config'));
  console.log(`fingerprint-delivery-boundaries-selftest: OK ${count}/${count}`);
})().catch((error) => { console.error(error); process.exitCode = 1; });
