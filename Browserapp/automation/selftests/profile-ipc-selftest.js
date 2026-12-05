'use strict';

const assert = require('node:assert/strict');
const { registerProfileIpc } = require('../../main/profile-ipc');
const { TrackedProfileMap } = require('../../engine/profile-revisions');

async function main() {
  const handlers = new Map();
  const calls = [];
  const before = [];
  let removalBarrier = null;
  const engine = Object.fromEntries([
    'syncProfiles', 'deleteProfiles', 'trashProfiles', 'restoreProfiles', 'purgeProfiles', 'purgeTrashedProfiles', 'emptyTrash',
    'start', 'stop', 'clearProfileCacheAndCookies', 'status', 'testProxy', 'checkProxy',
    'applyProfileCommands', 'profileForEdit', 'statusDelta',
  ].map((method) => [method, (...args) => { calls.push([method, ...args]); return method; }]));
  registerProfileIpc({
    registerTrustedIpc(channel, handler) { assert.equal(handlers.has(channel), false); handlers.set(channel, handler); },
    engine,
    sanitizeIds(values) { if (!Array.isArray(values)) throw new Error('invalid IDs'); return [...new Set(values.map(String))]; },
    async beforeRemove(ids) { before.push(ids); if (removalBarrier) await removalBarrier; },
  });
  const invoke = (action, value, options) => handlers.get(`profiles:${action}`)(null, value, options);
  assert.equal(handlers.size, 17);
  assert.deepEqual(await invoke('apply-commands', [{ kind: 'modify', id: 'a', baseRev: 1 }]), { ipcResult: 1, ok: true, value: 'applyProfileCommands' });
  assert.deepEqual(calls.at(-1), ['applyProfileCommands', [{ kind: 'modify', id: 'a', baseRev: 1 }], undefined]);
  await invoke('apply-commands', [{ kind: 'patch', id: 'a', baseRev: 1, patch: { note: 'n' } }], { delta: true });
  assert.deepEqual(calls.at(-1).at(-1), { delta: true }, 'scoped replies cross trusted IPC');
  assert.deepEqual(await invoke('editor-state', 'a'), { ipcResult: 1, ok: true, value: 'profileForEdit' });
  assert.deepEqual(calls.at(-1), ['profileForEdit', 'a']);
  assert.equal(invoke('status-delta', { a: 1 }), 'statusDelta');
  assert.deepEqual(calls.at(-1), ['statusDelta', { a: 1 }, { includeWatermark: false, includeCursor: true }]);
  assert.equal(invoke('sync', [{ id: 'a' }]), 'syncProfiles');
  assert.deepEqual(calls.at(-1), ['syncProfiles', [{ id: 'a' }], { checkRevisions: true }]);
  for (const [action, method] of [['delete', 'deleteProfiles'], ['purge', 'purgeProfiles'], ['trash', 'trashProfiles']]) {
    await invoke(action, { ids: ['a', 'a', 'b'], deleteData: false });
    assert.deepEqual(before.at(-1), ['a', 'b']);
    assert.deepEqual(calls.at(-1), action === 'trash' ? [method, ['a', 'b']] : [method, ['a', 'b'], false]);
  }
  await invoke('delete', { ids: ['a'] }); assert.deepEqual(calls.at(-1), ['deleteProfiles', ['a'], true]);
  const count = before.length;
  await assert.rejects(invoke('purge', { ids: 'invalid' }), /invalid IDs/);
  assert.equal(before.length, count, 'input validation precedes host selection changes');
  invoke('restore', { ids: ['a', 'a'] }); assert.deepEqual(calls.at(-1), ['restoreProfiles', ['a']]);
  assert.equal(before.length, count, 'restore does not remove the sync selection');
  invoke('purge-trash', { ids: ['a', 'a'], trashedAtById: { a: null } });
  const [method, ids, deleteData, purgeOptions] = calls.at(-1);
  assert.deepEqual([method, ids, deleteData, purgeOptions.trashedAtById], ['purgeTrashedProfiles', ['a'], true, { a: null }]);
  assert.equal(typeof purgeOptions.beforeRemove, 'function', 'selection cleanup runs in the engine while the lifecycle lock is held');
  invoke('empty-trash'); assert.deepEqual(calls.at(-1), ['emptyTrash', true]);
  invoke('empty-trash', { deleteData: false }); assert.deepEqual(calls.at(-1), ['emptyTrash', false]);
  for (const [action, method] of [['start', 'start'], ['stop', 'stop'], ['clear-cache-cookies', 'clearProfileCacheAndCookies'], ['test-proxy', 'testProxy']]) {
    assert.equal(invoke(action, 'value'), method); assert.deepEqual(calls.at(-1), [method, 'value']);
  }
  assert.equal(invoke('status'), 'status');
  engine.profiles = new Map(['a', 'b', 'starting', 'stopping', 'idle', 'unselected'].map(id => [id, { id }]));
  engine.running = new Map(['unselected', 'missing', 'b', 'a', 'starting', 'stopping'].map(id => [id, {}]));
  const reads = [];
  engine.publicRunning = id => {
    reads.push(id);
    return { running: id !== 'starting' && id !== 'stopping' };
  };
  assert.throws(() => invoke('running-ids', 'a'), /Invalid profile selection/);
  assert.deepEqual(invoke('running-ids', []), []);
  assert.deepEqual(invoke('running-ids', ['b', 'a', 'a', 'missing', 'idle', 'stopping', 'starting']), ['a', 'b']);
  assert.deepEqual(reads, ['a', 'b', 'starting', 'stopping'], 'reads runtime state only for selected saved running records');
  assert.deepEqual(calls.at(-1), ['status'], 'selection does not build a full status snapshot');

  engine.profiles = new TrackedProfileMap(engine.profiles);
  for (let i = 0; i < 50; i++) engine.profiles.set('extra-' + i, { id: 'extra-' + i });
  engine.profiles.keys = () => assert.fail('a small selection should not walk the saved roster');
  engine.profiles.set('a', { id: 'a', name: 'Edited' });
  assert.deepEqual(invoke('running-ids', ['b', 'a', 'b', 'missing']), ['a', 'b']);
  engine.profiles.delete('a');
  engine.profiles.set('a', { id: 'a' });
  assert.deepEqual(invoke('running-ids', ['a', 'b']), ['b', 'a'], 'recreated windows follow saved insertion order');
  invoke('check-proxy', { id: 'a' }); assert.deepEqual(calls.at(-1), ['checkProxy', { id: 'a' }, { persist: true }]);
  let release;removalBarrier = new Promise(resolve => { release = resolve; });
  const priorCalls = calls.length,pending = invoke('delete', { ids: ['held'] });
  await new Promise(resolve => setImmediate(resolve));assert.equal(calls.length, priorCalls, 'profile deletion waits for asynchronous sync/theme cleanup');release();await pending;assert.deepEqual(calls.at(-1), ['deleteProfiles', ['held'], true]);
  removalBarrier = Promise.reject(Error('native cleanup failed'));await assert.rejects(invoke('delete', { ids: ['failed'] }), /native cleanup failed/);assert.equal(calls.length, priorCalls + 1, 'failed cleanup cannot delete a live master profile');removalBarrier = null;
  engine.start = async () => { throw new Error('start failed'); };
  await assert.rejects(invoke('start'), /start failed/);
  console.log('PROFILE_IPC_SELFTEST OK (trusted registration, 17 channels, validation, selection, errors)');
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
