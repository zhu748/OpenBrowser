'use strict';

/**
 * Bounded store lookups.
 *
 * The app centre can ask for dozens of store entries in one go, and every
 * lookup downloads a package. These tests pin the two properties that matter:
 * never more than `concurrency` lookups in flight, and one bad lookup never
 * takes the whole batch down.
 */

const assert = require('assert');
const { registerAppCenterIpc } = require('../../main/app-center-ipc');

const { fetchStoreEntries, resolveConcurrency, DEFAULT_CONCURRENCY, MAX_ENTRIES } = require('../store-fetch');

const results = [];
function check(name, fn) {
  try { fn(); results.push({ name, ok: true }); }
  catch (e) { results.push({ name, ok: false, err: e.message || String(e) }); }
}
async function checkAsync(name, fn) {
  try { await fn(); results.push({ name, ok: true }); }
  catch (e) { results.push({ name, ok: false, err: e.message || String(e) }); }
}

const ids = (n) => Array.from({ length: n }, (_, i) => `a`.repeat(32 - String(i).length) + String(i));

/** Fetcher that records concurrency and takes a tick. */
function trackingFetcher(state, delayMs = 5) {
  return async (id) => {
    state.inFlight += 1;
    state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
    state.order.push(id);
    await new Promise((r) => setTimeout(r, delayMs));
    state.inFlight -= 1;
    return `icon:${id}`;
  };
}

(async () => {
  await checkAsync('work never exceeds the configured concurrency', async () => {
    const state = { inFlight: 0, maxInFlight: 0, order: [] };
    const list = ids(12);
    const out = await fetchStoreEntries(list, trackingFetcher(state), { concurrency: 3 });
    assert.strictEqual(state.maxInFlight, 3, `max in flight was ${state.maxInFlight}`);
    assert.strictEqual(Object.keys(out).length, 12);
    assert.strictEqual(out[list[4]], `icon:${list[4]}`);
  });

  await checkAsync('a single entry still works', async () => {
    const state = { inFlight: 0, maxInFlight: 0, order: [] };
    const out = await fetchStoreEntries(['abcdefghijklmnopabcdefghijklmnop'], trackingFetcher(state), { concurrency: 4 });
    assert.deepStrictEqual(out, { abcdefghijklmnopabcdefghijklmnop: 'icon:abcdefghijklmnopabcdefghijklmnop' });
    assert.strictEqual(state.maxInFlight, 1);
  });

  await checkAsync('duplicate ids are looked up once', async () => {
    const state = { inFlight: 0, maxInFlight: 0, order: [] };
    const out = await fetchStoreEntries(['dup', 'dup', 'dup'], trackingFetcher(state));
    assert.strictEqual(state.order.length, 1, 'duplicates were fetched twice');
    assert.deepStrictEqual(Object.keys(out), ['dup']);
  });

  await checkAsync('a failing lookup is dropped, the rest survive', async () => {
    const out = await fetchStoreEntries(['good', 'bad', 'also-good'], async (id) => {
      if (id === 'bad') throw new Error('store said no');
      return `icon:${id}`;
    }, { concurrency: 2 });
    assert.deepStrictEqual(Object.keys(out).sort(), ['also-good', 'good']);
  });

  await checkAsync('a value of null or undefined yields no entry', async () => {
    const out = await fetchStoreEntries(['n', 'u', 'v'], async (id) => (id === 'n' ? null : id === 'u' ? undefined : 'x'));
    assert.deepStrictEqual(out, { v: 'x' });
  });

  await checkAsync('a hung lookup is timed out instead of blocking the batch', async () => {
    const started = Date.now();
    const out = await fetchStoreEntries(['slow', 'fast'], async (id) => {
      if (id === 'slow') return new Promise(() => {}); // never settles
      return 'icon:fast';
    }, { concurrency: 2, timeoutMs: 120 });
    const elapsed = Date.now() - started;
    assert.deepStrictEqual(out, { fast: 'icon:fast' });
    assert.ok(elapsed < 2000, `timeout did not apply (${elapsed}ms)`);
  });

  await checkAsync('the batch is capped', async () => {
    let calls = 0;
    await fetchStoreEntries(ids(200), async () => { calls += 1; return 'x'; }, { concurrency: 8 });
    assert.strictEqual(calls, MAX_ENTRIES, `expected the cap to apply, saw ${calls}`);
  });

  await checkAsync('an empty request is a no-op', async () => {
    assert.deepStrictEqual(await fetchStoreEntries([], async () => { throw new Error('should not run'); }), {});
    assert.deepStrictEqual(await fetchStoreEntries(null, async () => 'x'), {});
  });

  check('a nonsense concurrency falls back to the default', () => {
    assert.strictEqual(resolveConcurrency(0), 4);
    assert.strictEqual(resolveConcurrency(-3), 4);
    assert.strictEqual(resolveConcurrency('abc'), 4);
    assert.strictEqual(resolveConcurrency(2.5), 4);
    assert.strictEqual(resolveConcurrency(6), 6);
    assert.strictEqual(resolveConcurrency(5000), MAX_ENTRIES);
  });

  await checkAsync('a non-function fetcher is rejected', async () => {
    await assert.rejects(fetchStoreEntries(['a'], null), TypeError);
  });

  const handlers = new Map();
  const requested = Array.from({ length: MAX_ENTRIES + 5 }, (_, index) =>
    index.toString(16).padStart(32, '0').replace(/./g, digit => 'abcdefghijklmnop'[parseInt(digit, 16)]));
  const states = {
    icons: { inFlight: 0, maxInFlight: 0, order: [] },
    metadata: { inFlight: 0, maxInFlight: 0, order: [] },
  };
  function lookup(kind) {
    const fetchEntry = trackingFetcher(states[kind]);
    return async (id, { signal }) => {
      assert.ok(signal instanceof AbortSignal);
      await fetchEntry(id);
      if (id === requested[1]) throw new Error('fixture lookup failed');
      return kind + ':' + id;
    };
  }
  let appCenter;
  registerAppCenterIpc({
    registerTrustedIpc: (channel, handler) => handlers.set(channel, handler),
    getAppCenter: () => appCenter,
    fetchChromeStoreIcon: lookup('icons'),
    fetchChromeStoreMetadata: lookup('metadata'),
  });
  check('app-centre list resolves the current store and defaults the filter', () => {
    const list = handlers.get('automation:app-center');
    assert.deepStrictEqual(list(null).counts, { builtin: 0, recommended: 0, local: 0, installed: 0 });
    appCenter = { list: filter => filter };
    assert.deepStrictEqual(list(null), {});
    assert.deepStrictEqual(list(null, { search: 'test' }), { search: 'test' });
  });
  for (const kind of Object.keys(states)) {
    await checkAsync(`app-centre ${kind} normalizes IDs and bounds partial results`, async () => {
      const handle = handlers.get('automation:app-center-' + kind);
      assert.deepStrictEqual(await handle(null, null), {});
      const out = await handle(null, ['invalid', requested[0].toUpperCase(), ...requested]);
      assert.deepStrictEqual(states[kind].order, requested.slice(0, MAX_ENTRIES));
      assert.strictEqual(states[kind].maxInFlight, DEFAULT_CONCURRENCY);
      assert.strictEqual(Object.keys(out).length, MAX_ENTRIES - 1);
      assert.strictEqual(out[requested[0]], kind + ':' + requested[0]);
      assert.ok(!Object.hasOwn(out, requested[1]));
    });
  }

  // ================= report =================
  for (const r of results) {
    console.log(`${r.ok ? 'ok  ' : 'FAIL'}  ${r.name}${r.ok ? '' : `  -> ${r.err}`}`);
  }
  const failed = results.filter((r) => !r.ok);
  console.log(`\nSTORE_FETCH_SELFTEST ${failed.length ? 'FAILED' : 'OK'} ${results.filter((r) => r.ok).length}/${results.length}`);
  if (failed.length) process.exitCode = 1;
})();
