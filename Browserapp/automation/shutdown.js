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
  const drain = async () => {
    const rpa = run('rpa', async () => {
      await rpaEngine?.stop();
      const status = rpaEngine?.getStatus?.();
      if (status?.count || status?.queuedCount) throw new Error('Tasks remain active after cancellation');
    });
    const api = run('local-api', () => localApi?.stop());
    const results = await Promise.all([
      rpa,
      api,
      api.then(() => run('proxy-store', () => proxyStore?.flush?.())),
      api.then(() => run('account-store', () => accountStore.flush())),
      api.then(() => run('transfer-store', () => transferStore.flush())),
      rpa.then(() => run('rpa-store', () => rpaStore?.flush?.())),
    ]);
    const errors = results.filter(Boolean);
    if (errors.length) throw new AggregateError(errors,
      'Automation shutdown failed: ' + errors.map(error => error.message).join('; '));
  };
  return () => {
    pending ||= Promise.resolve().then(drain).finally(() => { pending = null; });
    return pending;
  };
}

module.exports = { createAutomationStop };
