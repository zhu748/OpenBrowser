'use strict';

const { lifecycleTimeout } = require('../engine/browser-candidates');

function createQuitCleanup({
  begin, services = () => [], drain, flushEngine, flushSettings, canBackUp, backUp,
  diagnose, finish, warn = console.warn, timeout = lifecycleTimeout,
}) {
  let cleanup;
  let browserDrain;
  let settled = false;

  function drainBrowsers() {
    browserDrain ||= Promise.resolve().then(drain);
    return browserDrain;
  }

  function runStage(name, action, duration = 15_000) {
    return timeout(Promise.resolve().then(action), duration, `Quit ${name} timed out after ${duration / 1000}s`);
  }

  async function run() {
    let failed = false;
    async function attempt(name, action, report) {
      try { return await runStage(name, action); }
      catch (error) {
        failed = true;
        const message = error?.message || String(error);
        warn(`OpenBrowser quit ${name} failed:`, message);
        if (report && diagnose) {
          try { await runStage('diagnostic', () => diagnose(name, message), 2_000); }
          catch (error) { warn('OpenBrowser quit diagnostic failed:', error?.message || String(error)); }
        }
      }
    }

    await Promise.all(services().map(([name, shutdown]) => attempt(name, shutdown, true)));
    // Browser drain has its own whole-operation budget and can already be
    // running in parallel when the fatal-error handler started it.
    let stopResult;
    try { stopResult = await drainBrowsers(); }
    catch (error) { warn('OpenBrowser quit browser drain failed:', error?.message || String(error)); }
    await Promise.all([
      attempt('engine flush', flushEngine),
      attempt('settings flush', flushSettings),
    ]);
    if (failed || !stopResult?.stopped || stopResult.remaining?.length || !canBackUp()) return;
    try {
      await runStage('auto-backup', backUp, 90_000);
    } catch (error) {
      if (error?.code === 'CLOUD_QUIT_BACKUP_BLOCKED' || error?.code === 'CLOUD_AUTO_BACKUP_INCOMPLETE') {
        warn('OpenBrowser quit auto-backup skipped:', error.message);
      } else {
        warn('OpenBrowser quit auto-backup failed.');
      }
    }
  }

  return {
    start() {
      if (!cleanup) {
        cleanup = Promise.resolve().then(run).finally(() => { settled = true; finish(); });
        begin?.();
      }
      return cleanup;
    },
    drainBrowsers,
    isSettled: () => settled,
  };
}

module.exports = { createQuitCleanup };
