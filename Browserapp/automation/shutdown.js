'use strict';

const { lifecycleTimeout } = require('../engine/browser-candidates');

/** Close request admission independently of task cancellation. Each store has
 * its own deadline and the task store is flushed after the cancellation attempt. */
function createAutomationStop({ rpaEngine, localApi, proxyStore, accountStore, transferStore, rpaStore, timeoutMs = 4000 }) {
  let pending;
  const running = new Map();
  async function run(service, action) {
    let operation = running.get(service);
    if (!operation) {
      operation = Promise.resolve().then(action).finally(() => running.delete(service));
      running.set(service, operation);
    }
    try {
      await lifecycleTimeout(operation, timeoutMs, `${service} timed out`);
    } catch (cause) {
      return Object.assign(new Error(`${service}: ${cause?.message || String(cause)}`, { cause }), { service });
    }
  }
  const drain = async waitForWrites => {
    const rpa = run('rpa', async () => {
      if (rpaEngine?.shutdown) await rpaEngine.shutdown();
      else await rpaEngine?.stop();
      const status = rpaEngine?.getStatus?.();
      if (status?.count || status?.queuedCount) throw new Error('Tasks remain active after cancellation');
    });
    const api = run('local-api', () => localApi?.shutdown ? localApi.shutdown() : localApi?.stop());
    const writes = waitForWrites && run('renderer-requests', waitForWrites);
    const apiWrites = Promise.all([api, writes]);
    const results = await Promise.all([
      rpa,
      api,
      writes,
      apiWrites.then(() => run('proxy-store', () => proxyStore?.flush?.())),
      apiWrites.then(() => run('account-store', () => accountStore.flush())),
      apiWrites.then(() => run('transfer-store', () => transferStore.flush())),
      Promise.all([rpa, apiWrites]).then(() => run('rpa-store', () => rpaStore?.flush?.())),
    ]);
    const errors = results.filter(Boolean);
    if (errors.length) throw new AggregateError(errors,
      'Automation shutdown failed: ' + errors.map(error => error.message).join('; '));
  };
  return waitForWrites => {
    pending ||= Promise.resolve().then(() => drain(waitForWrites)).finally(() => { pending = null; });
    return pending;
  };
}

module.exports = { createAutomationStop };
