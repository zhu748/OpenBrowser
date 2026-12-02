'use strict';

const assert = require('node:assert/strict');
const { registerAutomationControlIpc } = require('../../main/automation-ipc');
const { registerExtensionIpc } = require('../../main/extensions-ipc');
const { registerProxyIpc } = require('../../main/proxy-ipc');
const { trackIpcRequests } = require('../../main/ipc-requests');
const { createAutomationStop } = require('../shutdown');

async function checkQuitOrdering() {
  const handlers = new Map();
  const registerTrustedIpc = (name, handler) => handlers.set(name, handler);
  const chooseFolder = Promise.withResolvers();
  const dialogOpened = Promise.withResolvers();
  const writeAccount = Promise.withResolvers();
  const probeFirst = Promise.withResolvers();
  const stopApi = Promise.withResolvers();
  const records = [{ id: 'first', raw: 'one' }, { id: 'second', raw: 'two' }];
  const calls = [];
  let quitting = false;
  const requests = trackIpcRequests(() => quitting);
  const proxyStore = {
    list: () => records,
    get: id => records.find(item => item.id === id),
    async checkAndRecord(item, probe) { return { record: item, result: await probe() }; },
    flush: () => calls.push('proxy-flush'),
  };
  const automation = {
    accountStore: {
      list: () => ['current'],
      async import(values) { await writeAccount.promise; calls.push('account-write'); return values; },
      flush: () => calls.push('account-flush'),
    },
    transferStore: { flush() {} },
    rpaStore: { getConfig: () => ({}) },
  };
  registerProxyIpc({
    registerTrustedIpc, getProxyStore: () => proxyStore, requests,
    getEngine: () => ({ async testProxy({ proxy }) { if (proxy === 'one') await probeFirst.promise; return { latencyMs: 1 }; } }),
  });
  registerExtensionIpc({
    registerTrustedIpc, requests,
    engine: { listExtensions: () => ['extension'], addExtension() { assert.fail('a late dialog cannot install'); } },
    dialog: { showOpenDialog() { dialogOpened.resolve(); return chooseFolder.promise; } },
  });
  registerAutomationControlIpc({
    registerTrustedIpc, requests, getAutomation: () => automation, getMainWindow: () => null,
  });
  const call = (name, value) => handlers.get(name)(null, value);
  const account = call('accounts:import', ['new']);
  const checks = call('proxy:check-many', { ids: ['first', 'missing', 'second', 'first'] });
  const folder = assert.rejects(call('extensions:add-folder'), { code: 'APP_SHUTTING_DOWN' });
  await dialogOpened.promise;
  quitting = true;
  const stop = createAutomationStop({
    localApi: { stop() { stopApi.resolve(); } }, proxyStore,
    accountStore: automation.accountStore, transferStore: automation.transferStore,
  });
  const closing = stop(requests.drain);
  await stopApi.promise;
  assert.deepEqual(calls, [], 'API closes while the admitted desktop writes still drain');
  for (const name of ['accounts:delete', 'transfers:import', 'proxy:create', 'extensions:remove', 'automation:rpa-save-plan']) {
    assert.throws(() => call(name), { code: 'APP_SHUTTING_DOWN' }, name);
  }
  await assert.rejects(call('automation:rpa-template-config', { remoteLang: 'en' }), { code: 'APP_SHUTTING_DOWN' });
  assert.deepEqual(await call('automation:rpa-template-config'), {});
  assert.deepEqual(call('accounts:list'), ['current']);
  assert.deepEqual(call('proxy:list'), records);
  assert.deepEqual(call('extensions:list'), ['extension']);
  chooseFolder.resolve({ canceled: false, filePaths: ['/inert/extension'] });
  writeAccount.resolve();
  probeFirst.resolve();
  await folder;
  assert.deepEqual(await account, ['new']);
  const batch = await checks;
  assert.deepEqual(batch.results.map(({ id }) => id), ['first', 'missing', 'second']);
  assert.equal(batch.ok, 2);
  assert.equal(batch.fail, 1);
  await closing;
  assert.equal(calls[0], 'account-write');
  assert.deepEqual(calls.slice(1).sort(), ['account-flush', 'proxy-flush']);
}

async function main() {
  const handlers = new Map();
  let automation = null;
  let created = 0; let runs = 0;
  registerAutomationControlIpc({
    registerTrustedIpc(channel, handler) {
      assert.equal(handlers.has(channel), false, 'IPC channels cannot shadow each other');
      handlers.set(channel, handler);
    },
    getAutomation: () => automation, getMainWindow: () => null,
    app: { getPath: () => '/test-user-data' }, dialog: {},
  });
  const call = (channel, payload) => handlers.get(channel)({}, payload);
  assert.equal(handlers.size, 30);
  assert.deepEqual(call('automation:rpa-status'), { running: [], count: 0 });
  await assert.rejects(call('automation:rpa-run', { steps: [{ type: 'wait' }] }), /not ready/);
  automation = { apiKey: '', info: { port: 1234 }, rpaEngine: {
    getStatus: () => ({ running: ['active'], count: 1 }),
    async submitTask(input) {
      created += 1;
      assert.equal(input.profile_id, 'p');
      const task = { id: 'task' };
      const completion = Promise.resolve().then(() => {
        runs += 1;
        return { taskId: task.id, success: true };
      });
      return { task, completion };
    },
  }, rpaStore: {
    async deleteTask() { return { deleted: true }; },
  }, async rotateApiKey() { return 'rotated-test-key'; } };
  assert.equal(call('automation:rpa-status').count, 1, 'handlers read the current stack after registration');
  await assert.rejects(call('automation:rpa-run', { steps: [{ type: 'getCaptcha' }] }), /Invalid RPA steps/);
  assert.equal(created, 0, 'unsupported IPC actions are rejected before task persistence');
  assert.equal(runs, 0);
  assert.equal((await call('automation:rpa-run', { profile_id: 'p', steps: [{ type: 'wait', ms: 1 }] })).success, true);
  assert.equal(created, 1);
  assert.equal(runs, 1);
  assert.deepEqual(await call('automation:rpa-task-delete', ['active', 'done', 'done']), { deleted: ['done'], skipped: ['active'] });
  const startedDuringSave = new Set();
  automation.rpaEngine.getStatus = () => ({ running: [], queued: [...startedDuringSave] });
  automation.rpaStore.deleteTask = async (id) => {
    assert.equal(startedDuringSave.has(id), false, 'recheck active tasks between asynchronous deletions');
    startedDuringSave.add('second');
    return { deleted: true };
  };
  assert.deepEqual(await call('automation:rpa-task-delete', ['first', 'second']), { deleted: ['first'], skipped: ['second'] });
  startedDuringSave.clear();
  automation.rpaEngine.isTaskActive = (id) => startedDuringSave.has(id);
  automation.rpaEngine.getStatus = () => { throw new Error('bulk deletion must not project the whole task fleet per ID'); };
  assert.deepEqual(await call('automation:rpa-task-delete', ['first', 'second']), { deleted: ['first'], skipped: ['second'] });
  assert.equal((await call('automation:api-key-rotate')).apiKey, 'rotated-test-key');
  assert.equal(call('automation:mcp-paths').port, 1234);
  assert.match(call('automation:mcp-paths').mcpScript, /automation[/\\]mcp-server\.js$/);
  await checkQuitOrdering();
  console.log('AUTOMATION_IPC_SELFTEST OK (trusted registration, live dependencies, preflight validation and task lifecycle)');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
