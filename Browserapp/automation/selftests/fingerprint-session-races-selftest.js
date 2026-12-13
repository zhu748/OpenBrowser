'use strict';

const assert = require('node:assert/strict');
const { getEventListeners } = require('node:events');
const { PersistentConnection } = require('../../network/cdp-connection');
const cdp = require('../../cdp');
const injection = require('../../engine/fingerprint-injection');
const { FingerprintSession } = require('../../engine/fingerprint-session');
const { buildFingerprint } = require('../fingerprint');
const profile = { id: 'session-races', name: 'Sessions', os: 'Windows', privacy: { fontListMode: 'real' } };
const fp = buildFingerprint(profile);
const deferred = () => { let resolve;const promise = new Promise((done) => { resolve = done; });return { promise, resolve }; };
const turn = () => new Promise((resolve) => setImmediate(resolve));
let passed = 0;
async function test(name, run) { await run();passed += 1;console.log('PASS ' + name); }

async function harness(type, behavior = {}) {
  const saved = { connect: cdp.connect, browserSocket: cdp.browserSocket, targets: cdp.targets };
  const target = { targetId: 'target', type, url: behavior.url ?? (type === 'page' ? 'about:blank' : 'https://example.test/worker.js') };
  const commands = [], events = [], evaluations = new Map();let onEvent, exists = behavior.initial !== false;
  const item = { port: 12345, profile, fingerprint: fp };
  const connection = { closed: false, close() { this.closed = true; }, async command(method, params = {}, options = {}) {
    commands.push({ method, params, sessionId: options.sessionId });
    if (method === 'Target.attachToTarget' && behavior.reattach) return behavior.reattach(options);
    if (method === 'Target.getTargets') return behavior.targets?.(target, options) || { targetInfos: exists ? [target] : [] };
    if (method === 'Target.setAutoAttach' && !options.sessionId && behavior.initial !== false && exists) {
      queueMicrotask(() => { onEvent(attach('old'), connection); });
    }
    if (method === 'Runtime.evaluate') {
      evaluations.set(options.sessionId, (evaluations.get(options.sessionId) || 0) + 1);
      return behavior.evaluate?.(options.sessionId, options) || {};
    }
    if (method === 'Runtime.runIfWaitingForDebugger') return behavior.resume?.(options.sessionId) || {};
    if (method === 'Fetch.enable') return behavior.fetch?.(options.sessionId) || {};
    if (method === 'Target.closeTarget') { exists = false;return { success: true }; }
    return {};
  } };
  function attach(sessionId, targetId = target.targetId) {
    return { method: 'Target.attachedToTarget', params: { sessionId, targetInfo: { ...target, targetId }, waitingForDebugger: true } };
  }
  const engine = {
    networkInfo: new Map(), emit: (event) => events.push(event),
    applyFingerprintToSession: async (_connection, sessionId, _item, _fp, info) => behavior.apply?.(sessionId, info),
    async handleBrowserGone() { engine.stopped = true;item.stopping = true;item.workerFingerprintConnection?.close(); },
  };
  cdp.browserSocket = async () => 'ws://127.0.0.1:12345/devtools/browser/races';
  cdp.targets = async () => [];
  cdp.connect = async (_url, options) => { onEvent = options.onEvent;return connection; };
  const startup = injection.startWorkerFingerprintInjection.call(engine, item, fp);startup.catch(() => {});
  await turn();
  const dispatch = (method, params, sessionId) => {
    if (method === 'Target.targetDestroyed') exists = false;
    return onEvent({ method, params, sessionId }, connection);
  };
  return { item, engine, connection, commands, events, evaluations, startup, dispatch,
    attach: (id, targetId) => { exists = true;return onEvent(attach(id, targetId), connection); },
    cleanup() { item.workerFingerprintConnection?.close();Object.assign(cdp, saved); },
  };
}

(async () => {
  for (const type of ['worker', 'shared_worker', 'service_worker', 'page', 'iframe']) {
    await test(type + ' detach cancels pending setup without debugger resume or readiness publication', async () => {
      const gate = deferred();
      const h = await harness(type, { evaluate: () => gate.promise, apply: () => gate.promise });
      try {
        h.dispatch('Target.detachedFromTarget', { sessionId: 'old', targetId: 'target' });
        await assert.rejects(h.startup, /detached/);gate.resolve({});await turn();
        assert.equal(h.commands.some((call) => call.method === 'Runtime.runIfWaitingForDebugger'), false);
        assert.equal(h.item.fpAppliedTargets?.has('target') || false, false);
        assert.equal(h.item.attachedWorkerTargets?.has('target') || false, false);
        assert.equal(h.item.fingerprintTargetSessions.size, 0);
      } finally { gate.resolve({});h.cleanup(); }
    });
    await test(type + ' destruction releases the initial barrier and ignores late setup results', async () => {
      const gate = deferred();const h = await harness(type, { evaluate: () => gate.promise, apply: () => gate.promise });
      try {
        h.dispatch('Target.targetDestroyed', { targetId: 'target' });await h.startup;
        gate.resolve({});await turn();
        assert.equal(h.commands.some((call) => call.method === 'Runtime.runIfWaitingForDebugger'), false);
        assert.equal(h.commands.some((call) => call.method === 'Target.closeTarget'), false);
        assert.equal(h.engine.stopped, undefined);
        assert.equal(h.item.fingerprintTargetSessions.size, 0);
      } finally { gate.resolve({});h.cleanup(); }
    });
  }
  await test('a replacement session can complete without an old detached task closing its target', async () => {
    const gate = deferred();const h = await harness('worker', { evaluate: (id) => id === 'old' ? gate.promise : {} });
    try {
      h.dispatch('Target.detachedFromTarget', { sessionId: 'old', targetId: 'target' });
      await h.attach('replacement');await h.startup;
      gate.resolve({});await turn();
      assert.equal(h.commands.some((call) => call.method === 'Target.closeTarget'), false);
      assert.equal(h.commands.some((call) => call.method === 'Runtime.runIfWaitingForDebugger' && call.sessionId === 'old'), false);
      assert.equal(h.item.fingerprintTargetSessions.has('replacement'), true);
      assert.equal(h.item.fingerprintTargetSessions.has('old'), false);
    } finally { gate.resolve({});h.cleanup(); }
  });
  await test('repeated old detach events preserve replacement page and worker readiness', async () => {
    for (const type of ['worker', 'page']) {
      const h = await harness(type);
      try {
        await h.startup;await h.attach('replacement');
        h.dispatch('Target.detachedFromTarget', { sessionId: 'old', targetId: 'target' });
        h.dispatch('Target.detachedFromTarget', { sessionId: 'old', targetId: 'target' });await turn();
        assert.equal(h.item.fingerprintTargetSessions.has('replacement'), true);
        assert.equal(type === 'page' ? h.item.fpAppliedTargets.has('target') : h.item.attachedWorkerTargets.has('target'), true);
        assert.equal(h.engine.stopped, undefined);
      } finally { h.cleanup(); }
    }
  });
  for (const outcome of ['success', 'destroyed', 'lateTimeout', 'refused']) {
    await test('watch and reattach share one owner: ' + outcome, async () => {
      const started = deferred(), finish = deferred();
      const h = await harness('page', {
        url: 'https://example.test/active',
        async reattach({ signal }) {
          started.resolve(signal);
          await finish.promise;
          if (outcome === 'lateTimeout') throw Error('CDP timeout: Target.attachToTarget');
          if (outcome === 'refused') throw Error('Cannot attach to this target');
          return { sessionId: 'recovered' };
        },
      });
      try {
        await h.startup;
        const recovery = h.dispatch('Target.detachedFromTarget', { sessionId: 'old', targetId: 'target' });
        const signal = await started.promise;
        await require('../../engine/runtime-settings').applyRuntimeSettings.call(h.engine, h.item.port, profile, fp, {
          trackOn: h.item, phase: 'watch-ensure', appliedTargetIds: h.item.fpAppliedTargets,
          observedTabs: [{ id: 'target', url: 'https://example.test/active' }],
        });
        assert.ok(!h.item.fingerprintPageConnections?.has('target'));
        if (outcome === 'destroyed' || outcome === 'lateTimeout') {
          h.item.fpTabFailures = new Map([['target', 1]]);
          h.dispatch('Target.targetDestroyed', { targetId: 'target' });
          assert.equal(signal.aborted, true);
          assert.equal(h.item.fpTabFailures.size, 0);
        }
        finish.resolve();
        await recovery;
        assert.equal(h.item.fingerprintRecoveries.size, 0);
        assert.equal(h.item.fingerprintSessionStates.has('recovered'), outcome === 'success');
        assert.equal(h.item.fpAppliedTargets.has('target'), outcome === 'success');
        assert.equal(h.engine.stopped === true, outcome === 'refused');
        assert.ok(!h.commands.some(c => c.method === 'Target.closeTarget'));
      } finally { finish.resolve(); h.cleanup(); }
    });
  }
  await test('worker teardown can outlive two still-live CDP snapshots', async () => {
    const behavior = {}, h = await harness('worker', behavior);
    try {
      await h.startup;
      let reads = 0;
      const secondRead = deferred();
      behavior.targets = (target) => {
        if (++reads === 2) secondRead.resolve();
        return { targetInfos: [target] }; // both snapshots were taken before destruction
      };
      const checking = h.dispatch('Target.detachedFromTarget', { sessionId: 'old', targetId: 'target' });
      await secondRead.promise;
      assert.equal(reads, 2);
      assert.equal(h.engine.stopped, undefined);
      h.dispatch('Target.targetDestroyed', { targetId: 'target' });
      await checking;
      assert.equal(h.engine.stopped, undefined);
    } finally { h.cleanup(); }
  });
  for (const [type, ready] of [['iframe', true], ['iframe', false], ['page', true], ['page', false]]) {
    await test(`${type} can leave discovery after its session detaches (${ready ? 'ready' : 'setting up'})`, async () => {
      const enteredSetup = deferred(), finishSetup = deferred();
      const behavior = { initial: false, url: 'https://example.test/frame', apply: () => {
        enteredSetup.resolve();
        return ready ? undefined : finishSetup.promise;
      } };
      const h = await harness(type, behavior);
      try {
        await h.startup;
        const setup = h.attach('authorization');
        if (ready) await setup;
        else await enteredSetup.promise;
        let reads = 0;
        // Cross-site frames and closing authorization tabs can still appear
        // in consecutive discovery snapshots after their sessions detach.
        behavior.targets = (target) => ({ targetInfos: ++reads < 3 ? [target] : [] });
        await h.dispatch('Target.detachedFromTarget', { sessionId: 'authorization', targetId: 'target' });
        await setup;
        assert.equal(h.engine.stopped, undefined);
        assert.equal(h.commands.some((call) => call.method === 'Target.closeTarget'), false);
        assert.equal(reads, 3);
      } finally { finishSetup.resolve(); h.cleanup(); }
    });
  }
  await test('a closed connection cannot invalidate a replacement after a delayed target check', async () => {
    const behavior = {}, h = await harness('page', behavior);
    const confirmation = deferred(), secondRead = deferred();
    let reads = 0;
    try {
      await h.startup;
      behavior.targets = (target) => {
        if (++reads === 1) return { targetInfos: [target] };
        secondRead.resolve();
        return confirmation.promise;
      };
      const checking = h.dispatch('Target.detachedFromTarget', { sessionId: 'old', targetId: 'target' });
      await secondRead.promise;
      assert.equal(reads, 2);
      h.connection.close();
      h.item.workerFingerprintConnection = { close() {} };
      confirmation.resolve({ targetInfos: [{ targetId: 'target', type: 'page' }] });
      await checking;
      assert.equal(h.engine.stopped, undefined);
    } finally { h.cleanup(); }
  });
  await test('a burst of detached tabs shares one snapshot and cancels it when all targets are destroyed', async () => {
    const behavior = {}, h = await harness('page', behavior);
    const read = deferred(), response = deferred();
    try {
      await h.startup;
      const pages = Array.from({ length: 24 }, (_, index) => `page-${index}`);
      await Promise.all(pages.map(id => h.attach(id, id)));
      let reads = 0;
      behavior.targets = (_target, { signal }) => { reads++; read.resolve(signal); return response.promise; };
      const detached = pages.map(id => h.dispatch('Target.detachedFromTarget', { sessionId: id, targetId: id }));
      const signal = await read.promise;
      assert.equal(reads, 1);
      h.dispatch('Target.targetDestroyed', { targetId: pages[0] });
      await detached[0];
      assert.equal(signal.aborted, false, 'other detached tabs still need the same in-flight snapshot');
      for (const id of pages.slice(1)) h.dispatch('Target.targetDestroyed', { targetId: id });
      await Promise.all(detached);
      assert.equal(signal.aborted, true);
      assert.equal(reads, 1);
      assert.equal(h.engine.stopped, undefined);

      await h.attach('close-fast', 'close-fast');
      const fast = h.dispatch('Target.detachedFromTarget', { sessionId: 'close-fast', targetId: 'close-fast' });
      h.dispatch('Target.targetDestroyed', { targetId: 'close-fast' });
      await fast;
      assert.equal(reads, 1, 'destruction before dispatch skips the snapshot entirely');
    } finally { response.resolve({ targetInfos: [] }); h.cleanup(); }
  });
  await test('a detach after dispatch uses its own fresh snapshot and still detects a live target', async () => {
    const behavior = {}, h = await harness('page', behavior);
    const firstRead = deferred(), formerSnapshot = deferred();
    try {
      await h.startup;
      let reads = 0;
      behavior.targets = () => {
        if (++reads === 1) { firstRead.resolve(); return formerSnapshot.promise; }
        return { targetInfos: [{ targetId: 'new-target', type: 'page' }] };
      };
      const formerCheck = h.dispatch('Target.detachedFromTarget', { sessionId: 'old', targetId: 'target' });
      await firstRead.promise;
      await h.attach('new', 'new-target');
      await h.dispatch('Target.detachedFromTarget', { sessionId: 'new', targetId: 'new-target' });
      assert.equal(reads, 4, 'the live target requires fresh snapshots before and after the grace period');
      assert.equal(h.engine.stopped, true);
      await formerCheck;
    } finally { formerSnapshot.resolve({ targetInfos: [] }); h.cleanup(); }
  });
  await test('initial enumerations ignore a target destroyed before the snapshot returns', async () => {
    const snapshot = deferred();
    const h = await harness('page', { targets: () => snapshot.promise });
    let timer;
    try {
      h.dispatch('Target.targetDestroyed', { targetId: 'target' });
      snapshot.resolve({ targetInfos: [{ targetId: 'target', type: 'page' }] });
      await Promise.race([h.startup, new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Startup still waits for the destroyed target')), 250);
      })]);
      assert.equal(h.commands.some((call) => call.method === 'Runtime.runIfWaitingForDebugger'), false);
    } finally { clearTimeout(timer); h.cleanup(); }
  });
  await test('target destruction releases request and network state without a separate detach', async () => {
    const h = await harness('page');
    try {
      await h.startup;
      h.item.networkConditionsSessions = new Set(['old']);
      const request = { sessionId: 'old', params: { requestId: 'request' } };
      h.item.workerScriptPrefixer.track(request);
      assert.equal(h.item.workerScriptPrefixer.hasTracked(request), true);
      h.dispatch('Target.targetDestroyed', { targetId: 'target' });
      assert.equal(h.item.networkConditionsSessions.size, 0);
      assert.equal(h.item.workerScriptPrefixer.hasTracked(request), false);
    } finally { h.cleanup(); }
  });
  await test('detach during Fetch registration prevents resume and later interception commands', async () => {
    for (const type of ['worker', 'page']) {
      const gate = deferred(), h = await harness(type, { fetch: () => gate.promise });
      try {
        assert.equal(h.commands.some((call) => call.method === 'Fetch.enable'), true);
        h.dispatch('Target.detachedFromTarget', { sessionId: 'old', targetId: 'target' });
        await assert.rejects(h.startup, /detached/);
        const count = h.commands.length;gate.resolve({});await turn();
        assert.equal(h.commands.length, count);
        assert.equal(h.commands.some((call) => call.method === 'Runtime.runIfWaitingForDebugger'), false);
      } finally { gate.resolve({});h.cleanup(); }
    }
  });
  await test('detach during debugger resume cannot republish worker or page readiness', async () => {
    for (const type of ['worker', 'page']) {
      const gate = deferred();const h = await harness(type, { resume: () => gate.promise });
      try {
        assert.equal(h.commands.some((call) => call.method === 'Runtime.runIfWaitingForDebugger'), true);
        h.dispatch('Target.detachedFromTarget', { sessionId: 'old', targetId: 'target' });
        await assert.rejects(h.startup, /detached/);gate.resolve({});await turn();
        assert.equal(h.item.fpAppliedTargets?.has('target') || false, false);
        assert.equal(h.item.attachedWorkerTargets?.has('target') || false, false);
      } finally { gate.resolve({});h.cleanup(); }
    }
  });
  await test('closing during a pending command cancels continuation without late browser commands', async () => {
    const gate = deferred();const h = await harness('worker', { evaluate: () => gate.promise });
    try {
      h.item.workerFingerprintConnection.close();await assert.rejects(h.startup, /closed/);
      const count = h.commands.length;gate.resolve({});await turn();
      assert.equal(h.commands.length, count);
      assert.equal(h.item.fingerprintTargetSessions.size, 0);
    } finally { gate.resolve({});h.cleanup(); }
  });
  await test('losing an already-ready live session stops the browser; destroyed targets do not', async () => {
    for (const destroyed of [false, true]) {
      const h = await harness('worker');
      try {
        await h.startup;
        if (destroyed) h.dispatch('Target.targetDestroyed', { targetId: 'target' });
        await h.dispatch('Target.detachedFromTarget', { sessionId: 'old', targetId: 'target' });
        assert.equal(h.engine.stopped === true, !destroyed);
      } finally { h.cleanup(); }
    }
  });
  const newTabFrameUrl = 'chrome-untrusted://new-tab-page/one-google-bar';
  await test('a Chrome new-tab iframe that attached without a URL can detach while still listed', async () => {
    const behavior = { url: '' };
    const h = await harness('iframe', behavior);
    try {
      await h.startup;
      assert.equal(h.item.fingerprintSessionStates.get('old')?.ready, true);
      behavior.targets = (target) => ({ targetInfos: [{ ...target, url: newTabFrameUrl }] });
      await h.dispatch('Target.detachedFromTarget', { sessionId: 'old', targetId: 'target' });
      assert.equal(h.engine.stopped, undefined);
      assert.equal(h.item.fingerprintSessionStates.has('old'), false);
    } finally { h.cleanup(); }
  });
  await test('an ordinary iframe that attaches without a URL still requires a live session', async () => {
    const behavior = { url: '' };
    const h = await harness('iframe', behavior);
    try {
      await h.startup;
      behavior.targets = (target) => ({ targetInfos: [{ ...target, url: 'https://example.test/frame' }] });
      await h.dispatch('Target.detachedFromTarget', { sessionId: 'old', targetId: 'target' });
      assert.equal(h.engine.stopped, true);
    } finally { h.cleanup(); }
  });
  await test('a Chrome new-tab iframe can detach while setup is still pending', async () => {
    const gate = deferred();
    const behavior = { url: '', apply: () => gate.promise };
    const h = await harness('iframe', behavior);
    try {
      behavior.targets = (target) => ({ targetInfos: [{ ...target, url: newTabFrameUrl }] });
      await h.dispatch('Target.detachedFromTarget', { sessionId: 'old', targetId: 'target' });
      await h.startup;
      assert.equal(h.commands.some((call) => call.method === 'Target.closeTarget'), false);
      assert.equal(h.engine.stopped, undefined);
    } finally { gate.resolve({}); h.cleanup(); }
  });
  await test('a font bridge callback cannot retry after its session has closed', async () => {
    const behavior = {}, h = await harness('page', behavior);
    const pending = Promise.withResolvers();
    let signal;
    try {
      await h.startup;
      h.item.fontBlobBridge = { channelName: 'test-channel', token: 'test-token' };
      const event = { name: 'test-channel', executionContextId: 7,
        payload: JSON.stringify({ action: 'getFontBytes', token: 'test-token', wanted: [] }) };
      behavior.evaluate = (_id, options) => { signal = options.signal; return pending.promise; };
      const before = h.evaluations.get('old') || 0;
      h.dispatch('Runtime.bindingCalled', event, 'old');
      await turn();
      assert.equal(h.evaluations.get('old'), before + 1);
      h.dispatch('Target.targetDestroyed', { targetId: 'target' });
      assert.ok(signal.aborted);
      pending.reject(Error('Execution context destroyed'));
      h.dispatch('Runtime.bindingCalled', event, 'old');
      await turn();
      assert.equal(h.evaluations.get('old'), before + 1);
    } finally { pending.resolve({}); h.cleanup(); }
  });
  await test('detach retires transport deadlines without invalidating a shared socket', async () => {
    const connection = new PersistentConnection('ws://test', { socket: { send() {}, close() {} } });
    const state = new FingerprintSession({ sessionId: 'page', targetId: 'target', item: {}, connection });
    const other = new FingerprintSession({ sessionId: 'live', targetId: 'other', item: {}, connection });
    try {
      for (let i = 0; i < 100; i++) await state.run(() => i);
      assert.equal(getEventListeners(state.controller.signal, 'abort').length, 0);
      const caller = new AbortController();
      const stopped = assert.rejects(state.command('Runtime.enable', {}, { signal: caller.signal }), /caller stopped/);
      await turn();
      caller.abort(Error('caller stopped'));
      await stopped;
      assert.equal(connection.pending.size, 0);
      const commands = Array.from({ length: 3 }, () =>
        assert.rejects(state.command('Runtime.enable'), { code: 'FINGERPRINT_SESSION_CANCELLED' }));
      const live = assert.rejects(other.command('Page.enable'), { code: 'FINGERPRINT_SESSION_CANCELLED' });
      await turn();
      assert.equal(connection.pending.size, 4);
      const retired = [...connection.pending.keys()].slice(0, 3);
      state.cancel('detached');
      await Promise.all(commands);
      assert.equal(connection.pending.size, 1);
      for (const id of retired) connection.expireCommand(id);
      assert.equal(connection.closed, false);
      assert.equal(connection.consecutiveTimeouts || 0, 0);
      other.cancel('closed');
      await live;
      assert.equal(connection.pending.size, 0);
    } finally { connection.close(); }
  });
  await test('a cancelled native page setup cannot issue commands after its pending command resolves', async () => {
    const gate = deferred(), commands = [], item = { profile }, connection = { command: async (method) => {
      commands.push(method);if (method === 'Emulation.setUserAgentOverride') return gate.promise;
      return method === 'Page.addScriptToEvaluateOnNewDocument' ? { identifier: 'script' } : {};
    } };
    const state = new FingerprintSession({ sessionId: 'page', targetId: 'target', item, connection });
    const task = injection.applyFingerprintToSession.call({ networkInfo: new Map() }, connection, 'page', item, fp,
      { type: 'page', targetId: 'target', waitingForDebugger: true, setupGuard: state });
    const rejection = assert.rejects(task, { code: 'FINGERPRINT_SESSION_CANCELLED' });
    await turn();state.cancel('detached');await rejection;
    const before = commands.length;gate.resolve({});await turn();
    assert.equal(commands.length, before);assert.equal(item.fpAppliedHash, undefined);
  });
  await test('excluded internal workers are resumed without claiming verified fingerprint delivery', async () => {
    for (const type of ['worker', 'shared_worker', 'service_worker']) {
      const h = await harness(type, { url: 'chrome-extension://internal/worker.js' });
      try {
        await h.startup;await turn();
        assert.equal(h.evaluations.size, 0);
        assert.equal(h.item.attachedWorkerTargets?.has('target') || false, false);
        assert.equal(h.item.fingerprintTargetSessions.size, 0);
        h.dispatch('Target.detachedFromTarget', { sessionId: 'old', targetId: 'target' });await turn();
        assert.equal(h.engine.stopped, undefined);
      } finally { h.cleanup(); }
    }
  });
  await test('a late iframe deadline closes the target and cancels its pending injection', async () => {
    const gate = deferred(), h = await harness('iframe', { initial: false, apply: () => gate.promise });
    const originalTimer = global.setTimeout;let expire, setup;
    try {
      await h.startup;
      global.setTimeout = (callback, delay, ...args) => {
        if (delay === 5000) expire = callback;
        return originalTimer(callback, delay, ...args);
      };
      setup = h.attach('late');await turn();global.setTimeout = originalTimer;
      assert.equal(typeof expire, 'function');expire();await setup;
      assert.equal(h.commands.some((call) => call.method === 'Target.closeTarget'), true);
      assert.equal(h.events.some((event) => event.type === 'fingerprint-injection-failed' && /timeout/.test(event.message)), true);
      const count = h.commands.length;gate.resolve({});await turn();
      assert.equal(h.commands.length, count);
      assert.equal(h.commands.some((call) => call.method === 'Runtime.runIfWaitingForDebugger'), false);
      assert.equal(h.item.fpAppliedTargets?.has('target') || false, false);
    } finally { global.setTimeout = originalTimer;gate.resolve({});await setup;h.cleanup(); }
  });
  console.log(`fingerprint-session-races-selftest: OK ${passed}/${passed}`);
})().catch((error) => { console.error(error);process.exitCode = 1; });
