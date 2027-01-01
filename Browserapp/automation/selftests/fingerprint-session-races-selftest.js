'use strict';

const assert = require('node:assert/strict');
const { getEventListeners } = require('node:events');
const { PersistentConnection } = require('../../network/cdp-connection');
const cdp = require('../../cdp');
const injection = require('../../engine/fingerprint-injection');
const { FingerprintSession, SessionLocales } = require('../../engine/fingerprint-session');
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
    if (method === 'Runtime.runIfWaitingForDebugger') return behavior.resume?.(options.sessionId, options) || {};
    if (method === 'Fetch.enable') return behavior.fetch?.(options.sessionId) || {};
    if (method === 'Emulation.setLocaleOverride') return behavior.locale?.(options.sessionId, params, options);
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

const localeConflict = () => new Error('Another locale override is already in effect');
async function localeHarness(locale, fetch) {
  const h = await harness('iframe', {
    initial: false, locale, fetch,
    apply: (_id, { setupGuard }) =>
      setupGuard.command('Emulation.setLocaleOverride', { locale: 'fr-CA' }).catch(() => {}),
  });
  await h.startup;
  h.destroy = targetId => h.dispatch('Target.targetDestroyed', { targetId });
  h.resumes = () => h.commands.filter(c => c.method === 'Runtime.runIfWaitingForDebugger').map(c => c.sessionId);
  h.calls = () => h.commands.filter(c => c.method === 'Emulation.setLocaleOverride').map(c => c.sessionId);
  return h;
}

(async () => {
  await test('a shared locale owner gives overlapping paused frames a chance to resume first', async () => {
    const b = deferred(), c = deferred();
    const h = await localeHarness(async id => {
      if (id === 'a') return;
      await (id === 'b' ? b : c).promise;
      throw localeConflict();
    });
    try {
      const first = h.attach('a', 'a');
      const second = h.attach('b', 'b');
      await turn();
      assert.deepEqual(h.resumes(), []);
      // This frame joins while the browser has yet to acknowledge b.
      const third = h.attach('c', 'c');
      await turn();
      b.resolve();
      await second;
      assert.deepEqual(h.resumes(), ['b']);
      c.resolve();
      await Promise.all([first, third]);
      assert.deepEqual(h.resumes(), ['b', 'c', 'a']);
      assert.deepEqual(h.calls(), ['a', 'b', 'c'], 'a waiting owner protects both peers without a second command');
    } finally { b.resolve(); c.resolve(); h.cleanup(); }
  });
  await test('an unresponsive frame cannot leave another frame paused', async () => {
    const gate = deferred();
    const h = await localeHarness(id => id === 'b' ? gate.promise : undefined);
    try {
      const first = h.attach('a', 'a');
      const second = h.attach('b', 'b');
      await turn();
      assert.deepEqual(h.resumes(), []);
      await first;
      assert.deepEqual(h.resumes(), ['a']);
      h.destroy('b');
      await second;
      assert.deepEqual(h.resumes(), ['a']);
      assert.equal(h.engine.stopped, undefined);
    } finally { gate.resolve(); h.cleanup(); }
  });
  for (const closed of ['a', 'b']) {
    await test('closing a pending locale participant releases its peer (' + closed + ')', async () => {
      const gate = deferred();
      const h = await localeHarness(async id => {
        if (id !== 'a') { await gate.promise; throw localeConflict(); }
      });
      try {
        const first = h.attach('a', 'a');
        const second = h.attach('b', 'b');
        await turn();
        assert.deepEqual(h.resumes(), []);
        h.destroy(closed);
        await turn();
        assert.deepEqual(h.resumes(), closed === 'b' ? ['a'] : []);
        gate.resolve();
        await Promise.all([first, second]);
        assert.deepEqual(h.resumes(), closed === 'b' ? ['a'] : ['b']);
        assert.equal(h.engine.stopped, undefined);
      } finally { gate.resolve(); h.cleanup(); }
    });
  }
  async function checkFrameDeadline(queued) {
    const { setTimeout: timer, performance: clock } = global;
    const locales = new SessionLocales();
    const owner = {}, peer = {};
    let now = 0, tick, resumes = 0;
    try {
      global.performance = { now: () => now };
      global.setTimeout = (fn, ms) => { tick = { fn, at: now + ms }; return null; };
      locales.startFrame(owner);
      locales.startFrame(peer);
      await locales.track(owner, 'fr-CA', Promise.resolve());
      const work = locales.resumeFrame(owner, () => { resumes++; });
      assert.equal(tick.at, 175);
      const conflict = async state => {
        await assert.rejects(locales.track(state, 'fr-CA', Promise.reject(localeConflict())), /already in effect/);
      };
      now = 100;
      await conflict(peer);
      const late = {}, pending = [late];
      locales.startFrame(late);
      // A queued page is not evidence of iframe backlog.
      locales.frameQueued(queued ? late : {});
      now = 150;
      await locales.resumeFrame(peer, () => {});
      // The first conflict is already running, but the new frame still
      // has an outstanding locale command in the same batch.
      now = tick.at; tick.fn();
      assert.equal(tick.at, 900);
      now = 820;
      await conflict(late);
      now = tick.at; tick.fn();
      if (queued) {
        assert.equal(tick.at, 1570);
        for (const at of [1500, 2200]) {
          now = at;
          const incoming = {};
          pending.push(incoming);
          locales.startFrame(incoming);
          await conflict(incoming);
          now = tick.at; tick.fn();
          assert.equal(tick.at, Math.min(at + 750, 2500));
        }
      }
      assert.equal(tick.at, queued ? 2500 : 1500);
      assert.equal(resumes, 0);
      now = tick.at; tick.fn();
      await work;
      assert.equal(resumes, 1);
      locales.release(peer);
      for (const frame of pending) locales.release(frame);
      locales.release(owner);
      assert.equal(locales.waitingOwners.size, 0);
      assert.equal(locales.starting.size, 0);
      assert.equal(locales.shared.size, 0);

      // The next independent batch must get the short idle limit.
      const next = {}, stalled = {};
      locales.startFrame(next);
      locales.startFrame(stalled);
      locales.frameQueued(stalled);
      await locales.track(next, 'de-DE', Promise.resolve());
      const other = locales.resumeFrame(next, () => { resumes++; });
      assert.equal(tick.at, now + 175);
      now = tick.at; tick.fn();
      await Promise.resolve();
      assert.equal(resumes, 2);
      await other;
      locales.release(stalled);
      locales.release(next);
    } finally { global.setTimeout = timer; global.performance = clock; }
  }
  await test('continuous frame arrivals cannot postpone the locale owner beyond the deadline',
    () => checkFrameDeadline(false));
  await test('only queued frames with a confirmed locale conflict get extra time, with a fixed upper bound',
    () => checkFrameDeadline(true));
  await test('a pending frame registration extends the idle window, unrelated page replies do not', async () => {
    const { setTimeout: timer, performance: clock } = global;
    const locales = new SessionLocales();
    const context = { locales, item: {}, connection: { async command() { return {}; } } };
    const owner = {};
    const frame = new FingerprintSession({ ...context, targetType: 'iframe' });
    const page = new FingerprintSession({ ...context, targetType: 'page' });
    let now = 0, tick, resumed = false;
    const install = target => target.installWithin(5000, () => target.command('Page.addScriptToEvaluateOnNewDocument'));
    try {
      global.performance = { now: () => now };
      global.setTimeout = (fn, ms) => { if (ms < 5000) tick = { fn, at: now + ms }; return null; };
      locales.startFrame(owner);
      locales.startFrame(frame);
      await locales.track(owner, 'fr-CA', Promise.resolve());
      const waiting = locales.resumeFrame(owner, () => { resumed = true; });
      now = 100;
      await assert.rejects(locales.track(frame, 'fr-CA', Promise.reject(localeConflict())), /already in effect/);
      now = tick.at; tick.fn();
      assert.equal(tick.at, 850);
      now = 600;
      await install(frame);
      now = tick.at; tick.fn();
      assert.equal(tick.at, 1350);
      assert.equal(resumed, false);
      now = 1100;
      await install(page);
      now = tick.at; tick.fn();
      await Promise.resolve();
      assert.equal(resumed, true);
      await waiting;
      locales.release(frame);
      locales.release(owner);
    } finally { global.setTimeout = timer; global.performance = clock; }
  });
  await test('independent locale owners do not delay each other or wait for debugger replies', async () => {
    const locales = new SessionLocales();
    const a = {}, b = {};
    const gate = deferred();
    const calls = [];
    locales.startFrame(a);
    locales.startFrame(b);
    await locales.track(a, 'fr-CA', Promise.resolve());
    const first = locales.resumeFrame(a, () => { calls.push('a'); return gate.promise; });
    assert.deepEqual(calls, []);
    await locales.track(b, 'fr-CA', Promise.resolve());
    await locales.resumeFrame(b, () => { calls.push('b'); });
    assert.deepEqual(calls, ['a', 'b']);
    assert.equal(locales.waitingOwners.size, 0);
    gate.resolve();
    await first;
  });
  await test('shared renderer locale transfers once per release, skipping refused and destroyed frames', async () => {
    let owner;
    const h = await localeHarness((id, params) => {
      assert.equal(params.locale, 'fr-CA');
      if (id === 'refused') throw new Error('unsupported');
      if (owner) throw localeConflict();
      owner = id;
    });
    try {
      for (const id of ['a', 'b', 'c', 'gone', 'refused']) await h.attach(id, id);
      h.destroy('gone');
      h.destroy('refused');
      await turn();
      // Late frames with a conflict get one more attempt before resume.
      // A non-conflict error must not take that path.
      const initial = ['a', 'b', 'b', 'c', 'c', 'gone', 'gone', 'refused'];
      assert.deepEqual(h.calls(), initial);
      owner = null;
      h.destroy('a');
      h.destroy('a');
      await turn(); await turn();
      assert.deepEqual(h.calls().slice(initial.length), ['b', 'c']);
      assert.equal(owner, 'b');
      owner = null;
      h.destroy('b');
      await turn(); await turn();
      assert.equal(owner, 'c');
      assert.deepEqual(h.calls().slice(initial.length), ['b', 'c', 'c']);
      assert.equal(h.events.some(event => event.type === 'fingerprint-locale-warning'), false);
    } finally { h.cleanup(); }
  });
  await test('a late paused frame submits a bounded locale retry before resume without waiting for its reply', async () => {
    const ready = deferred(), reply = deferred();
    let retry = false;
    const h = await localeHarness(id => {
      if (id === 'owner') return;
      if (!retry) throw localeConflict();
      return reply.promise;
    }, id => id === 'peer' ? ready.promise : undefined);
    try {
      const owner = h.attach('owner', 'owner');
      const peer = h.attach('peer', 'peer');
      await owner;
      assert.deepEqual(h.resumes(), ['owner']);
      retry = true;
      ready.resolve();
      await turn();
      assert.deepEqual(h.calls(), ['owner', 'peer', 'peer']);
      const commands = h.commands.filter(c => c.sessionId === 'peer').map(c => c.method);
      assert.deepEqual(commands.slice(-2), ['Emulation.setLocaleOverride', 'Runtime.runIfWaitingForDebugger']);
      await peer;
      h.destroy('peer');
      reply.resolve();
      await turn();
      assert.equal(h.events.some(e => e.type === 'fingerprint-locale-warning'), false);
    } finally { ready.resolve(); reply.resolve(); h.cleanup(); }
  });
  await test('a frame joining after its owner resumed can recover before the delayed detach event', async () => {
    const gate = deferred();
    let owner = 'first';
    const h = await localeHarness(id => {
      if (owner && owner !== id) throw localeConflict();
      owner = id;
    }, id => id === 'late' ? gate.promise : undefined);
    try {
      await h.attach('first', 'first');
      const late = h.attach('late', 'late');
      await turn();
      assert.deepEqual(h.calls(), ['first', 'late']);
      // Chromium has already reset the process default on removal.
      owner = null;
      gate.resolve();
      await late;
      assert.equal(owner, 'late');
      assert.deepEqual(h.resumes(), ['first', 'late']);
      h.destroy('first');
      await turn();
      assert.deepEqual(h.calls(), ['first', 'late', 'late']);
    } finally { gate.resolve(); h.cleanup(); }
  });
  await test('a burst of unprotected frames shares recovery slots without blocking the fifth resume', async () => {
    const attempts = new Map(), pending = new Map(), replies = deferred();
    const h = await localeHarness((id, params, options) => {
      if (id === 'owner') return;
      const count = (attempts.get(id) || 0) + 1;
      attempts.set(id, count);
      if (count === 1) throw localeConflict();
      pending.set(id, options.signal);
      return replies.promise;
    });
    try {
      const ids = ['owner', 'a', 'b', 'c', 'd', 'e'];
      for (const id of ids) await h.attach(id, id);
      assert.deepEqual([...pending.keys()], ['a', 'b', 'c', 'd']);
      assert.deepEqual(h.resumes(), ids);
      h.destroy('owner');
      await turn();
      assert.equal(pending.size, 4);
      h.destroy('a');
      await turn(); await turn();
      assert.equal(pending.get('a').aborted, true);
      assert.equal(pending.has('e'), true);
      replies.resolve();
      await turn(); await turn();
      assert.deepEqual([...attempts.values()], [2, 2, 2, 2, 2]);
    } finally { replies.resolve(); h.cleanup(); }
  });
  await test('a paused peer gets a free recovery slot before already running pages', async () => {
    const gate = deferred(), replies = deferred();
    let released = false;
    const h = await localeHarness(id => {
      if (id === 'owner') return;
      if (!released) throw localeConflict();
      return replies.promise;
    }, id => id === 'last' ? gate.promise : undefined);
    try {
      const active = ['owner', 'a', 'b', 'c', 'd', 'e'];
      for (const id of active) await h.attach(id, id);
      const last = h.attach('last', 'last');
      await turn();
      released = true;
      h.destroy('owner');
      await turn();
      const earlier = ['owner', ...active.slice(1).flatMap(id => [id, id])];
      assert.deepEqual(h.calls(), [...earlier, 'last', 'last', 'a', 'b', 'c']);
      gate.resolve();
      await last;
      assert.equal(h.resumes().at(-1), 'last');
      replies.resolve();
      await turn(); await turn();
      assert.deepEqual(h.calls().slice(-2), ['d', 'e']);
    } finally { gate.resolve(); replies.resolve(); h.cleanup(); }
  });
  await test('a newer session cannot have caused an earlier locale conflict', async () => {
    let released = false;
    const h = await localeHarness(id => {
      if (id.startsWith('resident') && !released) throw localeConflict();
    });
    try {
      await h.attach('owner', 'owner');
      const residents = Array.from({ length: 8 }, (_, i) => 'resident-' + i);
      for (const id of residents) await h.attach(id, id);
      for (let i = 0; i < 8; i++) {
        const id = 'transient-' + i;
        await h.attach(id, id);
        h.destroy(id);
        await turn(); await turn();
      }
      const attempts = () => h.calls().filter(id => id.startsWith('resident'));
      const initial = residents.flatMap(id => [id, id]);
      assert.deepEqual(attempts(), initial);
      released = true;
      h.destroy('owner');
      await turn(); await turn(); await turn();
      assert.deepEqual(attempts(), [...initial, ...residents]);
    } finally { h.cleanup(); }
  });
  await test('a locale owner registered before a pending conflict reply can still release its peer', async () => {
    const gate = deferred();
    let released = false;
    const h = await localeHarness(async id => {
      if (id === 'peer' && !released) {
        await gate.promise;
        throw localeConflict();
      }
    });
    try {
      const peer = h.attach('peer', 'peer');
      await turn();
      const owner = h.attach('owner', 'owner');
      await turn();
      gate.resolve();
      await Promise.all([peer, owner]);
      released = true;
      h.destroy('owner');
      await turn(); await turn();
      assert.deepEqual(h.calls(), ['peer', 'owner', 'peer']);
    } finally { gate.resolve(); h.cleanup(); }
  });
  await test('a late locale conflict recovers even if the owner already detached', async () => {
    const entered = deferred(), gate = deferred();
    let attempts = 0;
    const h = await localeHarness(async id => {
      if (id !== 'b' || ++attempts !== 1) return;
      entered.resolve(); await gate.promise;
      throw localeConflict();
    });
    try {
      await h.attach('a', 'a');
      const setup = h.attach('b', 'b');
      await entered.promise;
      h.destroy('a');
      await turn();
      gate.resolve(); await setup; await turn();
      assert.deepEqual(h.calls(), ['a', 'b', 'b']);
    } finally { gate.resolve(); h.cleanup(); }
  });
  await test('locale recovery is bounded and cancellation frees its slots without waiting for a reply', async () => {
    const pending = new Map(), gate = deferred();
    let retry = false;
    const h = await localeHarness((id, _params, options) => {
      if (id === 'a') return;
      if (!retry) throw localeConflict();
      pending.set(id, options);
      return gate.promise;
    });
    try {
      for (const id of 'abcdefghij') await h.attach(id, id);
      retry = true;
      h.destroy('a');
      await turn();
      assert.equal(pending.size, 4);
      for (const [id, options] of pending) {
        assert.equal(options.trackTimeouts, false);
        assert.equal(options.timeout, 2500);
        h.destroy(id);
        assert.equal(options.signal.aborted, true);
      }
      await turn(); await turn();
      assert.equal(pending.size, 8);
      h.item.stopping = true;
      gate.resolve();
      await turn(); await turn();
      assert.equal(pending.size, 8);
    } finally { gate.resolve(); h.cleanup(); }
  });
  await test('a timed-out regional format retry stays eligible when the earlier owner closes', async () => {
    const method = 'Emulation.setLocaleOverride';
    let attempts = 0;
    const h = await localeHarness(id => {
      if (id !== 'peer') return;
      if (++attempts === 1) throw localeConflict();
      if (attempts === 2) throw Object.assign(Error('lost reply'), { code: 'CDP_COMMAND_TIMEOUT', method });
    });
    try {
      await h.attach('owner', 'owner');
      await h.attach('peer', 'peer');
      await turn(); await turn();
      assert.equal(attempts, 2, 'a timeout must not cause an immediate retry loop');
      assert.deepEqual(h.resumes(), ['owner', 'peer']);
      assert.deepEqual(h.events.filter(e => e.type === 'fingerprint-locale-warning').map(e => e.message), ['lost reply']);
      await h.attach('later', 'later');
      h.destroy('later');
      await turn();
      assert.equal(attempts, 2);
      h.destroy('owner');
      await turn(); await turn();
      assert.equal(attempts, 3);
      h.destroy('peer');
      await turn();
      assert.equal(attempts, 3);
    } finally { h.cleanup(); }
  });
  await test('a regional format retry with a lost acknowledgement may itself own the renderer', async () => {
    let owner = 'first';
    const h = await localeHarness(id => {
      if (owner === id) return;
      if (owner) throw localeConflict();
      owner = id;
      if (id === 'second') throw Error('CDP timeout: Emulation.setLocaleOverride');
    });
    try {
      for (const id of ['first', 'second', 'third']) await h.attach(id, id);
      owner = null;
      h.destroy('first');
      await turn(); await turn();
      assert.equal(owner, 'second');
      assert.equal(h.calls().length, 7);
      owner = null;
      h.destroy('second');
      await turn(); await turn();
      assert.equal(owner, 'third');
      assert.equal(h.calls().length, 8);
      assert.equal(h.engine.stopped, undefined);
    } finally { h.cleanup(); }
  });
  for (const departed of ['owner', 'later']) {
    await test('a late regional format timeout only reacts to a possible owner leaving (' + departed + ')', async () => {
      const gate = deferred();
      let attempts = 0;
      const h = await localeHarness(async id => {
        if (id !== 'peer') return;
        if (++attempts === 1) throw localeConflict();
        if (attempts === 2) {
          await gate.promise;
          throw Error('CDP timeout: Emulation.setLocaleOverride');
        }
      });
      try {
        for (const id of ['owner', 'peer', 'later']) await h.attach(id, id);
        h.destroy(departed);
        gate.resolve();
        await turn(); await turn(); await turn();
        assert.equal(attempts, departed === 'owner' ? 3 : 2);
        h.destroy(departed === 'owner' ? 'later' : 'owner');
        await turn(); await turn();
        assert.equal(attempts, 3);
      } finally { gate.resolve(); h.cleanup(); }
    });
  }
  await test('late detach events do not turn retired sessions into regional format warnings', async () => {
    let retry = false;
    const replies = {
      removed: 'Session with given id not found.', gone: 'No session with given id',
      closed: 'Session closed', target: 'Target closed.', failed: 'Session closed during unrelated work',
    };
    const h = await localeHarness(id => {
      if (id === 'owner') return;
      if (!retry) throw localeConflict();
      if (replies[id]) throw new Error(replies[id]);
    });
    try {
      const ids = [...Object.keys(replies), 'live'];
      for (const id of ['owner', ...ids]) await h.attach(id, id);
      retry = true;
      h.destroy('owner');
      await turn(); await turn(); await turn();
      const expected = ['owner', ...ids.flatMap(id => [id, id]), ...ids];
      assert.deepEqual(h.calls(), expected);
      const warnings = h.events.filter(e => e.type === 'fingerprint-locale-warning');
      assert.deepEqual(warnings.map(e => e.message), [replies.failed]);
      for (const id of Object.keys(replies)) h.destroy(id);
      await turn();
      assert.deepEqual(h.calls(), expected);
      assert.equal(h.engine.stopped, undefined);
    } finally { h.cleanup(); }
  });
  await test('a renderer crash recovers surviving frames and isolates diagnostics failures', async () => {
    let released = false, warnings = 0;
    const h = await localeHarness(id => {
      if (id === 'a') return;
      if (!released) throw localeConflict();
      if (id === 'b') throw new Error('unavailable');
    });
    try {
      for (const id of ['a', 'b', 'c', 'd']) await h.attach(id, id);
      h.engine.emit = event => {
        if (event.type === 'fingerprint-locale-warning') {
          warnings++;
          throw new Error('sink closed');
        }
      };
      h.dispatch('Inspector.targetCrashed', {}, 'd');
      released = true;
      h.dispatch('Inspector.targetCrashed', {}, 'a');
      h.dispatch('Target.targetCrashed', { targetId: 'a' });
      await turn(); await turn();
      assert.deepEqual(h.calls(), ['a', 'b', 'b', 'c', 'c', 'd', 'd', 'b', 'c']);
      assert.equal(warnings, 1);
      assert.equal(h.item.fingerprintWarnings.filter(message => message.includes('区域格式')).length, 1);
    } finally { h.cleanup(); }
  });
  await test('queued locale work cannot run on a replaced connection', async () => {
    const h = await localeHarness(id => { if (id !== 'a') throw localeConflict(); });
    try {
      await h.attach('a', 'a');
      await h.attach('b', 'b');
      h.destroy('a');
      h.item.workerFingerprintConnection = null;
      await turn();
      assert.deepEqual(h.calls(), ['a', 'b', 'b']);
    } finally { h.connection.close(); h.cleanup(); }
  });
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
  await test('a renderer crash cancels its policy update and the old sweep cannot verify a replacement', async () => {
    const h = await harness('page');
    const started = deferred();
    try {
      await h.startup;
      const state = h.item.fingerprintSessionStates.get('old');
      h.dispatch('Page.frameNavigated', { frame: { id: 'target', loaderId: 'prior' } }, 'old');
      const generation = state.renderer.signal;
      h.engine.profiles = new Map([[profile.id, { ...profile, advanced: { blockVideo: true } }]]);
      const command = h.connection.command.bind(h.connection);
      h.connection.command = (method, params, options) => {
        if (method !== 'Network.enable') return command(method, params, options);
        started.resolve(options);
        return new Promise(() => {});
      };
      const run = () => require('../../engine/runtime-settings').applyRuntimeSettings.call(h.engine, h.item.port, profile, fp, {
        trackOn: h.item, phase: 'watch-ensure', appliedTargetIds: h.item.fpAppliedTargets,
        observedTabs: [{ id: 'target', url: 'about:blank' }],
      });
      const pending = run();
      const options = await started.promise;
      assert.equal(options.trackTimeouts, false);
      h.dispatch('Inspector.targetCrashed', {}, 'old');
      h.dispatch('Target.targetCrashed', { targetId: 'target' });
      assert.equal(options.signal.aborted, true);
      assert.equal(generation.aborted, true);
      assert.equal(state.controller.signal.aborted, false);
      assert.equal(h.item.fpAppliedTargets.has('target'), false);
      assert.equal(h.events.filter(e => e.type === 'fingerprint-renderer-crashed').length, 1);
      h.dispatch('Page.frameNavigated', { frame: { id: 'child', loaderId: 'a' } }, 'old');
      assert.strictEqual(state.renderer.signal, generation);
      h.dispatch('Inspector.targetReloadedAfterCrash', {}, 'old');
      h.dispatch('Page.frameNavigated', { frame: { id: 'target', loaderId: 'prior' } }, 'old');
      assert.strictEqual(state.renderer.signal, generation, 'only a new committed document can recover this page');
      h.dispatch('Page.frameNavigated', { frame: { id: 'target', loaderId: 'new' } }, 'old');
      await pending;
      assert.notStrictEqual(state.renderer.signal, generation);
      assert.equal(state.renderer.signal.aborted, false);
      assert.equal(state.verifyAfterCrash, true);
      assert.equal(h.item.fpAppliedTargets.has('target'), false);
      assert.equal(h.engine.stopped, undefined);
    } finally { h.cleanup(); }
  });
  await test('a renderer that fails during initial setup never releases the barrier as ready', async () => {
    const gate = deferred();
    const h = await harness('page', { apply: () => gate.promise });
    try {
      h.dispatch('Target.targetCrashed', { targetId: 'target' });
      await assert.rejects(h.startup, /Renderer crashed/);
      assert.ok(!h.item.fpAppliedTargets?.has('target'));
      assert.ok(!h.commands.some(call => call.method === 'Runtime.runIfWaitingForDebugger'));
    } finally { gate.resolve(); h.cleanup(); }
  });
  const closeCases = ['stall', 'refused', 'user-closed', 'lost-ack', 'negative-ack', 'bad-list', 'changed-connection'];
  for (const outcome of ['recover', 'late', 'navigate', 'replace', 'revert', 'stale-sibling', 'strict', ...closeCases]) {
    await test('page-specific policy deadlines keep the shared socket independent: ' + outcome, async () => {
      const h = await harness('page');
      const savedTabs = cdp.tabs;
      const tabs = [{ id: 'target', url: 'about:blank' }, { id: 'keeper', url: 'about:blank' }];
      const stalled = Object.assign(Error('CDP timeout: Network.enable'), { code: 'CDP_COMMAND_TIMEOUT', method: 'Network.enable' });
      let tries = 0, closed = 0, healthyUpdates = 0;
      try {
        await h.startup;
        await h.attach('healthy', 'keeper');
        const state = h.item.fingerprintSessionStates.get('old');
        const original = h.connection.command.bind(h.connection);
        h.engine.profiles = new Map([[profile.id, { ...profile, advanced: { blockVideo: true } }]]);
        cdp.tabs = async () => {
          if (tries >= 3 && outcome === 'revert') h.engine.profiles.delete(profile.id);
          if (tries >= 3 && outcome === 'stale-sibling') h.item.fingerprintRecoveries = new Map([['keeper', {}]]);
          if (tries >= 3 && outcome === 'navigate') {
            h.dispatch('Page.frameNavigated', { frame: { id: 'target', loaderId: 'new-document' } }, 'old');
          }
          if (tries >= 3 && outcome === 'replace') {
            await h.attach('replacement', 'target');
            await h.dispatch('Target.detachedFromTarget', { sessionId: 'old', targetId: 'target' });
          }
          return tabs;
        };
        h.connection.command = (method, params, options) => {
          if (method === 'Network.enable' && options.sessionId === 'old') {
            tries++;
            if (outcome !== 'strict') assert.equal(options.trackTimeouts, false);
            if (tries === 4) assert.equal(options.timeout, 1500);
            if (!(tries === 3 && outcome === 'recover') && !(tries === 4 && outcome === 'late')) throw stalled;
          }
          if (method === 'Network.setBlockedURLs' && options.sessionId === 'healthy') healthyUpdates++;
          if (method === 'Target.closeTarget') {
            assert.equal(params.targetId, 'target');
            closed++;
            if (outcome === 'user-closed') throw Error('No target with given id found');
            if (outcome === 'lost-ack') throw Object.assign(Error('deadline'), { code: 'CDP_COMMAND_TIMEOUT', method });
            return { success: !['refused', 'negative-ack'].includes(outcome) };
          }
          if (method === 'Target.getTargets' && closed) {
            if (outcome === 'changed-connection') h.item.workerFingerprintConnection = { close() {} };
            const targetInfos = [{ type: 'page', targetId: 'keeper' }];
            if (outcome === 'refused') targetInfos.push({ type: 'page', targetId: 'target' });
            if (outcome === 'bad-list') targetInfos.push({ type: 'page', targetId: ' ' });
            return { targetInfos };
          }
          return original(method, params, options);
        };
        const run = () => require('../../engine/runtime-settings').applyRuntimeSettings.call(h.engine, h.item.port, profile, fp, {
          phase: 'watch-ensure', trackOn: h.item, appliedTargetIds: h.item.fpAppliedTargets,
          observedTabs: tabs, verifyApplied: outcome === 'strict',
        });
        if (outcome === 'strict') {
          await assert.rejects(run(), stalled);
          assert.equal(tries, 1);
          assert.equal(closed, 0);
          return;
        }
        await run(); await run();
        assert.equal(state.policyTimeouts, 2);
        assert.equal(closed, 0);
        assert.equal(healthyUpdates, 1, 'healthy tab updates before the stuck page recovers');
        if (['refused', 'stale-sibling', 'bad-list'].includes(outcome)) await assert.rejects(run(), stalled);
        else await run();
        assert.equal(tries, outcome === 'recover' ? 3 : 4);
        if (['recover', 'late', 'navigate'].includes(outcome)) assert.equal(state.policyTimeouts, 0);
        assert.equal(closed, closeCases.includes(outcome) ? 1 : 0);
        assert.equal(h.item.fpAppliedTargets.has('keeper'), true);
        assert.equal(h.item.fpAppliedTargets.has('target'), !['stall', 'user-closed', 'lost-ack', 'negative-ack'].includes(outcome));
        assert.equal(h.events.some(e => e.type === 'fingerprint-unresponsive-tab-closed'), outcome === 'stall');
        assert.equal(h.connection.closed, false);
      } finally { cdp.tabs = savedTabs; h.cleanup(); }
    });
  }
  for (const failure of ['Network.enable', 'Runtime.addBinding', 'stale-probe', 'missing-hash', 'strict']) {
    await test('a confirmed recovery retries only repeatable steps and verifies the current document: ' + failure, async () => {
      const h = await harness('page');
      const savedTabs = cdp.tabs;
      const tabs = [{ id: 'target', url: 'https://example.test/', webSocketDebuggerUrl: 'ws://127.0.0.1/page' }];
      const config = { userAgent: 'session-test', platform: 'Win32', hardwareConcurrency: 8 };
      const method = failure === 'Network.enable' ? failure : 'Runtime.addBinding';
      const stalled = Object.assign(Error('deadline'), { code: 'CDP_COMMAND_TIMEOUT', method });
      try {
        await h.startup;
        cdp.tabs = async () => tabs;
        const state = h.item.fingerprintSessionStates.get('old');
        state.fingerprintHash = failure === 'missing-hash' ? '' : injection.fingerprintConfigHash(config);
        h.item.fontBlobBridge = { channelName: 'testBridge' };
        h.engine.profiles = new Map([[profile.id, { ...profile, advanced: { blockVideo: true } }]]);
        const navigate = loaderId => h.dispatch('Page.frameNavigated', { frame: { id: 'target', loaderId } }, 'old');
        h.dispatch('Inspector.targetCrashed', {}, 'old');
        navigate('reloaded');
        let first = true;
        const original = h.connection.command.bind(h.connection);
        h.connection.command = (name, params, options) => {
          if (first && name === method && failure !== 'stale-probe') { first = false; throw stalled; }
          if (name === 'Runtime.evaluate') {
            if (first && failure === 'stale-probe') {
              first = false;
              navigate('moved');
              throw Error('Execution context was destroyed.');
            }
            return { result: { value: config } };
          }
          return original(name, params, options);
        };
        const run = () => require('../../engine/runtime-settings').applyRuntimeSettings.call(h.engine, h.item.port, profile, config, {
          phase: 'watch-ensure', trackOn: h.item, appliedTargetIds: h.item.fpAppliedTargets,
          observedTabs: tabs, verifyApplied: failure === 'strict',
        });
        if (failure === 'missing-hash' || failure === 'strict') {
          await assert.rejects(run(), stalled);
          return;
        }
        await run();
        assert.ok(state.verifyAfterCrash && !h.item.fpAppliedTargets.has('target'));
        if (failure === 'stale-probe') assert.ok(!h.item.fpTabFailures?.has('target'));
        await run();
        assert.ok(!state.verifyAfterCrash && h.item.fpAppliedTargets.has('target'));
        assert.ok(!h.commands.some(c => c.method === 'Page.addScriptToEvaluateOnNewDocument'));
      } finally { cdp.tabs = savedTabs; h.cleanup(); }
    });
  }
  for (const outcome of ['binding', 'probe', 'eventual', 'mismatch']) {
    await test('only persistent recovery deadlines can isolate a reloaded tab: ' + outcome, async () => {
      const h = await harness('page');
      const savedTabs = cdp.tabs;
      const config = { userAgent: 'session-test', platform: 'Win32', hardwareConcurrency: 8 };
      const tabs = [{ id: 'target', url: 'https://example.test/', webSocketDebuggerUrl: 'ws://127.0.0.1/page' },
        { id: 'keeper', url: 'about:blank' }];
      try {
        await h.startup;
        await h.attach('healthy', 'keeper');
        cdp.tabs = async () => tabs;
        const state = h.item.fingerprintSessionStates.get('old');
        state.fingerprintHash = injection.fingerprintConfigHash(config);
        h.item.fontBlobBridge = { channelName: 'testBridge' };
        h.dispatch('Inspector.targetCrashed', {}, 'old');
        h.dispatch('Page.frameNavigated', { frame: { id: 'target', loaderId: 'new' } }, 'old');
        const original = h.connection.command.bind(h.connection);
        const deadlines = [];
        h.connection.command = (name, params, options) => {
          if (options.sessionId === 'old' && name === (outcome === 'binding' ? 'Runtime.addBinding' : 'Runtime.evaluate')) {
            deadlines.push(options.timeout);
            if (outcome === 'mismatch') return { result: { value: { ...config, platform: 'Linux' } } };
            if (outcome === 'eventual' && deadlines.length === 3) return { result: { value: config } };
            throw Object.assign(Error('deadline'), { code: 'CDP_COMMAND_TIMEOUT', method: name });
          }
          if (name === 'Target.getTargets') return { targetInfos: [{ type: 'page', targetId: 'keeper' }] };
          return original(name, params, options);
        };
        const run = () => require('../../engine/runtime-settings').applyRuntimeSettings.call(h.engine, h.item.port, profile, config, {
          phase: 'watch-ensure', trackOn: h.item, appliedTargetIds: h.item.fpAppliedTargets, observedTabs: tabs,
        });
        await run(); await run();
        assert.ok(!h.commands.some(c => c.method === 'Target.closeTarget'));
        if (outcome === 'mismatch') await assert.rejects(run(), { code: 'FINGERPRINT_DELIVERY_FAILED' });
        else await run();
        const isolated = outcome === 'binding' || outcome === 'probe';
        assert.deepEqual(deadlines, [8000, 8000, outcome === 'mismatch' ? 8000 : 9500]);
        assert.deepEqual(h.commands.filter(c => c.method === 'Target.closeTarget').map(c => c.params.targetId), isolated ? ['target'] : []);
        assert.equal(h.item.fpAppliedTargets.has('target'), outcome === 'eventual');
        assert.ok(h.item.fpAppliedTargets.has('keeper'));
        assert.equal(h.item.fpTabFailures.has('target'), outcome === 'mismatch');
      } finally { cdp.tabs = savedTabs; h.cleanup(); }
    });
  }
  for (const outcome of ['navigation', 'no-commit', 'exception']) {
    await test('live policy evaluation only defers confirmed document turnover: ' + outcome, async () => {
      const h = await harness('page');
      const savedTabs = cdp.tabs;
      const tabs = [{ id: 'target', url: 'https://example.test/' }];
      try {
        await h.startup;
        cdp.tabs = async () => tabs;
        h.engine.profiles = new Map([[profile.id, { ...profile, privacy: { portScanProtect: true } }]]);
        const original = h.connection.command.bind(h.connection);
        let registrations = 0, evaluations = 0;
        h.connection.command = (name, params, options) => {
          if (name === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: String(++registrations) };
          if (name === 'Runtime.evaluate' && ++evaluations === 1) {
            if (outcome !== 'no-commit') h.dispatch('Page.frameNavigated', { frame: { id: 'target', loaderId: 'new' } }, 'old');
            if (outcome === 'exception') return { exceptionDetails: { text: 'Execution context was destroyed.' } };
            throw Error('Execution context was destroyed.');
          }
          return original(name, params, options);
        };
        const run = () => require('../../engine/runtime-settings').applyRuntimeSettings.call(h.engine, h.item.port, profile, fp, {
          phase: 'watch-ensure', trackOn: h.item, appliedTargetIds: h.item.fpAppliedTargets, observedTabs: tabs,
        });
        if (outcome !== 'navigation') return await assert.rejects(run(), /Execution context/);
        await run(); await run(); await run();
        assert.equal(evaluations, 2);
        assert.equal(registrations, 1);
      } finally { cdp.tabs = savedTabs; h.cleanup(); }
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

      await h.attach('close-next', 'close-next');
      const next = h.dispatch('Target.detachedFromTarget', { sessionId: 'close-next', targetId: 'close-next' });
      // A separate CDP message often arrives in the next poll cycle.
      await turn();
      h.dispatch('Target.targetDestroyed', { targetId: 'close-next' });
      await next;
      assert.equal(reads, 1, 'a next-turn destroy must not start a redundant browser-wide read');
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
  await test('an oversized Worker response is reported separately from its healthy page', async () => {
    const h = await harness('page');
    try {
      await h.startup;
      h.item.workerScriptPrefixDelivery = true;
      const params = { requestId: 'huge', request: { url: 'https://test.invalid/worker.js' }, resourceType: 'Other',
        responseStatusCode: 200, responseHeaders: [
          { name: 'Content-Type', value: 'application/javascript' }, { name: 'Content-Length', value: '50000000' },
        ] };
      h.item.workerScriptPrefixer.track({ params });
      h.dispatch('Fetch.requestPaused', params);
      await turn();
      assert.ok(h.commands.some(c => c.method === 'Fetch.failRequest' && c.params.requestId === 'huge'));
      const failure = h.events.find(event => event.type === 'fingerprint-injection-failed');
      assert.equal(failure.targetType, 'worker');
      assert.equal(failure.stage, 'worker-response');
      assert.equal(h.item.workerFingerprintError, failure.message);
      assert.equal(h.events.filter(event => event.type === 'worker-fingerprint-injection-failed').length, 1);
      assert.ok(h.item.fpAppliedTargets.has('target'));
      assert.equal(h.engine.stopped, undefined);
    } finally { h.cleanup(); }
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
  const resumeCommand = 'Runtime.runIfWaitingForDebugger';
  const resumeTimeout = () => Object.assign(Error('resume reply lost'), { code: 'CDP_COMMAND_TIMEOUT', method: resumeCommand });
  for (const type of ['page', 'iframe']) {
    await test(type + ' waits for a confirmed resume without repeating an acknowledged installation', async () => {
      const retry = deferred(), calls = [];
      let applied = 0;
      const h = await harness(type, { initial: false, apply() { applied++; }, resume(id, options) {
        calls.push([id, options.timeout, options.trackTimeouts]);
        if (calls.length === 1) throw resumeTimeout();
        return retry.promise;
      } });
      try {
        await h.startup;
        const attached = h.attach('late');
        await turn();
        assert.deepEqual(calls, [['late', type === 'page' ? 8000 : 5000, false], ['late', 2500, false]]);
        assert.equal(h.item.fingerprintSessionStates.get('late').ready, false);
        assert.ok(!h.item.fpAppliedTargets?.has('target'));
        retry.resolve({});
        await attached;
        assert.equal(h.item.fingerprintSessionStates.get('late').ready, true);
        assert.ok(h.item.fpAppliedTargets.has('target'));
        assert.equal(applied, 1);
        assert.equal(h.commands.filter(c => c.method === 'Fetch.enable' && c.sessionId === 'late').length, 1);
        assert.ok(!h.commands.some(c => c.method === 'Target.closeTarget'));
        assert.ok(!h.events.some(e => e.type.endsWith('-failed')));
      } finally { retry.resolve({}); h.cleanup(); }
    });
  }
  await test('a destroyed page cancels the resume check without publishing readiness or closing a peer', async () => {
    const gate = deferred();
    let second;
    const h = await harness('page', { initial: false, resume(id, options) {
      if (id !== 'retiring') return;
      if (options.timeout === 8000) throw Error('CDP timeout: ' + resumeCommand);
      second = options;
      return gate.promise;
    } });
    try {
      await h.startup;
      const attaching = h.attach('retiring', 'old-page');
      await turn();
      assert.equal(second.signal.aborted, false);
      await h.attach('keeper', 'live-page');
      h.dispatch('Target.targetDestroyed', { targetId: 'old-page' });
      await attaching;
      assert.equal(second.signal.aborted, true);
      gate.resolve({});await turn();
      assert.deepEqual([...h.item.fpAppliedTargets], ['live-page']);
      assert.ok(!h.commands.some(c => c.method === 'Target.closeTarget'));
      assert.equal(h.engine.stopped, undefined);
    } finally { gate.resolve({});h.cleanup(); }
  });
  for (const outcome of ['twice', 'refusal', 'wrong-command', 'worker']) {
    await test('a failed resume never becomes ready (' + outcome + ')', async () => {
      let attempts = 0;
      const h = await harness(outcome === 'worker' ? 'worker' : 'page', { initial: false, resume() {
        attempts++;
        if (outcome === 'refusal') throw Error('resume refused');
        if (outcome === 'wrong-command') throw Object.assign(resumeTimeout(), { method: 'Runtime.evaluate' });
        throw resumeTimeout();
      } });
      try {
        await h.startup;
        await h.attach('late');
        assert.equal(attempts, outcome === 'twice' ? 2 : 1);
        assert.equal(h.commands.filter(c => c.method === 'Target.closeTarget').length, 1);
        assert.ok(!h.item.fpAppliedTargets?.has('target'));
        assert.ok(!h.item.attachedWorkerTargets?.has('target'));
        assert.equal(h.engine.stopped, undefined);
      } finally { h.cleanup(); }
    });
  }
  await test('a resume acknowledgement on a replaced connection cannot publish readiness', async () => {
    const retry = deferred();
    let attempts = 0;
    const h = await harness('page', { initial: false, resume() {
      if (++attempts === 1) throw resumeTimeout();
      return retry.promise;
    } });
    try {
      await h.startup;
      const attaching = h.attach('old-session');
      await turn();
      assert.equal(attempts, 2);
      h.item.workerFingerprintConnection = null;
      retry.resolve({});
      await attaching;
      assert.ok(!h.item.fpAppliedTargets?.has('target'));
      assert.ok(!h.commands.some(c => c.method === 'Target.closeTarget'));
    } finally { retry.resolve({});h.connection.close();h.cleanup(); }
  });
  await test('an openerless navigation cannot repeat its early resume before installation', async () => {
    const h = await harness('page', { initial: false, url: '', resume() { throw resumeTimeout(); } });
    try {
      await h.startup;
      h.item.workerScriptPrefixDelivery = true;
      await h.attach('new');
      assert.ok(h.commands.some(c => c.method === 'Debugger.setInstrumentationBreakpoint'));
      assert.equal(h.commands.filter(c => c.method === resumeCommand).length, 1);
      assert.equal(h.commands.filter(c => c.method === 'Target.closeTarget').length, 1);
      assert.ok(!h.item.fpAppliedTargets?.has('target'));
    } finally { h.cleanup(); }
  });
  await test('a startup resume timeout still fails the initial barrier immediately', async () => {
    const h = await harness('page', { resume() { throw resumeTimeout(); } });
    try {
      await assert.rejects(h.startup, /resume reply lost/);
      assert.equal(h.commands.filter(c => c.method === resumeCommand).length, 1);
      assert.ok(!h.item.fpAppliedTargets?.has('target'));
    } finally { h.cleanup(); }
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
  await test('concurrent paused tabs wait in order and release slots on detach or destruction', async () => {
    const calls = [], gates = new Map();
    const h = await harness('page', { initial: false, apply: session => {
      calls.push(session);
      const gate = deferred();
      gates.set(session, gate);
      return gate.promise;
    } });
    const all = [];
    try {
      await h.startup;
      for (let i = 0; i < 8; i++) all.push(h.attach('s' + i, 'page' + i));
      await turn();
      assert.deepEqual(calls, ['s0', 's1', 's2', 's3']);
      const cache = h.item.fingerprintSessionStates.get('s1').preloadCache;
      assert.ok(cache instanceof Map);
      assert.equal(h.item.fingerprintSessionStates.get('s2').preloadCache, cache);
      cache.set('source', 'quoted');
      const queued = h.item.fingerprintSessionStates.get('s4');
      assert.ok(!queued.ready);
      h.dispatch('Target.targetDestroyed', { targetId: 'page4' });
      h.dispatch('Target.detachedFromTarget', { sessionId: 's1', targetId: 'page1' });
      await turn();
      assert.deepEqual(calls, ['s0', 's1', 's2', 's3', 's5']);
      assert.equal(getEventListeners(queued.controller.signal, 'abort').length, 0);
      gates.get('s0').resolve();
      gates.get('s2').resolve();
      await turn();
      assert.deepEqual(calls.slice(-2), ['s6', 's7']);
      assert.equal(cache.size, 1, 'queue handoff retains one shared source');
      for (const gate of gates.values()) gate.resolve();
      await Promise.all(all);
      assert.equal(cache.size, 0, 'an idle connection retains no encoded preload');
      for (const state of h.item.fingerprintSessionStates.values()) assert.ok(!state.preloadCache);
      assert.equal(h.item.fpAppliedTargets.size, 6);
      assert.ok(!h.item.fpAppliedTargets.has('page1') && !h.item.fpAppliedTargets.has('page4'));
      assert.equal(h.commands.filter(c => c.method === 'Runtime.runIfWaitingForDebugger').length, 6);
      assert.ok(!h.commands.some(c => c.method === 'Target.closeTarget'));
    } finally {
      h.cleanup();
      for (const gate of gates.values()) gate.resolve();
      await Promise.allSettled(all);
    }
  });
  for (const type of ['page', 'iframe']) {
    await test('queued ' + type + ' waits for its own Fetch acknowledgement before resume', async () => {
      const first = deferred(), last = deferred(), enabled = [], resumed = [];
      const h = await harness(type, { initial: false, fetch(id) {
        enabled.push(id);
        return id === 's4' ? last.promise : first.promise;
      }, resume: id => resumed.push(id) });
      const jobs = [];
      try {
        await h.startup;
        for (let i = 0; i < 5; i++) jobs.push(h.attach('s' + i, 't' + i));
        await turn();
        assert.deepEqual(enabled, ['s0', 's1', 's2', 's3']);
        assert.deepEqual(resumed, []);
        first.resolve({});
        await turn();
        assert.equal(enabled.at(-1), 's4');
        assert.equal(resumed.length, 4);
        assert.ok(!resumed.includes('s4') && !h.item.fpAppliedTargets.has('t4'));
        last.resolve({});
        await Promise.all(jobs);
        assert.equal(resumed.at(-1), 's4');
        assert.ok(h.item.fpAppliedTargets.has('t4'));
      } finally {
        first.resolve({}); last.resolve({});
        await Promise.allSettled(jobs);
        h.cleanup();
      }
    });
  }
  await test('closing a busy owner cancels waiting installs before they can issue commands', async () => {
    const gate = deferred();
    let calls = 0;
    const h = await harness('page', { initial: false, apply: () => { calls++; return gate.promise; } });
    try {
      await h.startup;
      const jobs = Array.from({ length: 24 }, (_, n) => h.attach('s' + n, 'page' + n));
      await turn();
      const states = [...h.item.fingerprintSessionStates.values()];
      h.connection.close();
      await Promise.all(jobs);
      assert.equal(calls, 4);
      assert.ok(states.every(state => state.reason === 'closed' && !getEventListeners(state.controller.signal, 'abort').length));
      assert.ok(!h.commands.some(c => c.method === 'Runtime.runIfWaitingForDebugger' || c.method === 'Target.closeTarget'));
    } finally { gate.resolve(); h.cleanup(); }
  });
  for (const fault of ['crash', 'timeout']) {
    for (const outcome of ['replacement', 'destroyed']) {
      await test('same-turn ' + outcome + ' supersedes a setup ' + fault, async () => {
        const gate = deferred();
        const h = await harness('page', { initial: false, apply: id => id === 'old' ? gate.promise : undefined });
        try {
          await h.startup;
          const old = h.attach('old');
          await turn();
          const state = h.item.fingerprintSessionStates.get('old');
          if (fault === 'crash') h.dispatch('Inspector.targetCrashed', {}, 'old');
          else state.cancel('timeout', 'Fingerprint target injection timeout');
          // Protocol events can arrive before the rejected command unwinds.
          if (outcome === 'destroyed') h.dispatch('Target.targetDestroyed', { targetId: 'target' });
          else {
            h.dispatch('Target.detachedFromTarget', { sessionId: 'old', targetId: 'target' });
            await h.attach('replacement');
          }
          await old;
          gate.resolve();
          await turn();
          assert.equal(state.reason, fault === 'crash' ? 'failed' : 'timeout');
          assert.ok(!h.commands.some(call => call.method === 'Target.closeTarget'));
          assert.ok(!h.commands.some(call => call.method === 'Runtime.runIfWaitingForDebugger' && call.sessionId === 'old'));
          assert.ok(!h.events.some(event => event.type === 'fingerprint-injection-failed'));
          assert.equal(h.item.fpAppliedTargets?.has('target') || false, outcome === 'replacement');
          assert.equal(h.item.fingerprintSessionStates.size, outcome === 'replacement' ? 1 : 0);
          assert.ok(!h.engine.stopped);
        } finally { gate.resolve(); h.cleanup(); }
      });
    }
  }
  for (const outcome of ['ready', 'idle', 'deadline', 'unattached', 'stalled', 'rejected']) {
    await test('initial target timing distinguishes slow setup from a stalled target (' + outcome + ')', async () => {
      const clock = global.performance, timer = global.setTimeout, cancel = global.clearTimeout;
      const gate = deferred();
      let h, state, now = 0, tick;
      try {
        global.performance = { now: () => now };
        global.setTimeout = (fn, ms) => {
          tick = { fn, at: now + ms, unref() {} };
          return tick;
        };
        global.clearTimeout = id => { if (id === tick) tick = null; };
        h = await harness('page', {
          apply: (_id, { setupGuard }) => { state = setupGuard; return gate.promise; },
          targets: page => ({ targetInfos: outcome === 'unattached'
            ? [page, { ...page, targetId: 'missing' }] : [page] }),
          evaluate: () => { throw Error('probe failed'); },
        });
        assert.equal(tick.at, 8000);
        now = 5400;
        if (outcome === 'rejected') await assert.rejects(state.command('Runtime.evaluate'), /probe failed/);
        else if (outcome !== 'stalled') await state.command('Page.enable');
        now = 8000;
        tick.fn();
        if (['ready', 'idle', 'deadline'].includes(outcome)) {
          assert.equal(tick?.at, 13400);
          assert.equal(state.ready, false, 'progress alone must never publish readiness');
          if (outcome === 'ready') {
            now = 9900;
            gate.resolve();
            await h.startup;
            assert.equal(state.ready, true);
            assert.equal(state.onSetupProgress, null);
            assert.equal(tick, null);
            assert.equal(h.commands.filter(c => c.method === 'Runtime.runIfWaitingForDebugger').length, 1);
            return;
          }
          if (outcome === 'deadline') {
            now = 13200;
            await state.command('Network.enable');
            now = 13400;
            tick.fn();
            assert.equal(tick.at, 16000);
          }
          now = tick.at;
          tick.fn();
        }
        await assert.rejects(h.startup, error => {
          assert.match(error.message, /initial target session attach barrier timed out/i);
          assert.equal(error.setupTimeout.kind, outcome === 'deadline' ? 'deadline' : 'idle');
          assert.equal(error.setupTimeout.elapsedMs, now);
          if (outcome === 'unattached') assert.match(error.message, /missing/);
          return true;
        });
        assert.equal(tick, null);
        gate.resolve();
        await turn();
        assert.equal(state.ready, false);
        assert.equal(h.commands.some(c => c.method === 'Runtime.runIfWaitingForDebugger'), false);
        assert.equal(h.item.fingerprintTargetSessions.size, 0);
      } finally {
        global.setTimeout = timer;
        global.clearTimeout = cancel;
        global.performance = clock;
        gate.resolve();
        h?.cleanup();
      }
    });
  }
  await test('setup progress extends a busy renderer only up to the hard deadline', async () => {
    const originalTimer = global.setTimeout, originalClock = global.performance;
    let now = 0, tick;
    const connection = { command: async () => ({}) };
    const state = new FingerprintSession({ sessionId: 's', targetType: 'page', item: {}, connection });
    try {
      global.performance = { now: () => now };
      global.setTimeout = (fn, ms) => { tick = { fn, at: now + ms }; return 1; };
      const work = state.installWithin(8000, () => state.run(() => new Promise(() => {})));
      now = 5000;
      await state.command('Page.enable');
      now = 8000; tick.fn();
      assert.equal(state.reason, null);
      assert.equal(tick.at, 13000, 'no extra budget beyond the last acknowledgement');
      now = 12500;
      await state.command('Network.enable');
      now = 13000; tick.fn();
      assert.equal(tick.at, 16000, 'hard cutoff');
      now = 16000; tick.fn();
      await assert.rejects(work, /injection timeout/);
      assert.equal(state.reason, 'timeout');
      assert.deepEqual(state.error.setupTimeout, {
        kind: 'deadline', elapsedMs: 16000, idleMs: 3500, lastAcknowledged: 'Network.enable',
      });
      assert.equal(state.onSetupProgress, null);
    } finally { global.setTimeout = originalTimer; global.performance = originalClock; }
  });
  await test('only a page still in dynamic setup isolates its command timeouts', async () => {
    const flags = [];
    const connection = { command: async (_method, _params, options) => flags.push(options.trackTimeouts) };
    for (const [targetType, isInitial, ready] of [
      ['page', false, false], ['iframe', false, false], ['page', true, false], ['page', false, true], ['worker', false, false],
    ]) {
      const state = new FingerprintSession({ sessionId: 's', targetType, isInitial, item: {}, connection });
      state.ready = ready;
      await state.command('Network.enable');
    }
    assert.deepEqual(flags, [false, false, true, true, true]);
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
      const failures = h.events.filter(event => event.type === 'fingerprint-injection-failed');
      assert.equal(failures.length, 1);
      assert.equal(failures[0].stage, 'iframe-inject');
      assert.match(failures[0].message, /timeout/);
      assert.equal(failures[0].setupTimeout.kind, 'idle');
      assert.equal(failures[0].setupTimeout.lastAcknowledged, null);
      assert.ok(!h.events.some(event => event.type === 'worker-fingerprint-injection-failed'));
      assert.equal(h.item.workerFingerprintError, undefined);
      const count = h.commands.length;gate.resolve({});await turn();
      assert.equal(h.commands.length, count);
      assert.equal(h.commands.some((call) => call.method === 'Runtime.runIfWaitingForDebugger'), false);
      assert.equal(h.item.fpAppliedTargets?.has('target') || false, false);
    } finally { global.setTimeout = originalTimer;gate.resolve({});await setup;h.cleanup(); }
  });
  console.log(`fingerprint-session-races-selftest: OK ${passed}/${passed}`);
})().catch((error) => { console.error(error);process.exitCode = 1; });
