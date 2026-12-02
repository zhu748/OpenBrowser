'use strict';

const { lifecycleTimeout } = require('../engine/browser-candidates');

async function drainOwnedBrowsers(engine, { timeout = lifecycleTimeout, warn = console.warn } = {}) {
  if (!engine) return { stopped: true, remaining: [], errors: [] };
  const lifecycle = [engine.running, engine.starting, engine.stopping].filter(Boolean);
  const registered = () => [...new Set(lifecycle.flatMap(items => [...items.keys()]))];
  const errors = new Set();
  const bounded = (action, ms, label) => timeout(Promise.resolve().then(action), ms, label);
  let result;
  try { result = await bounded(() => engine.stopAll(), 40_000, 'Quit browser drain timed out'); }
  catch (error) { errors.add(String(error?.message || error)); }
  for (const error of result?.errors ?? []) errors.add(error);

  let remaining = [...new Set([...(result?.remaining ?? []), ...registered()])];
  const canConfirmStop = Boolean(result) && (result.stopped === true || remaining.length > 0);
  for (let attempt = 0; attempt < 2 && remaining.length; attempt += 1) {
    const retry = await Promise.allSettled(remaining.map(id => bounded(
      () => engine.stop(id), 5_000, `Quit browser retry timed out for ${id}`
    )));
    const unconfirmed = remaining.filter((id, index) => {
      const outcome = retry[index];
      if (outcome.status === 'rejected') {
        errors.add(String(outcome.reason?.message || outcome.reason));
        return true;
      }
      return outcome.value?.running !== false || Boolean(outcome.value?.cleanupBlocked);
    });
    remaining = [...new Set([...unconfirmed, ...registered()])];
  }
  if (remaining.length) {
    warn('OpenBrowser quit could not confirm browser shutdown:', remaining.join(', '));
    // An isolated process scan can confirm ownership after the tracked browser
    // exits. A bare PID may have been reused by an unrelated process.
    const roots = new Set(remaining.flatMap(id => lifecycle.map(items => items.get(id)?.root)).filter(Boolean));
    await Promise.allSettled([...roots].map(root => bounded(
      () => engine.drainProfileHelpers(root), 5_000, 'Quit browser helper cleanup timed out'
    )));
  }
  return { stopped: canConfirmStop && remaining.length === 0, remaining, errors: [...errors] };
}

module.exports = { drainOwnedBrowsers };
