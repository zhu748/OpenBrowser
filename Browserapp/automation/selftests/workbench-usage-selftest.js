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
  pending[0].resolve({ total: 1000, running: 3 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pending.length, 2, 'bursts coalesce to one trailing request');
  pending[1].resolve({ total: 1001, running: 4 });
  await first;
  const published = [{ total: 1000, running: 3 }, { total: 1001, running: 4 }];
  assert.deepEqual(values, published);
  const failing = counter.refresh(); await Promise.resolve(); pending[2].reject(Error('offline')); await failing;
  const invalid = counter.refresh(); await Promise.resolve(); pending[3].resolve({ total: 2, running: 3 }); await invalid;
  assert.deepEqual(values, published, 'failed reads preserve both last counts');
  assert.equal(errors.length, 2);
  const late = counter.refresh(); await Promise.resolve(); counter.dispose(); pending[4].resolve({ total: 1, running: 1 }); await late;
  assert.deepEqual(values, published);
  await counter.refresh(); assert.equal(pending.length, 5);
  let reads = 0, trailing;
  const reentrant = createUsageCounter({ read: async () => ({ total: ++reads, running: 0 }), update({ total }) {
    if (total === 1) queueMicrotask(() => { trailing = reentrant.refresh(); });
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
    assert.deepEqual(await service.request('profiles:usage'), { total: 990, running: 1 });
    assert.deepEqual(await service.request('profiles:count'), { count: 990 });
    assert.deepEqual(await service.request('profiles:running-count'), { count: 1 });
    assert.deepEqual(await service.request('profiles:count'), { count: 990 });
    profiles.set('10', { ...profiles.get('10'), note: 'Edited' });
    assert.deepEqual(await service.request('profiles:count'), { count: 990 });
    profiles.set('new', { id: 'new', name: 'New' });
    assert.deepEqual(await service.request('profiles:count'), { count: 991 });
    profiles.set('new', { id: 'new', name: 'New', trashed: true });
    service.engine.running.delete('10');
    assert.deepEqual(await service.request('profiles:usage'), { total: 990, running: 0 });
    assert.equal(scans, 0, 'tracked totals need no scan, even on the first read after a write');
  } finally { await service.agent.shutdown(); await fs.rm(root, { recursive: true, force: true }); }
  console.log('WORKBENCH_USAGE OK (tracked totals, no fleet scans, burst coalescing, failure preservation, unmount isolation)');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
