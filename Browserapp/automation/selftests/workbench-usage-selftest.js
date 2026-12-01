'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { LocalService } = require('../../rebuild/local-service');
const { TrackedProfileMap } = require('../../engine/profile-revisions');

async function main() {
  const { createUsageCounter } = await import('../../rebuild/workbench-usage.mjs');
  const pending = [], values = [], errors = [];
  const counter = createUsageCounter({
    read: () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
    update: value => values.push(value), onError: error => errors.push(error),
  });
  const first = counter.refresh();
  await Promise.resolve();
  for (let i = 0; i < 100; i++) counter.refresh();
  assert.equal(pending.length, 1);
  pending[0].resolve({ count: 1000 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pending.length, 2, 'bursts coalesce to one trailing request');
  pending[1].resolve({ count: 1001 });
  await first;
  assert.deepEqual(values, [1000, 1001]);
  const failing = counter.refresh(); await Promise.resolve(); pending[2].reject(Error('offline')); await failing;
  assert.deepEqual(values, [1000, 1001], 'failed reads preserve the last count');
  assert.equal(errors.length, 1);
  const late = counter.refresh(); await Promise.resolve(); counter.dispose(); pending[3].resolve({ count: 1 }); await late;
  assert.deepEqual(values, [1000, 1001]);
  await counter.refresh(); assert.equal(pending.length, 4);
  let reads = 0, trailing;
  const reentrant = createUsageCounter({ read: async () => ({ count: ++reads }), update(value) {
    if (value === 1) queueMicrotask(() => { trailing = reentrant.refresh(); });
  }, onError: assert.fail });
  await Promise.all([reentrant.refresh(), reentrant.refresh()]);
  await trailing;
  assert.equal(reads, 2, 'refresh arriving during settlement must still run');

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ob-usage-'));
  const snapshot = Array.from({ length: 1000 }, (_, i) => ({ id: String(i), name: 'Window', trashed: i < 10 }));
  const profiles = new TrackedProfileMap(snapshot.map(profile => [profile.id, profile]));
  const service = new LocalService({
    root,
    engine: { profiles, status: () => { throw Error('count must not build a status snapshot'); }, emit() {},
      running: new Map(['0', '10', '11', 'missing'].map(id => [id, {}])), publicRunning: id => ({ running: id !== '11' }) },
  });
  try {
    let scans = 0;
    const values = profiles.values.bind(profiles);
    profiles.values = () => { scans++; return values(); };
    service.decorate = () => { throw Error('count must not expand profile DTOs'); };
    assert.deepEqual(await service.request('profiles:count'), { count: 990 });
    assert.deepEqual(await service.request('profiles:running-count'), { count: 1 });
    assert.deepEqual(await service.request('profiles:count'), { count: 990 });
    assert.equal(scans, 1);
    profiles.set('new', { id: 'new', name: 'New' });
    assert.deepEqual(await service.request('profiles:count'), { count: 991 });
    profiles.set('new', { id: 'new', name: 'New', trashed: true });
    assert.deepEqual(await service.request('profiles:count'), { count: 990 });
  } finally { await service.agent.shutdown(); await fs.rm(root, { recursive: true, force: true }); }
  console.log('WORKBENCH_USAGE OK (revision cache, no status snapshot, burst coalescing, failure preservation, unmount isolation)');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
