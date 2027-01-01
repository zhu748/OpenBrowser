'use strict';

const { LIVE_PROBE_EXPRESSION } = require('../fingerprint/delivery-probe');
const assert = require('node:assert/strict');
const { getEventListeners } = require('node:events');
const { buildFirefoxFingerprint, initializeFirefoxFingerprint, navigateFirefoxContext, navigateFirefoxStartup } = require('../firefox-fingerprint');
const { navigateFirefox } = require('../browser-control');
const { openLaunch } = require('../../rebuild/host-actions');
const { BidiConnection } = require('../../network/bidi-connection');

const profile = { id: 'firefox-contexts', os: 'Windows', engine: 'firefox', privacy: {
  fontListMode: 'real', timezoneMode: 'custom', timezone: 'Asia/Shanghai',
} };
const fingerprint = buildFirefoxFingerprint(profile, '145.0.1');
fingerprint.dynamicConfig.geoposition = { latitude: 31.2, longitude: 121.5, accuracy: 10 };
const deferred = () => { let resolve;const promise = new Promise((done) => { resolve = done; });return { promise, resolve }; };
const turn = () => new Promise((resolve) => setImmediate(resolve));
const remote = (value) => {
  if (value === null) return { type: 'null' };
  if (Array.isArray(value)) return { type: 'array', value: value.map(remote) };
  if (typeof value === 'object') return { type: 'object', value: Object.entries(value).map(([key, entry]) => [key, remote(entry)]) };
  return { type: typeof value, value };
};
const live = {
  platform: fingerprint.platform, userAgent: fingerprint.userAgent, hardwareConcurrency: fingerprint.hardwareConcurrency,
  languages: fingerprint.languages, timezone: fingerprint.timezone, vendor: '', screenWidth: fingerprint.screen.width,
  screenHeight: fingerprint.screen.height, devicePixelRatio: fingerprint.screen.devicePixelRatio,
};
function fixture(behavior = {}) {
  const calls = [], notifications = [];
  const connection = { onEvent: behavior.previousEvent, async command(method, params = {}) {
    calls.push({ method, params });
    if (method.startsWith('emulation.')) return behavior.emulate?.(method, params) || {};
    if (method === 'browsingContext.setViewport') return behavior.viewport?.(params) || {};
    if (method === 'permissions.setPermission') return behavior.permission?.(params) || {};
    if (method === 'browsingContext.getTree') return behavior.tree?.(params) || { contexts: [{ context: 'initial', url: 'about:blank' }] };
    if (method === 'script.addPreloadScript') return { script: 'preload' };
    if (method === 'script.evaluate') return { type: 'success', result: params.expression.includes(LIVE_PROBE_EXPRESSION)
      ? remote(behavior.probe?.(params) || live) : { type: 'undefined' } };
    if (method === 'browsingContext.navigate') return behavior.navigate?.(params) || {};
    if (method === 'browsingContext.create') {
      if (behavior.emitCreated !== false) {
        const task = connection.onEvent({ method: 'browsingContext.contextCreated', params: { context: 'second', parent: null } }, connection);
        task.catch(() => {});notifications.push(task);
      }
      return { context: 'second' };
    }
    return {};
  } };
  const emit = (method, params) => connection.onEvent({ method, params }, connection);
  return { connection, calls, notifications, emit, initialize: () => initializeFirefoxFingerprint(connection,
    behavior.geoPermission ? { ...fingerprint, geoPermission: behavior.geoPermission } : fingerprint, profile) };
}
let passed = 0;
async function test(name, run) { await run();passed += 1;console.log('PASS ' + name); }

function defaultContextFixture({ contexts, emulate, viewport, location = false } = {}) {
  const current = buildFirefoxFingerprint(profile, '162.0');
  if (location) current.dynamicConfig.geoposition = fingerprint.dynamicConfig.geoposition;
  const h = fixture({
    tree: () => ({ contexts: contexts || [{ context: 'initial', userContext: 'default' }] }),
    probe: () => ({ ...live, userAgent: current.userAgent, hardwareConcurrency: current.hardwareConcurrency }),
    emulate, viewport,
  });
  h.initialize = () => initializeFirefoxFingerprint(h.connection, current, profile, {
    installWorkerFilter: async () => ({ documentStart: true }),
  });
  h.settings = () => h.calls.filter(c => c.method.startsWith('emulation.') || c.method === 'browsingContext.setViewport');
  h.created = (context, userContext, parent = null) =>
    h.emit('browsingContext.contextCreated', { context, userContext, parent });
  return h;
}

(async () => {
  await test('default tabs share fixed settings while location stays scoped to each tab', async () => {
    const h = defaultContextFixture({ location: true });
    await h.initialize();
    for (let i = 0; i < 32; i++) {
      const context = 't' + i;
      await h.created(context, 'default');
      await h.created('frame-' + i, 'default', context);
      await h.emit('browsingContext.contextDestroyed', { context });
    }
    const geo = 'emulation.setGeolocationOverride';
    const fixed = h.settings().filter(c => c.method !== geo);
    assert.deepEqual(fixed.map(c => c.method), [
      'emulation.setUserAgentOverride', 'emulation.setTimezoneOverride',
      'emulation.setScreenSettingsOverride', 'browsingContext.setViewport',
    ]);
    for (const { params } of fixed) {
      assert.deepEqual(params.userContexts, ['default']);
      assert.ok(!('contexts' in params) && !('context' in params));
    }
    assert.deepEqual(h.settings().filter(c => c.method === geo).map(c => c.params.contexts),
      [['initial'], ...Array.from({ length: 32 }, (_, i) => ['t' + i])]);
  });
  await test('only confirmed default tabs may reuse the initial user context', async () => {
    const h = defaultContextFixture();
    await h.initialize();
    await h.created('other', 'container');
    await h.created('unknown', undefined);
    await navigateFirefoxContext(h.connection, 'before-event', 'about:blank');
    await h.created('before-event', 'default');
    await h.created('known', 'default');
    const perTab = h.settings().slice(4);
    assert.equal(perTab.length, 12);
    for (const id of ['other', 'unknown', 'before-event']) {
      assert.equal(perTab.filter(c => c.params.context === id || c.params.contexts?.[0] === id).length, 4);
    }
    const mixed = defaultContextFixture({ contexts: [
      { context: 'initial', userContext: 'default' }, { context: 'other', userContext: 'container' },
    ] });
    await mixed.initialize();
    await mixed.created('new', 'default');
    assert.ok(mixed.settings().every(c => !c.params.userContexts && (c.params.contexts || c.params.context)));
    assert.ok(mixed.settings().some(c => c.params.context === 'new'));
  });
  await test('a rejected user context falls back only for that method, without widening the scope', async () => {
    const rejectScope = params => {
      if (params.userContexts) throw Object.assign(new Error('unsupported scope'), { code: 'invalid argument' });
    };
    const h = defaultContextFixture({
      emulate(method, params) { if (method === 'emulation.setTimezoneOverride') rejectScope(params); },
      viewport: rejectScope,
    });
    await h.initialize();
    await h.created('new', 'default');
    const perTab = h.settings().filter(c => !c.params.userContexts);
    assert.deepEqual(perTab.map(c => c.params.contexts?.[0] || c.params.context), ['initial', 'initial', 'new', 'new']);
    assert.deepEqual(perTab.map(c => c.method), [
      'emulation.setTimezoneOverride', 'browsingContext.setViewport',
      'emulation.setTimezoneOverride', 'browsingContext.setViewport',
    ]);
    assert.equal(h.settings().length, 8);
    const failure = defaultContextFixture({ viewport() { throw new Error('session disconnected'); } });
    await assert.rejects(failure.initialize(), /session disconnected/);
  });
  await test('document registration belongs to exactly one Firefox delivery path', async () => {
    const current = buildFirefoxFingerprint(profile, '162.0');
    for (const [fp, accepted, expected] of [
      [current, true, 'extension'], [current, false, 'bidi'], [fingerprint, true, 'bidi'],
    ]) {
      let source, missing = false;
      const h = fixture({ probe: () => missing
        ? { probeError: 'missing document', installationMissing: true }
        : { ...live, userAgent: fp.userAgent, hardwareConcurrency: fp.hardwareConcurrency } });
      const result = await initializeFirefoxFingerprint(h.connection, fp, profile, {
        installWorkerFilter: async script => { source = script;return { documentStart: accepted }; },
      });
      assert.equal(result.capabilities.documentDelivery, expected);
      assert.equal(h.calls.filter(call => call.method === 'script.addPreloadScript').length, expected === 'extension' ? 0 : 1);
      assert.equal(result.preload, expected === 'extension' ? undefined : 'preload');
      assert.equal(typeof source, fp === current ? 'string' : 'undefined');
      if (expected !== 'extension') continue;
      assert.ok(source.length > 0);
      await navigateFirefoxContext(h.connection, 'initial', 'about:blank');
      const blank = h.calls.at(-1).params.expression;
      assert.ok(blank.includes(source));
      assert.ok(blank.indexOf('location.href') < blank.indexOf(source));
      await navigateFirefoxContext(h.connection, 'initial', 'https://example.test/');
      const web = h.calls.at(-1).params.expression;
      assert.match(web, /documentInstalled/);
      assert.ok(!web.includes(source), 'web navigations verify the document without replaying the source');
      missing = true;
      await assert.rejects(navigateFirefoxContext(h.connection, 'initial', 'https://example.test/next'), /missing document/);
    }
  });
  for (const outcome of ['success', 'failure', 'cancel']) {
    await test('local file registration is scoped and retired on ' + outcome, async () => {
      const current = buildFirefoxFingerprint(profile, '159.0');
      const h = fixture({
        probe: () => ({ ...live, userAgent: current.userAgent, hardwareConcurrency: current.hardwareConcurrency }),
        navigate: () => { if (outcome === 'failure') throw new Error('load failed'); },
      });
      await initializeFirefoxFingerprint(h.connection, current, profile, {
        installWorkerFilter: async () => ({ documentStart: true }),
      });
      const signal = new AbortController(), started = deferred(), reply = deferred();
      const send = h.connection.command;
      h.connection.command = async (method, params, budget) => {
        const result = await send(method, params, budget);
        if (method !== 'script.addPreloadScript') return result;
        started.resolve(params);
        return reply.promise;
      };
      const visit = navigateFirefoxContext(h.connection, 'initial', 'file:///tmp/fixture.html', { signal: signal.signal });
      const registration = await started.promise;
      assert.deepEqual(registration.contexts, ['initial']);
      assert.ok(registration.functionDeclaration.includes("location.protocol === 'file:'"));
      assert.ok(!h.calls.some(call => call.method === 'browsingContext.navigate'));
      if (outcome === 'cancel') {
        signal.abort();
        await assert.rejects(visit, { name: 'AbortError' });
      }
      reply.resolve({ script: 'only-this-file' });
      if (outcome === 'failure') await assert.rejects(visit, /load failed/);
      if (outcome === 'success') await visit;
      await turn();
      assert.equal(h.calls.filter(call => call.method === 'browsingContext.navigate').length, outcome === 'cancel' ? 0 : 1);
      assert.deepEqual(h.calls.filter(call => call.method === 'script.removePreloadScript').map(call => call.params),
        [{ script: 'only-this-file' }]);
    });
  }
  await test('only the initial Firefox handshake gets the longer startup budget and is never replayed', async () => {
    const h = fixture();
    const handshake = deferred(), calls = [];
    const command = h.connection.command;
    h.connection.command = (method, params, timeout) => {
      calls.push({ method, timeout });
      return method === 'session.new' ? handshake.promise : command(method, params, timeout);
    };
    const startup = h.initialize();
    await turn();
    assert.deepEqual(calls, [{ method: 'session.new', timeout: 20000 }]);
    handshake.resolve({});
    await startup;
    assert.equal(calls.filter(call => call.method === 'session.new').length, 1);
    assert.ok(calls.slice(1).every(call => call.timeout !== 20000));
    const refused = fixture();
    let attempts = 0;
    refused.connection.command = async method => {
      assert.equal(method, 'session.new');
      attempts++;
      throw new Error('handshake failed');
    };
    await assert.rejects(refused.initialize(), /handshake failed/);
    assert.equal(attempts, 1);
  });
  await test('native permission setup precedes startup navigation and is shared by same-origin tabs', async () => {
    const h = fixture({ geoPermission: 'granted' });const initialized = await h.initialize();
    await navigateFirefoxStartup(h.connection, initialized.context, ['https://one.test/a', 'https://one.test/b']);
    const permissions = h.calls.filter(call => call.method === 'permissions.setPermission');
    assert.deepEqual(permissions, [{ method: 'permissions.setPermission', params: { descriptor: { name: 'geolocation' }, state: 'granted', origin: 'https://one.test' } }]);
    assert.ok(h.calls.indexOf(permissions[0]) < h.calls.findIndex(call => call.method === 'browsingContext.navigate'));
  });
  await test('concurrent permissions belong to a Firefox container and origin, including before contextCreated', async () => {
    const gate = deferred();
    const h = fixture({
      geoPermission: 'granted',
      tree: ({ root }) => ({ contexts: root ? [{ context: root, userContext: 'work' }]
        : [{ context: 'initial', userContext: 'default' }, { context: 'other', userContext: 'work' }] }),
      permission: params => params.userContext === 'work' ? gate.promise : {},
    });
    await h.initialize();
    await h.emit('browsingContext.contextCreated', { context: 'second', parent: null, userContext: 'work' });
    const visit = id => navigateFirefoxContext(h.connection, id, 'https://one.test/' + id);
    const grants = () => h.calls.filter(c => c.method === 'permissions.setPermission').map(c => c.params.userContext || 'default');
    const active = ['other', 'second', 'early'].map(visit);
    try {
      await turn();
      await visit('initial');
      assert.deepEqual(grants(), ['work', 'default']);
      const navigated = h.calls.filter(c => c.method === 'browsingContext.navigate').map(c => c.params.context);
      assert.deepEqual(navigated, ['initial']);
    } finally { gate.resolve({}); await Promise.all(active); }
    await visit('early');
    assert.deepEqual(grants(), ['work', 'default']);
    assert.equal(h.calls.filter(c => c.method === 'browsingContext.getTree' && c.params.root === 'early').length, 1);
  });
  await test('unresolved or destroyed Firefox tabs cannot apply a permission to the default container', async () => {
    const tree = deferred();
    const h = fixture({ geoPermission: 'granted', tree: ({ root }) => root === 'gone' ? tree.promise
      : { contexts: [{ context: 'initial', userContext: 'default' }] } });
    await h.initialize();
    const visit = id => navigateFirefoxContext(h.connection, id, 'https://one.test');
    await assert.rejects(visit('unknown'), /容器/);
    const pending = visit('gone');
    await turn();
    await h.emit('browsingContext.contextDestroyed', { context: 'gone' });
    tree.resolve({ contexts: [{ context: 'gone', userContext: 'default' }] });
    await assert.rejects(pending, { code: 'no such frame' });
    assert.ok(!h.calls.some(c => ['permissions.setPermission', 'browsingContext.navigate'].includes(c.method)));
  });
  await test('failed native permission setup blocks navigation and does not cache success', async () => {
    let attempts = 0;
    const h = fixture({ geoPermission: 'denied', permission: () => { if (++attempts === 1) throw new Error('native permission unsupported');return {}; } });
    const initialized = await h.initialize();
    await assert.rejects(navigateFirefoxStartup(h.connection, initialized.context, ['https://one.test']), /native permission unsupported/);
    assert.equal(h.calls.some(call => call.method === 'browsingContext.navigate'), false);
    await navigateFirefoxStartup(h.connection, initialized.context, ['https://one.test']);assert.equal(attempts, 2);
  });
  await test('simultaneous Firefox navigations share the native permission operation for an origin', async () => {
    const setting = deferred();
    const h = fixture({ geoPermission: 'granted', permission: () => setting.promise });
    const initialized = await h.initialize();
    const first = navigateFirefoxContext(h.connection, initialized.context, 'https://one.test/a');
    const second = navigateFirefoxContext(h.connection, 'second', 'https://one.test/b');
    try {
      await turn();
      assert.equal(h.calls.filter(call => call.method === 'permissions.setPermission').length, 1);
      assert.equal(h.calls.filter(call => call.method === 'browsingContext.navigate').length, 0);
    } finally { setting.resolve({});await Promise.all([first, second]); }
    assert.deepEqual(h.calls.filter(call => call.method === 'browsingContext.navigate').map(call => call.params.context), ['initial', 'second']);
  });
  await test('permission history is bounded without evicting a still-pending origin', async () => {
    const gate = deferred();
    const h = fixture({ geoPermission: 'denied', permission: ({ origin }) =>
      origin === 'https://busy.test' ? gate.promise : {} });
    await h.initialize();
    const visit = (name, context = 'initial') => navigateFirefoxContext(h.connection, context, 'https://' + name + '.test');
    const visits = [visit('busy', 'one')];
    try {
      await turn();
      for (let i = 0; i < 300; i++) await visit(i);
      await visit(299);
      await visit(0);
      visits.push(visit('busy', 'two'));
      await turn();
      const count = origin => h.calls.filter(call => call.method === 'permissions.setPermission'
        && call.params.origin === 'https://' + origin + '.test').length;
      assert.equal(count(0), 2, 'expired success is safely re-applied');
      assert.equal(count(299), 1);
      assert.equal(count('busy'), 1);
      assert.ok(!h.calls.some(call => call.method === 'browsingContext.navigate' && call.params.url.includes('busy.test')));
    } finally { gate.resolve({}); await Promise.all(visits); }
  });
  await test('a failed navigation after context destruction does not pin the rejected setup', async () => {
    let attempts = 0;
    const h = fixture({ emulate(method, params) {
      if (method === 'emulation.setUserAgentOverride' && params.contexts[0] === 'late' && ++attempts === 1) {
        throw Object.assign(new Error('already closed'), { code: 'no such frame' });
      }
    } });
    await h.initialize();
    await h.emit('browsingContext.contextDestroyed', { context: 'late' });
    await assert.rejects(navigateFirefoxContext(h.connection, 'late', 'about:blank'), /already closed/);
    await h.emit('browsingContext.contextCreated', { context: 'late', parent: null });
    await navigateFirefoxContext(h.connection, 'late', 'about:blank');
    assert.equal(attempts, 2);
  });
  await test('repeated per-tab diagnostics cannot grow for the lifetime of Firefox', async () => {
    const h = fixture({ emulate(method, params) {
      if (method === 'emulation.setTimezoneOverride') throw new Error('unsupported in ' + params.contexts[0]);
    } });
    const { warnings } = await h.initialize();
    for (let i = 0; i < 64; i++) {
      const context = 'tab-' + i;
      await h.emit('browsingContext.contextCreated', { context, parent: null });
      await h.emit('browsingContext.contextDestroyed', { context });
    }
    assert.equal(warnings.length, 32);
    assert.match(warnings[0], /unsupported in initial/);
  });
  await test('opening an OS link waits for native Firefox settings in the new tab', async () => {
    const setup = deferred();
    const h = fixture({ geoPermission: 'granted', emulate: (method, params) =>
      method === 'emulation.setGeolocationOverride' && params.contexts?.[0] === 'second' ? setup.promise : {} });
    const initialized = await h.initialize();
    const item = { engine: 'firefox', bidiConnection: h.connection, bidiContext: initialized.context };
    const engine = { profiles: new Map([[profile.id, profile]]), profileForEdit: () => ({ profile }), async start() {},
      running: new Map([[profile.id, item]]) };
    const opening = openLaunch(engine, { id: profile.id, urls: ['https://one.test/'] });
    try {
      await turn();
      assert.ok(h.calls.some(call => call.method === 'emulation.setGeolocationOverride' && call.params.contexts?.[0] === 'second'));
      assert.ok(!h.calls.some(call => call.method === 'browsingContext.navigate'));
    } finally { setup.resolve({});await opening;await Promise.all(h.notifications); }
    const index = h.calls.findIndex(call => call.method === 'browsingContext.navigate');
    assert.ok(h.calls.findIndex(call => call.method === 'permissions.setPermission') < index);
    assert.deepEqual(h.calls[index].params, { context: 'second', url: 'https://one.test/', wait: 'complete' });
    assert.equal(h.calls[index + 1].method, 'script.evaluate');
  });
  await test('live Firefox navigation rejects malformed URLs and allows privileged browser pages', async () => {
    const h = fixture();
    const initialized = await h.initialize();
    const item = { bidiConnection: h.connection, bidiContext: initialized.context };
    const before = h.calls.filter(call => call.method === 'script.evaluate').length;
    await assert.rejects(navigateFirefox(item, 'https://'), { code: 'ERR_INVALID_URL' });
    assert.ok(!h.calls.some(call => call.method === 'browsingContext.navigate'));
    await navigateFirefox(item, 'about:support');
    assert.equal(h.calls.filter(call => call.method === 'script.evaluate').length, before);
    await navigateFirefox(item, 'about:blank');
    assert.ok(h.calls.at(-1).params.expression.includes("'documentInstalled'"));
  });
  await test('Firefox startup allows website network errors and rejects transport errors', async () => {
    const networkError = Object.assign(Error('Error: NS_ERROR_NET_RESET'), { code: 'unknown error' });
    const h = fixture({ navigate: ({ url }) => {
      if (url === 'https://one.test/') throw networkError;
      if (url === 'https://three.test/') throw Error('Firefox BiDi connection closed');
    } });
    const initialized = await h.initialize();
    const warnings = [];
    const options = { onNavigationError: error => warnings.push(error) };
    await navigateFirefoxStartup(h.connection, initialized.context, ['https://one.test', 'https://two.test'], options);
    assert.deepEqual(warnings, ['NS_ERROR_NET_RESET']);
    assert.ok(h.calls.some(call => call.method === 'browsingContext.navigate' && call.params.url === 'https://two.test/'));
    await assert.rejects(navigateFirefoxStartup(h.connection, initialized.context, ['https://one.test']), networkError);
    await assert.rejects(navigateFirefoxStartup(h.connection, initialized.context, ['https://three.test'], options), /BiDi connection closed/);
  });
  await test('Firefox refuses startup when the navigated document reports a different identity', async () => {
    let navigated = false;
    const h = fixture({
      navigate: () => { navigated = true; },
      probe: () => navigated ? { ...live, userAgent: 'Unexpected Gecko identity' } : live,
    });
    const initialized = await h.initialize();
    await assert.rejects(navigateFirefoxStartup(h.connection, initialized.context, ['https://one.test']), /实际 UA 与配置不一致/);
  });
  await test('a new Firefox startup tab must pass its local document probe before any external request', async () => {
    const h = fixture({ probe: ({ target }) => target.context === 'second'
      ? { ...live, userAgent: 'Mismatched new tab' } : live });
    const initialized = await h.initialize();
    await assert.rejects(navigateFirefoxStartup(h.connection, initialized.context, ['about:blank', 'https://two.test']), /实际 UA 与配置不一致/);
    const secondUrls = h.calls.filter(({ method, params }) => method === 'browsingContext.navigate' && params.context === 'second')
      .map(({ params }) => params.url);
    assert.deepEqual(secondUrls, ['about:blank']);
  });
  await test('Firefox never downgrades a local registration failure to a slow navigation', async () => {
    const current = buildFirefoxFingerprint(profile, '162.0');
    for (const method of ['script.addPreloadScript', 'script.removePreloadScript']) {
      const h = fixture({
        navigate: ({ url }) => ({ url }),
        probe: () => ({ ...live, userAgent: current.userAgent, hardwareConcurrency: current.hardwareConcurrency }),
      });
      await initializeFirefoxFingerprint(h.connection, current, profile, {
        installWorkerFilter: async () => ({ documentStart: true }),
      });
      const send = h.connection.command, warnings = [];
      const failure = Object.assign(Error('registration timed out'), { code: 'timeout', method });
      h.connection.command = async (name, ...args) => {
        if (name === method) throw failure;
        return send(name, ...args);
      };
      await assert.rejects(navigateFirefoxContext(h.connection, 'initial', 'file:///tmp/fixture.html',
        { onNavigationError: warning => warnings.push(warning) }), failure);
      assert.deepEqual(warnings, []);
      assert.ok(!h.calls.some(call => call.method === 'browsingContext.navigate' && call.params.url === 'about:blank'));
    }
  });
  await test('Firefox verifies a fresh blank page before downgrading a navigation timeout', async () => {
    const timedOut = Object.assign(Error('Navigation timed out'), { code: 'timeout' });
    const h = fixture({ navigate: ({ url }) => {
      if (url === 'https://one.test/') throw timedOut;
      return { url };
    } });
    const initialized = await h.initialize();
    const warnings = [];
    await navigateFirefoxStartup(h.connection, initialized.context, ['https://one.test', 'https://two.test'], {
      onNavigationError: error => warnings.push(error),
    });
    assert.match(warnings[0], /DOMContentLoaded/);
    const urlsFor = context => h.calls.filter(call => call.method === 'browsingContext.navigate' && call.params.context === context).map(call => call.params.url);
    assert.deepEqual(urlsFor('initial'), ['https://one.test/', 'about:blank']);
    assert.deepEqual(urlsFor('second'), ['about:blank', 'https://two.test/']);
  });
  await test('Firefox startup cancellation leaves queued tabs unopened', async () => {
    const sent = deferred(), navigation = deferred();
    const abort = new AbortController();
    const h = fixture({ navigate: () => { sent.resolve(); return navigation.promise; } });
    const initialized = await h.initialize();
    const started = navigateFirefoxStartup(h.connection, initialized.context,
      ['https://one.test', 'https://two.test', 'https://three.test', 'https://queued.test'], { signal: abort.signal });
    await sent.promise;
    abort.abort(Error('cancelled by caller'));
    await assert.rejects(started, /cancelled by caller/);
    navigation.resolve({ url: 'https://one.test/' });
    assert.equal(h.calls.filter(call => call.method === 'browsingContext.create').length, 2);
    assert.ok(!h.calls.some(call => call.params?.url === 'https://queued.test/'));
  });
  await test('startup waits for the shared native context setup before navigating the new tab', async () => {
    const gate = deferred();
    const h = fixture({ emulate: (method, params) => method === 'emulation.setUserAgentOverride' && params.contexts?.[0] === 'second' ? gate.promise : {} });
    const initialized = await h.initialize();
    const navigation = navigateFirefoxStartup(h.connection, initialized.context, ['https://one.test', 'https://two.test']);
    try {
      await turn();
      assert.equal(h.calls.some((call) => call.method === 'browsingContext.navigate' && call.params.context === 'second'), false);
      gate.resolve({});await navigation;await Promise.all(h.notifications);
      const overrides = h.calls.filter((call) => call.method.startsWith('emulation.') && call.params.contexts?.[0] === 'second');
      assert.deepEqual(overrides.map((call) => call.method), [
        'emulation.setUserAgentOverride', 'emulation.setTimezoneOverride',
        'emulation.setScreenSettingsOverride', 'emulation.setGeolocationOverride',
      ]);
      assert.deepEqual(h.calls.find(call => call.method === 'browsingContext.setViewport' && call.params.context === 'second')?.params,
        { context: 'second', devicePixelRatio: fingerprint.screen.devicePixelRatio });
      const geoIndex = h.calls.findIndex((call) => call.method === 'emulation.setGeolocationOverride' && call.params.contexts?.[0] === 'second');
      assert.ok(geoIndex < h.calls.findIndex((call) => call.method === 'browsingContext.navigate' && call.params.context === 'second'));
    } finally { gate.resolve({});await navigation; }
  });
  await test('a delayed context event shares the setup initiated by startup navigation', async () => {
    const h = fixture({ emitCreated: false });const initialized = await h.initialize();
    await navigateFirefoxStartup(h.connection, initialized.context, ['https://one.test', 'https://two.test']);
    await h.emit('browsingContext.contextCreated', { context: 'second', parent: null });
    assert.equal(h.calls.filter((call) => call.method === 'emulation.setUserAgentOverride' && call.params.contexts?.[0] === 'second').length, 1);
  });
  await test('startup setup is not delayed by an unrelated earlier context-event listener', async () => {
    const gate = deferred();const h = fixture({ previousEvent: () => gate.promise });
    const initialized = await h.initialize();
    try {
      await navigateFirefoxStartup(h.connection, initialized.context, ['https://one.test', 'https://two.test']);
      assert.equal(h.calls.filter((call) => call.method === 'emulation.setGeolocationOverride' && call.params.contexts?.[0] === 'second').length, 1);
    } finally { gate.resolve();await Promise.all(h.notifications); }
  });
  await test('configured position failure rejects both the new-context event and startup navigation', async () => {
    const h = fixture({ emulate: (method, params) => {
      if (method === 'emulation.setGeolocationOverride' && params.contexts?.[0] === 'second') throw new Error('position delivery failed');
      return {};
    } });
    const initialized = await h.initialize();
    await assert.rejects(navigateFirefoxStartup(h.connection, initialized.context, ['https://one.test', 'https://two.test']), /position delivery failed/);
    await assert.rejects(h.notifications[0], /position delivery failed/);
    assert.equal(h.calls.some((call) => call.method === 'browsingContext.navigate' && call.params.context === 'second'), false);
    assert.equal(initialized.warnings.some((warning) => warning.includes('position delivery failed')), false);
  });
  await test('closing a Firefox tab during setup does not fail its sibling tabs', async () => {
    const gate = deferred();
    const h = fixture({ emulate: (method, params) => {
      if (method === 'emulation.setScreenSettingsOverride' && params.contexts?.[0] === 'closing') {
        return gate.promise.then(() => { throw Object.assign(new Error('tab closed'), { code: 'no such frame' }); });
      }
      return {};
    } });
    const initialized = await h.initialize();
    const closing = h.emit('browsingContext.contextCreated', { context: 'closing', parent: null });
    await turn();
    await h.emit('browsingContext.contextDestroyed', { context: 'closing' });
    gate.resolve();
    await closing;
    await navigateFirefoxStartup(h.connection, initialized.context, ['https://one.test']);
    assert.ok(h.calls.some(call => call.method === 'browsingContext.navigate' && call.params.context === 'initial'));
  });
  await test('destroyed tabs stop issuing commands and do not publish late timezone warnings', async () => {
    const gate = deferred();
    const discarded = Object.assign(new Error('context is discarded'), { code: 'unknown error' });
    const h = fixture({ emulate(method, params) {
      const context = params.contexts?.[0];
      if (method === 'emulation.setTimezoneOverride' && context === 'closing') {
        return gate.promise.then(() => { throw discarded; });
      }
      if (method === 'emulation.setTimezoneOverride' && context === 'missing') throw discarded;
      if (method === 'emulation.setScreenSettingsOverride' && context === 'missing') {
        throw Object.assign(new Error('tab missing'), { code: 'no such frame' });
      }
      if (method === 'emulation.setTimezoneOverride' && context === 'live') throw new Error('timezone unavailable');
      return {};
    } });
    const initialized = await h.initialize();
    const closing = h.emit('browsingContext.contextCreated', { context: 'closing', parent: null });
    const navigation = assert.rejects(navigateFirefoxContext(h.connection, 'closing', 'about:blank'), { code: 'no such frame' });
    await turn();
    assert.equal(h.calls.at(-1).method, 'emulation.setTimezoneOverride');
    const before = h.calls.length;
    await h.emit('browsingContext.contextDestroyed', { context: 'closing' });
    gate.resolve();
    await Promise.all([closing, navigation]);
    assert.equal(h.calls.length, before);
    await h.emit('browsingContext.contextCreated', { context: 'missing', parent: null });
    await h.emit('browsingContext.contextCreated', { context: 'live', parent: null });
    assert.deepEqual(initialized.warnings.filter(message => message.includes('setTimezoneOverride')),
      ['emulation.setTimezoneOverride(new-context): timezone unavailable']);
  });
  await test('concurrent closes share fresh tree checks without reusing an earlier snapshot', async () => {
    const gate = deferred();
    let reads = 0;
    const failure = Object.assign(new Error('tab missing'), { code: 'no such frame' });
    const h = fixture({
      tree() {
        if (++reads === 1) return { contexts: [{ context: 'initial' }] };
        if (reads === 2) return gate.promise;
        return { contexts: [{ context: 'initial' }, { context: 'live' }] };
      },
      emulate(method, params) {
        if (method === 'emulation.setScreenSettingsOverride' && params.contexts[0] !== 'initial') throw failure;
        return {};
      },
    });
    await h.initialize();
    const created = context => h.emit('browsingContext.contextCreated', { context, parent: null });
    const first = created('first');
    await turn();
    assert.equal(reads, 2);
    const later = Promise.allSettled(['second', 'third', 'live'].map(created));
    await turn();
    assert.equal(reads, 2);
    await h.emit('browsingContext.contextDestroyed', { context: 'third' });
    gate.resolve({ contexts: [{ context: 'initial' }, { context: 'second' }] });
    await first;
    const results = await later;
    assert.equal(reads, 3);
    assert.deepEqual(results.map(result => result.status), ['fulfilled', 'fulfilled', 'rejected']);
    assert.equal(results[2].reason, failure);
  });
  await test('a queued tree check is skipped when every waiting tab is destroyed', async () => {
    const gate = deferred();
    let reads = 0;
    const h = fixture({
      tree: () => ++reads === 2 ? gate.promise : { contexts: [{ context: 'initial' }] },
      emulate(method, params) {
        if (method === 'emulation.setScreenSettingsOverride' && params.contexts[0] !== 'initial') {
          throw Object.assign(new Error('tab missing'), { code: 'no such frame' });
        }
        return {};
      },
    });
    await h.initialize();
    const created = context => h.emit('browsingContext.contextCreated', { context, parent: null });
    const first = created('first');
    await turn();
    assert.equal(reads, 2);
    const queued = ['second', 'third'];
    const later = queued.map(created);
    await turn();
    for (const context of queued) await h.emit('browsingContext.contextDestroyed', { context });
    gate.resolve({ contexts: [{ context: 'initial' }] });
    await Promise.all([first, ...later]);
    assert.equal(reads, 2);
    await created('fourth');
    assert.equal(reads, 3);
  });
  await test('a late tab close is ignored only after a fresh tree confirms its absence', async () => {
    const created = { context: 'missing', parent: null };
    for (const [failingMethod, code, message] of [
      ['emulation.setGeolocationOverride', 'no such frame', 'tab missing'],
      ['emulation.setScreenSettingsOverride', 'BIDI_COMMAND_TIMEOUT', 'BiDi timeout: emulation.setScreenSettingsOverride'],
      ['emulation.setGeolocationOverride', 'timeout', 'Timed out applying emulation'],
      ['emulation.setScreenSettingsOverride', 'unknown error', 'InvalidStateError: BrowsingContext.setScreenAreaOverride: Browsing context is discarded'],
    ]) {
      const failure = Object.assign(new Error(message), { code });
      let tree = { contexts: [{ context: 'initial' }] };
      const h = fixture({
        tree: () => {
          if (tree instanceof Error) throw tree;
          return tree;
        },
        emulate: (method, params) => {
          if (method === failingMethod && params.contexts?.[0] === created.context) throw failure;
          return {};
        },
      });
      await h.initialize();
      await h.emit('browsingContext.contextCreated', created);
      for (const response of [{ contexts: [created] }, { contexts: [{}] }, { contexts: [{ context: '' }] },
        { contexts: [{ context: ' ' }] }, {}, new Error('tree unavailable')]) {
        tree = response;
        await assert.rejects(h.emit('browsingContext.contextCreated', created), failure);
        await h.emit('browsingContext.contextDestroyed', created);
      }
    }
  });
  await test('a failed initial configured position stops before document registration or navigation', async () => {
    const h = fixture({ emulate: (method) => { if (method === 'emulation.setGeolocationOverride') throw new Error('position unsupported');return {}; } });
    await assert.rejects(h.initialize(), /position unsupported/);
    assert.equal(h.calls.some((call) => call.method === 'script.addPreloadScript' || call.method === 'browsingContext.navigate'), false);
  });
  await test('child context events inherit native settings without top-level-only emulation calls', async () => {
    const h = fixture();await h.initialize();const count = h.calls.length;
    await h.emit('browsingContext.contextCreated', { context: 'child', parent: 'initial' });
    assert.equal(h.calls.length, count);
  });
  await test('unsupported native screen settings report degraded delivery', async () => {
    const h = fixture({ emulate: (method) => {
      if (method === 'emulation.setScreenSettingsOverride') throw Object.assign(new Error('unknown command'), { code: 'unknown command' });
      return {};
    } });
    const initialized = await h.initialize();
    assert.ok(initialized.warnings.some(warning => warning.includes('emulation.setScreenSettingsOverride')));
    const fatal = fixture({ emulate: (method) => {
      if (method === 'emulation.setScreenSettingsOverride') throw new Error('connection timed out');
      return {};
    } });
    await assert.rejects(fatal.initialize(), /connection timed out/);
  });
  await test('a confirmed Firefox extension does not queue unsupported Worker evaluations from other subscribers', async () => {
    const received = [];
    const current = buildFirefoxFingerprint(profile, '159.0');
    const h = fixture({
      previousEvent: event => received.push(event),
      probe: () => ({ ...live, userAgent: current.userAgent, hardwareConcurrency: current.hardwareConcurrency }),
    });
    await initializeFirefoxFingerprint(h.connection, current, profile, {
      installWorkerFilter: async source => ({ documentStart: Boolean(source) }),
    });
    assert.deepEqual(h.calls.find(c => c.method === 'session.subscribe').params.events,
      ['browsingContext.contextCreated', 'browsingContext.contextDestroyed']);
    // Another BiDi client can request these events on the same connection.
    const types = ['dedicated-worker', 'shared-worker', 'service-worker'];
    for (const type of types) {
      await h.emit('script.realmCreated', { realm: type, type });
      await h.emit('script.realmDestroyed', { realm: type });
    }
    assert.equal(received.length, 6);
    assert.equal(h.calls.filter(c => c.params?.target?.realm).length, 0);
    await h.emit('browsingContext.contextCreated', { context: 'new', parent: null });
    assert.ok(h.calls.some(c => c.params.contexts?.includes('new')));
  });
  await test('an unconfirmed extension retains Worker events and the compatibility path', async () => {
    const current = buildFirefoxFingerprint(profile, '162.0');
    const h = fixture({ probe: () => ({ ...live, userAgent: current.userAgent, hardwareConcurrency: current.hardwareConcurrency }) });
    await initializeFirefoxFingerprint(h.connection, current, profile, {
      installWorkerFilter: async () => ({ documentStart: false }),
    });
    const events = h.calls.find(c => c.method === 'session.subscribe').params.events;
    assert.ok(events.includes('script.realmCreated') && events.includes('script.realmDestroyed'));
    await h.emit('script.realmCreated', { realm: 'fallback', type: 'dedicated-worker' });
    assert.equal(h.calls.filter(c => c.params?.target?.realm === 'fallback').length, 1);
  });
  await test('a vanished Worker realm is benign while real injection failures reach the caller', async () => {
    const h = fixture();
    const errors = [];
    await initializeFirefoxFingerprint(h.connection, fingerprint, profile, { onWorkerError: error => errors.push(error.message) });
    const send = h.connection.command;
    let failure = Object.assign(new Error('Realm with id short-lived not found'), { code: 'no such frame' });
    h.connection.command = (method, params) => params?.target?.realm ? Promise.reject(failure) : send(method, params);
    const realm = { realm: 'short-lived', type: 'dedicated-worker' };
    await h.emit('script.realmCreated', realm);
    assert.deepEqual(errors, []);
    failure = Object.assign(new Error(`TypeError: can't access property "context", realm is null`), { code: 'unknown error' });
    await h.emit('script.realmCreated', realm);
    assert.deepEqual(errors, []);
    failure = Object.assign(new Error('script execution failed'), { code: 'unknown error' });
    await h.emit('script.realmCreated', realm);
    assert.deepEqual(errors, ['script execution failed']);
  });
  await test('worker bursts leave room for BiDi navigation and skip destroyed queued realms', async () => {
    const h = fixture();
    const errors = [], gate = deferred(), started = [];
    await initializeFirefoxFingerprint(h.connection, fingerprint, profile, { onWorkerError: error => errors.push(error) });
    const send = h.connection.command;
    h.connection.command = (method, params) => {
      if (!params?.target?.realm) return send(method, params);
      started.push(params.target.realm);
      return gate.promise;
    };
    const tasks = Array.from({ length: 48 }, (_, i) => h.emit('script.realmCreated', { realm: 'w' + i, type: 'dedicated-worker' }));
    try {
      await turn();
      assert.equal(started.length, 8);
      await navigateFirefoxContext(h.connection, 'initial', 'about:blank');
      await h.emit('script.realmDestroyed', { realm: 'w19' });
      await h.emit('script.realmDestroyed', { realm: 'w13' });
    } finally {
      gate.resolve({ type: 'success', result: { type: 'undefined' } });
      await Promise.all(tasks);
    }
    assert.equal(started.length, 46);
    assert.ok(!started.includes('w13') && !started.includes('w19'));
    assert.deepEqual(errors, []);
  });
  await test('a throwing or rejecting Worker diagnostic cannot disconnect the session', async () => {
    const h = fixture();
    const reported = [];
    await initializeFirefoxFingerprint(h.connection, fingerprint, profile, { onWorkerError(error) {
      reported.push(error.message);
      if (reported.length === 1) throw new Error('diagnostic listener failed');
      return Promise.reject(new Error('async diagnostic listener failed'));
    } });
    const send = h.connection.command;
    h.connection.command = (method, params) => params?.target?.realm
      ? Promise.reject(new Error('worker failure')) : send(method, params);
    for (const realm of ['first', 'second']) await h.emit('script.realmCreated', { realm, type: 'dedicated-worker' });
    await turn();
    assert.deepEqual(reported, ['worker failure', 'worker failure']);
    await navigateFirefoxContext(h.connection, 'initial', 'about:blank');
  });
  await test('modern Firefox never broadens a rejected location override to other containers', async () => {
    const current = buildFirefoxFingerprint(profile, '159.0');
    current.dynamicConfig.geoposition = fingerprint.dynamicConfig.geoposition;
    const h = fixture({
      probe: () => ({ ...live, userAgent: current.userAgent, hardwareConcurrency: current.hardwareConcurrency }),
      emulate(method, params) {
        if (method === 'emulation.setGeolocationOverride' && params.contexts) {
          throw Object.assign(new Error('invalid position'), { code: 'invalid argument' });
        }
      },
    });
    await assert.rejects(initializeFirefoxFingerprint(h.connection, current, profile), /invalid position/);
    const calls = h.calls.filter(c => c.method === 'emulation.setGeolocationOverride');
    assert.deepEqual(calls.map(c => c.params.contexts), [['initial']]);
  });
  await test('older kernels retain the explicit fallback for unsupported context parameters', async () => {
    const h = fixture({ emulate: (method, params) => {
      if (method === 'emulation.setGeolocationOverride' && params.contexts) throw Object.assign(new Error('unknown contexts'), { code: 'invalid argument' });
      return {};
    } });
    await h.initialize();
    const geo = h.calls.filter((call) => call.method === 'emulation.setGeolocationOverride');
    assert.equal(geo.length, 2);assert.deepEqual(geo[0].params.contexts, ['initial']);
    assert.equal(geo[1].params.contexts, undefined);assert.deepEqual(geo[1].params.coordinates, fingerprint.dynamicConfig.geoposition);
  });
  await test('startup navigation requires successful fingerprint initialization', async () => {
    const h = fixture();
    await assert.rejects(navigateFirefoxStartup(h.connection, 'initial', ['https://one.test']), /initialization is required/);
    assert.equal(h.calls.length, 0);
  });
  class Socket extends EventTarget {
    constructor() { super();this.readyState = 0;queueMicrotask(() => { this.readyState = 1;this.dispatchEvent(new Event('open')); }); }
    send() {}
    close() { this.readyState = 3;this.dispatchEvent(new Event('close')); }
  }
  await test('BiDi deadlines and remote errors retain the failed command and ignore late replies', async () => {
    const socket = new Socket();
    const connection = new BidiConnection('ws://127.0.0.1:12345', { socketFactory: () => socket });
    const receive = data => socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) }));
    try {
      await connection.open();
      const timeout = connection.command('browsingContext.setViewport');
      connection.expireCommand(1);
      await assert.rejects(timeout, {
        method: 'browsingContext.setViewport', code: 'BIDI_COMMAND_TIMEOUT', message: 'BiDi timeout: browsingContext.setViewport',
      });
      const removal = connection.command('script.removePreloadScript');
      receive({ type: 'success', id: 1, result: {} });
      assert.equal(connection.pending.size, 1);
      receive({ type: 'error', id: 2, error: 'timeout', message: 'late' });
      await assert.rejects(removal, { method: 'script.removePreloadScript', code: 'timeout' });
      assert.equal(connection.closed, false);
      assert.equal(connection.pending.size, 0);
    } finally { connection.close(); }
  });
  await test('destroyed Firefox contexts and active Workers immediately release only their BiDi commands', async () => {
    const h = fixture();
    await h.initialize();
    const socket = new Socket(), sent = [];
    socket.send = text => sent.push(JSON.parse(text));
    const connection = await new BidiConnection('ws://127.0.0.1:12345', { socketFactory: () => socket }).open();
    h.connection.command = connection.command.bind(connection);
    const respond = (id, result) => socket.dispatchEvent(new MessageEvent('message', {
      data: JSON.stringify({ id, type: 'success', result }),
    }));
    const tasks = [h.emit('browsingContext.contextCreated', { context: 'gone', parent: null })];
    for (let i = 0; i < 9; i++) tasks.push(h.emit('script.realmCreated', { realm: 'r' + i, type: 'dedicated-worker' }));
    const live = connection.command('session.status');
    try {
      await turn();
      assert.equal(connection.pending.size, 10, 'eight Worker commands, one tab and one live status check');
      const oldTab = sent.find(c => c.params.contexts?.includes('gone'));
      const oldWorker = sent.find(c => c.params.target?.realm === 'r0');
      assert.ok(oldTab && oldWorker);
      assert.ok(!sent.some(c => c.params.target?.realm === 'r8'));
      await h.emit('browsingContext.contextDestroyed', { context: 'gone' });
      await h.emit('script.realmDestroyed', { realm: 'r0' });
      await turn();
      assert.equal(connection.pending.has(oldTab.id), false);
      assert.equal(connection.pending.has(oldWorker.id), false);
      assert.ok(sent.some(c => c.params.target?.realm === 'r8'), 'the released slot admits the next live Worker');
      respond(oldTab.id, {});
      respond(oldWorker.id, {});
      for (let i = 1; i < 9; i++) await h.emit('script.realmDestroyed', { realm: 'r' + i });
      await turn();
      assert.equal(connection.pending.size, 1);
      respond(sent.find(c => c.method === 'session.status').id, { ready: false });
      assert.deepEqual(await live, { ready: false });
      await Promise.all(tasks);
      assert.equal(connection.pending.size, 0);
      assert.equal(connection.closed, false);
    } finally {
      connection.close();
      await Promise.allSettled([...tasks, live]);
    }
  });
  // Hold just the selected command on a real BiDi pending map. All other
  // operations use the deterministic Tab/Worker fixture.
  async function holdCommand(h, matches) {
    const socket = new Socket(), wire = [];
    socket.send = text => wire.push(JSON.parse(text));
    const transport = await new BidiConnection('ws://127.0.0.1:12345', { socketFactory: () => socket }).open();
    const send = h.connection.command;
    h.connection.command = (method, params, options) => matches(method, params)
      ? transport.command(method, params, options) : send(method, params, options);
    return { transport, socket, wire, send };
  }
  for (const stage of ['install', 'probe']) {
    await test('closing the initial context retires its pending ' + stage + ' before startup', async () => {
      const h = fixture();
      let evaluations = 0;
      const { transport } = await holdCommand(h, method =>
        method === 'script.evaluate' && ++evaluations === (stage === 'install' ? 1 : 2));
      const startup = h.initialize().then(() => null, error => error);
      try {
        await turn();
        assert.equal(transport.pending.size, 1);
        await h.emit('browsingContext.contextDestroyed', { context: 'initial' });
        assert.equal(transport.pending.size, 0);
        assert.equal((await startup).code, 'no such frame');
        await assert.rejects(navigateFirefoxContext(h.connection, 'initial', 'about:blank'), /initialization/);
      } finally { transport.close(); await startup; }
    });
  }
  await test('startup cannot publish a primary tab lost during a sibling probe', async () => {
    const h = fixture({ tree: () => ({ contexts: [{ context: 'initial' }, { context: 'extra' }] }) });
    const reply = deferred();
    const send = h.connection.command;
    h.connection.command = async (method, params, options) => {
      const result = await send(method, params, options);
      if (method === 'script.evaluate' && params.target.context === 'extra' && result.result.type === 'object') {
        await reply.promise;
      }
      return result;
    };
    const started = h.initialize();
    await turn();
    await h.emit('browsingContext.contextDestroyed', { context: 'initial' });
    reply.resolve();
    await assert.rejects(started, { code: 'no such frame' });
  });
  await test('aborting startup releases a pending create command without navigating any new tab', async () => {
    const h = fixture();
    await h.initialize();
    const { transport } = await holdCommand(h, method => method === 'browsingContext.create');
    const stop = new AbortController();
    const started = navigateFirefoxStartup(h.connection, 'initial', ['https://one.test', 'https://two.test'],
      { signal: stop.signal }).then(() => null, error => error);
    try {
      await turn();
      assert.equal(transport.pending.size, 1);
      stop.abort();
      assert.equal(transport.pending.size, 0);
      assert.equal(await started, stop.signal.reason);
      assert.equal(h.calls.filter(call => call.method === 'browsingContext.navigate').length, 1);
    } finally { transport.close(); await started; }
  });
  for (const method of ['browsingContext.navigate', 'script.evaluate']) {
    for (const cause of ['destroyed', 'cancelled']) {
      await test('a ' + cause + ' Firefox navigation retires ' + method + ' and ignores its reply', async () => {
        const h = fixture();
        await h.initialize();
        const target = cause === 'destroyed' ? 'initial' : 'extra';
        await h.emit('browsingContext.contextCreated', { context: 'extra', parent: null });
        let checks = 0;
        const { transport, socket, wire, send } = await holdCommand(h, (name, params) => {
          if ((params.context || params.target?.context) !== target) return false;
          if (name === 'script.evaluate') checks++;
          return name === method;
        });
        const stop = new AbortController();
        const reason = new Error('caller cancelled');
        const visit = navigateFirefoxContext(h.connection, target, 'https://one.test/', {
          signal: cause === 'cancelled' ? stop.signal : undefined,
        }).then(() => null, error => error);
        try {
          await turn();
          assert.equal(wire.length, 1);
          const { id } = wire[0];
          const pending = transport.pending.get(id);
          assert.ok(pending);
          if (cause === 'destroyed') await h.emit('browsingContext.contextDestroyed', { context: target });
          else stop.abort(reason);
          await turn();
          assert.equal(transport.pending.size, 0, 'do not retain a command until its protocol deadline');
          assert.equal(getEventListeners(pending.signal, 'abort').length, 0);
          const result = method === 'script.evaluate' ? { type: 'success', result: remote(live) } : { url: 'https://one.test/' };
          socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, type: 'success', result }) }));
          const error = await visit;
          if (cause === 'destroyed') assert.equal(error.code, 'no such frame');
          else assert.equal(error, reason);
          await turn();
          assert.equal(checks, method === 'script.evaluate' ? 1 : 0);
          assert.equal(transport.closed, false);
          h.connection.command = send;
          await navigateFirefoxContext(h.connection, 'extra', 'https://two.test/');
        } finally { transport.close(); await visit; }
      });
    }
  }
  await test('tab closure during a shared permission write cancels only the closed navigation', async () => {
    const setting = deferred();
    const h = fixture({ geoPermission: 'granted', permission: () => setting.promise });
    await h.initialize();
    await h.emit('browsingContext.contextCreated', { context: 'extra', parent: null });
    const first = navigateFirefoxContext(h.connection, 'initial', 'https://example.test/one').then(() => null, e => e);
    const second = navigateFirefoxContext(h.connection, 'extra', 'https://example.test/two');
    try {
      await turn();
      assert.equal(h.calls.filter(c => c.method === 'permissions.setPermission').length, 1);
      await h.emit('browsingContext.contextDestroyed', { context: 'initial' });
      setting.resolve({});
      assert.equal((await first).code, 'no such frame');
      await second;
      assert.deepEqual(h.calls.filter(c => c.method === 'browsingContext.navigate').map(c => c.params.context), ['extra']);
    } finally { setting.resolve({}); await Promise.allSettled([first, second]); }
  });
  await test('BiDi signal listeners leave on success, abort, deadline and disconnect', async () => {
    const socket = new Socket(), sent = [];
    socket.send = text => sent.push(JSON.parse(text).id);
    const connection = await new BidiConnection('ws://127.0.0.1:12345', { socketFactory: () => socket }).open();
    try {
      for (const outcome of ['success', 'abort', 'deadline', 'disconnect']) {
        const controller = new AbortController();
        const { signal } = controller;
        const job = connection.command('session.status', {}, { signal, timeout: 10000 });
        const id = sent.at(-1);
        assert.equal(getEventListeners(signal, 'abort').length, 1);
        if (outcome === 'success') {
          socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'success', id, result: {} }) }));
          await job;
        } else if (outcome === 'abort') {
          const why = new Error('owner retired');
          controller.abort(why);
          await assert.rejects(job, error => error === why);
          await assert.rejects(connection.command('session.status', {}, { signal }), error => error === why);
          assert.equal(sent.at(-1), id);
        } else if (outcome === 'deadline') {
          connection.expireCommand(id);
          await assert.rejects(job, { code: 'BIDI_COMMAND_TIMEOUT' });
        } else {
          connection.close();
          await assert.rejects(job, /closed by host/);
        }
        assert.equal(getEventListeners(signal, 'abort').length, 0);
        assert.equal(connection.pending.size, 0);
      }
    } finally { connection.close(); }
  });
  await test('observer failures do not interrupt other BiDi listeners or pending commands', async () => {
    const socket = new Socket();
    const connection = new BidiConnection('ws://127.0.0.1:12345', { socketFactory: () => socket });
    const calls = [];
    const receive = message => socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
    try {
      await connection.open();
      connection.observe(() => { throw new Error('sync observer failed'); });
      connection.observe(async () => { throw new Error('async observer failed'); });
      connection.observe(event => calls.push(event.method));
      const pending = connection.command('session.status');
      receive({ type: 'event', method: 'created' });
      receive({ type: 'event', method: 'destroyed' });
      assert.deepEqual(calls, ['created', 'destroyed']);
      await turn();
      assert.equal(connection.closed, false);
      receive({ type: 'success', id: 1, result: { ready: false } });
      assert.deepEqual(await pending, { ready: false });
      assert.equal(connection.pending.size, 0);
    } finally { connection.close(); }
  });
  await test('fatal BiDi events close pending commands and observe asynchronous disconnect errors', async () => {
    const socket = new Socket(), unhandled = [];let disconnected = 0;
    const listener = (error) => unhandled.push(error);process.on('unhandledRejection', listener);
    const connection = new BidiConnection('ws://127.0.0.1:12345', {
      socketFactory: () => socket, onEvent: async () => { throw new Error('required context setup failed'); },
      onDisconnect: async () => { disconnected += 1;throw new Error('cleanup failed'); },
    });
    try {
      await connection.open();
      const pending = connection.command('pending');
      const rejected = assert.rejects(pending, /required context setup failed/);
      socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'event', method: 'context' }) }));
      await rejected;await turn();await turn();
      assert.equal(connection.closed, true);assert.equal(connection.pending.size, 0);assert.equal(disconnected, 1);
      assert.deepEqual(unhandled, []);
    } finally { connection.close();process.removeListener('unhandledRejection', listener); }
  });
  console.log(`firefox-context-barrier-selftest: OK ${passed}/${passed}`);
})().catch((error) => { console.error(error);process.exitCode = 1; });
