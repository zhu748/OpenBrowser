'use strict';

/**
 * Lifecycle cleanup mixin for BrowserEngine (prototype-assigned by engine.js):
 * post-exit helper draining, profile-lock release, browser-gone handling, the
 * running-item watch dog, and the start-generation / stop-request latch that
 * keeps concurrent starts and stops from interleaving.
 *
 * Windows helper processes can outlive the browser by several seconds while
 * profile databases close; HELPER_CLEANUP_* keeps the profile lock held until
 * the OS process list confirms they are gone, giving taskkill enough time on
 * slower RDP/VM hosts.
 */

const COOKIE_SNAPSHOT_INTERVAL_MS = 30_000;
const COOKIE_RETRY_INTERVAL_MS = 5_000;
const COOKIE_CHANGE_SETTLE_MS = 100;
const COOKIE_CHANGE_INTERVAL_MS = 1_000;
const COOKIE_CLOSE_TIMEOUT_MS = 1_500;
const CHROMIUM_WATCH_TIMEOUT_MS = 5_000;
const PAGE_TARGET_FILTER = [{ type: 'page' }];

const HELPER_CLEANUP_ATTEMPTS = process.platform === 'win32' ? 32 : 3;
const HELPER_CLEANUP_DELAY_MS = process.platform === 'win32' ? 250 : 120;
const HELPER_CLEANUP_TIMEOUT_MS = process.platform === 'win32' ? 14000 : 3000;

const cdp = require('../cdp');
const { isCommandTimeout } = require('../network/cdp-connection');
const isolation = require('../automation/isolation');
const { isPidAlive, isProfileLockOwner, lockPath, releaseProfileLock } = require('../automation/isolation');
const { fingerprintForNativeKernelInject } = require('../automation/kernel-init-sync');
const { killProcessTree } = require('../automation/protocol/cross-platform');
const { isChildExited, managedBrowserKillOptions, removeSingletonFiles, stopIpcStubForWindow } = require('./index');
const fs = require('fs');
const { saveDeferredSession, rememberSessionTabs } = require('./startup-session');
const { assertUrlAccessPolicySupported } = require('../automation/url-access-policy');
const { runtimePolicyProfile } = require('./runtime-policy');
const { closePageFingerprintConnections } = require('./fingerprint-transport');
const { beginProfileStop, observeProfileStop, startCancelledError } = require('./profile-lifecycle');
const { persistProfileSync } = require('./profile-publication');
const { waitForLaunchProbe } = require('./launch-preparation');

function shouldSyncCookies(profile) {
  return profile && !profile.trashed && profile.advanced?.saveCookies !== false
    && profile.advanced?.syncCookiesOnClose !== false;
}

// Only a single long-lived connection can prove that the same browser
// answered during a stalled watch probe. The HTTP/pool fallback cannot.
function watchTransport(item) {
  if (item.engine === 'firefox') return item.bidiConnection;
  const browser = item.cdpConnection;
  const worker = item.workerFingerprintConnection;
  if (browser?.webSocketUrl && !browser.closed && worker && !worker.closed
      && worker.webSocketUrl === browser.webSocketUrl) return worker;
}

async function readChromiumWatchTabs(item, signal, worker) {
  const connection = item.cdpConnection;
  if (connection?.closed) return { alive: false };
  const browserSocket = connection?.webSocketUrl;
  const endpoint = URL.parse(browserSocket || '');
  let timedOut = false;
  const deadline = performance.now() + CHROMIUM_WATCH_TIMEOUT_MS;
  if (endpoint?.protocol === 'ws:' && /^\/devtools\/browser\/[^/]+$/.test(endpoint.pathname) && !endpoint.search && !endpoint.hash) {
    try {
      // Reuse the browser's long-lived socket. Watchdog retries and fingerprint
      // command timeouts have separate failure policies.
      const params = { filter: PAGE_TARGET_FILTER };
      const { targetInfos } = worker
        ? await worker.command('Target.getTargets', params, { timeout: 2500, signal, trackTimeouts: false })
        : await connection.command('Target.getTargets', params, 2500, { signal });
      signal.throwIfAborted();
      const tabs = targetInfos.filter(target => target.type === 'page' && !target.subtype).map(target => {
        if (typeof target.targetId !== 'string' || !target.targetId) throw new Error('CDP page target has no id');
        return { id: target.targetId, type: target.type, url: target.url, title: target.title,
          webSocketDebuggerUrl: new URL('/devtools/page/' + encodeURIComponent(target.targetId), endpoint).href };
      });
      return { alive: true, tabs };
    } catch (error) {
      if (signal.aborted) return { alive: false };
      timedOut = isCommandTimeout(error, 'Target.getTargets');
    }
  }

  // With older kernels the HTTP list may be the only available source. The
  // endpoint must belong to the original process on both sides of that read.
  const remaining = Math.ceil(deadline - performance.now());
  if (remaining <= 0 || signal.aborted) return { alive: false, timedOut: timedOut && !signal.aborted };
  const options = { timeoutMs: remaining, signal: AbortSignal.any([signal, AbortSignal.timeout(remaining)]) };
  let alive = false;
  try {
    if (browserSocket) {
      alive = (await cdp.browserSocket(item.port, options)) === browserSocket;
      if (!alive) return { alive };
    }
    const tabs = await cdp.tabs(item.port, options);
    if (browserSocket) {
      alive = false;
      if ((await cdp.browserSocket(item.port, options)) !== browserSocket) return { alive };
    }
    return { alive: true, tabs };
  } catch (error) {
    if (!browserSocket && !options.signal.aborted) {
      try { await cdp.json(`http://127.0.0.1:${item.port}/json/version`, 'GET', options); alive = true; }
      catch (_) { /* No tab list or liveness reply. */ }
    }
    return { alive, timedOut: timedOut && (options.signal.aborted || error?.message === 'CDP HTTP timeout') };
  }
}

module.exports = {
  captureRunningCookies(item, { force = false, timeout } = {}) {
    const id = item.profile?.id;
    if (this.running.get(id) !== item || item.cleanedUp || !shouldSyncCookies(this.profiles.get(id))) return;
    if (item.cookieCapture) return item.cookieCapture;
    if (!force && (item.stopping || performance.now() < (item.nextCookieCaptureAt || 0))) return;
    const connection = item.engine === 'firefox' ? item.bidiConnection : item.cdpConnection;
    if (!connection || connection.closed) return;
    item.cookieCapture = this.exportProfileCookies(connection, item.engine, timeout).then(snapshot => {
      item.nextCookieCaptureAt = performance.now() + (snapshot ? COOKIE_SNAPSHOT_INTERVAL_MS : COOKIE_RETRY_INTERVAL_MS);
      if (snapshot && this.running.get(id) === item && !item.cleanedUp) item.cookieSnapshot = snapshot;
    }).finally(() => { item.cookieCapture = null; });
    return item.cookieCapture;
  },

  scheduleCookieChangeCapture(item) {
    const id = item.profile?.id;
    if (item.cookieChangeTimer || item.stopping || item.cleanedUp
        || this.running.get(id) !== item || !shouldSyncCookies(this.profiles.get(id))) return;
    const delay = Math.max(COOKIE_CHANGE_SETTLE_MS, (item.nextCookieChangeCaptureAt || 0) - performance.now());
    const timer = setTimeout(async () => {
      // An older read can predate the response. Coalesce the burst while it
      // finishes, then read again after Chromium has applied the new cookies.
      await item.cookieCapture?.catch(() => {});
      if (item.cookieChangeTimer !== timer) return;
      item.cookieChangeTimer = null;
      if (item.stopping) return;
      item.nextCookieChangeCaptureAt = performance.now() + COOKIE_CHANGE_INTERVAL_MS;
      await this.captureRunningCookies(item, { force: true });
    }, delay);
    timer.unref?.();
    item.cookieChangeTimer = timer;
  },

  async saveClosingCookies(id, item) {
    const launchCookies = item.profile?.cookies || '';
    const canSave = profile => this.running.get(id) === item && shouldSyncCookies(profile)
      && (profile.cookies || '') === launchCookies;
    if (!canSave(this.profiles.get(id))) return false;
    // A background read and a final fresh read share the same close deadline.
    // A stalled reader leaves the last complete snapshot available for saving.
    const deadline = performance.now() + COOKIE_CLOSE_TIMEOUT_MS;
    const signal = AbortSignal.timeout(COOKIE_CLOSE_TIMEOUT_MS);
    const capture = async () => {
      if (item.cookieCapture) await item.cookieCapture;
      const remaining = Math.floor(deadline - performance.now());
      if (signal.aborted || remaining <= 0 || isChildExited(item.child) || !canSave(this.profiles.get(id))) return;
      await this.captureRunningCookies(item, { force: true, timeout: remaining });
    };
    await waitForLaunchProbe(capture(), signal).catch(() => {});
    const latest = this.profiles.get(id);
    const snapshot = item.cookieSnapshot;
    if (!canSave(latest) || !snapshot) return false;
    if (snapshot === latest.cookies || (snapshot === '[]' && !latest.cookies)) return true;
    try {
      await persistProfileSync(this, {
        profiles: new Map([[id, { ...latest, cookies: snapshot, updatedAt: new Date().toISOString() }]]),
        assignments: new Map(),
        networkInvalidations: [],
      });
    } catch (_) {
      this.emit({ type: 'sync-error', action: 'save-cookies', id, message: 'Cookie 快照写入失败' });
      return false;
    }
    return true;
  },

  cleanupRunningItem(profileId, item, options = {}) {
    if (!item) return Promise.resolve({ id: profileId, running: false });
    if (item.cleanupPromise?.lifecycleSettled) item.cleanupPromise = null;
    if (item.cleanupPromise) return item.cleanupPromise;
    if (item.cleanedUp) return Promise.resolve({ id: profileId, running: false });

    // Private connections belong to the captured item. The directory, helper
    // scan and named IPC stub are shared across restarts and require current
    // generation AND lock ownership. Re-check after awaits, including child exit.
    const ownsSharedResources = () => {
      const current = this.running.get(profileId);
      if (current && current !== item) return false;
      // A queued restart still waits for this item's cleanup. Only an active
      // generation, not a reservation in `starting`, can supersede ownership.
      const latest = Number(this.lifecycleGenerations?.get(profileId)) || 0;
      if (Number(item.lifecycleGeneration) > 0 && latest > Number(item.lifecycleGeneration)) return false;
      return isProfileLockOwner(item.root, item.profileLock);
    };

    const reason = String(options.reason || 'browser-gone');
    const wasStopping = Boolean(item.stopping);
    const releaseAuxiliaryHandles = (awaitIpc = false) => {
      try { item.cdpConnection?.close?.(); } catch (_) {}
      if (item.markerProcess && !item.markerProcess.killed) {
        try { item.markerProcess.kill(); } catch (_) {}
      }
      if (ownsSharedResources()) {
        const p = stopIpcStubForWindow(item.kernelWindowName).catch(() => {});
        if (awaitIpc) return p;
      }
    };
    const blockCleanup = (code, message, extra = null) => {
      item.cleanupFailed = true;
      item.cleanupState = 'blocked';
      const failure = Object.assign(new Error(message), { code }, extra || {});
      item.cleanupError = failure;
      throw failure;
    };
    const cleanup = async () => {
      // Mark first so the watcher and any late startup continuation stop touching
      // a browser whose ownership is already being torn down. Keep `running` until
      // all external resources have been released; start() waits on `stopping`.
      item.cleanupState = 'cleaning';
      item.cleanupAttempts = (item.cleanupAttempts || 0) + 1;
      item.cleanedUp = false;
      item.expectedExit ??= options.expected === true;
      item.exitCleanupReason ??= reason;
      item.stopping = true;
      this.clearRunningWatch(item);
      const cookieExported = !wasStopping && reason !== 'start-failed' && ownsSharedResources()
        ? await this.saveClosingCookies(profileId, item) : false;
      if (ownsSharedResources()) await saveDeferredSession(item, (url) => this.isStartPageUrl?.(url)).catch(() => {});
      item.bidiConnection?.close();
      item.bidiConnection = null;
      item.workerFingerprintConnection?.close();
      item.workerFingerprintConnection = null;
      closePageFingerprintConnections(item);

      if (options.kill && !isChildExited(item.child) && item.pid) {
        await killProcessTree(item.pid, managedBrowserKillOptions(item, item.root)).catch(() => {});
      }
      if (options.waitForExit) {
        let exited = await this.waitForChildExit(item.child, Number(options.exitTimeout) || 6500);
        // A failed first kill must not release the profile lock while Chromium
        // still owns the profile. Retry the bounded kill/wait sequence once.
        if (!exited && !isChildExited(item.child) && item.pid) {
          await killProcessTree(item.pid, managedBrowserKillOptions(item, item.root)).catch(() => {});
          exited = await this.waitForChildExit(item.child, 2500);
        }
        item.childExitState = { ...(item.childExitState || {}), exited, code: item.child?.exitCode ?? null, signal: item.child?.signalCode || null };
        if (!exited) {
          // Fail closed: a live child may still own SQLite/LevelDB/profile locks.
          // Do not close proxyForwarder while child has not exited to avoid network leak to host.
          releaseAuxiliaryHandles(false);
          blockCleanup('BROWSER_EXIT_UNCONFIRMED', `Browser child exit was not confirmed for profile ${profileId}; cleanup is fail-closed`);
        }
      }

      // The tracked browser process can exit before Chromium's renderer/GPU
      // helpers. Re-scan the exact user-data-dir and terminate only those
      // helpers before releasing the profile lock.
      let browserDrained = false;
      if (item.root && isChildExited(item.child) && ownsSharedResources()) {
        // drainProfileHelpers already performs bounded kill/re-scan attempts.
        // An unavailable process list is not proof that the directory is idle.
        const helperDrain = await this.drainProfileHelpers(item.root);
        const activeHelperPids = (helperDrain.pids || []).filter(isPidAlive);
        if (!helperDrain.known || activeHelperPids.length > 0) {
          blockCleanup(
            'BROWSER_HELPERS_EXIT_UNCONFIRMED',
            `Chromium helper exit was not confirmed for profile ${profileId}; cleanup is fail-closed`,
            { pids: activeHelperPids },
          );
        }
        browserDrained = true;
        if (ownsSharedResources()) await removeSingletonFiles(item.root, { attempts: 6, delayMs: 40 });
      }

      try { item.cdpConnection?.close?.(); } catch (_) {}
      if (item.markerProcess && !item.markerProcess.killed) {
        try { item.markerProcess.kill(); } catch (_) {}
      }
      await item.proxyForwarder?.close().catch(() => {});
      await item.firefoxImageFilter?.close();
      if (ownsSharedResources()) await stopIpcStubForWindow(item.kernelWindowName).catch(() => {});
      if (item.engine !== 'firefox' && ownsSharedResources() && options.markCleanExit !== false) await this.markProfileCleanExit(item.root).catch(() => {});
      // Use the engine that just stopped, even if the pending configuration
      // switched kernels. A stale callback must never clean its replacement.
      const retentionProfile = this.profiles.get(profileId) || item.profile;
      if (browserDrained && ownsSharedResources() && retentionProfile?.advanced
          && item.exitCleanupReason !== 'start-failed' && !item.retentionApplied) {
        if (this.profileDataRootPath) {
          const check = await isolation.validateProfileRootSecure(this.profileDataRootPath, item.root, profileId);
          if (!check.ok) throw new Error('Isolation error: ' + check.message);
        }
        if (ownsSharedResources()) {
          await this.enforceDataRetention(item.root, retentionProfile, item.engine || 'chromium');
          item.retentionApplied = true;
        }
      }
      const lockReleased = ownsSharedResources()
        ? await releaseProfileLock(item.root, item.profileLock).catch(() => false) : false;
      if (!lockReleased && item.profileLock && fs.existsSync(lockPath(item.root))) {
        if (!options.ignoreForeignLock) {
          blockCleanup('PROFILE_LOCK_RELEASE_FAILED', `Profile lock release failed for profile ${profileId}; cleanup is fail-closed`);
        }
      }
      if (this.running.get(profileId) === item) this.running.delete(profileId);
      item.cleanupFailed = false;
      item.cleanupState = 'cleaned';
      item.cleanupError = null;
      item.cleanedUp = true;
      item.stopping = false;
      const live = this.profiles.get(profileId) || item.profile;
      const error = options.error === undefined ? null : (options.error || null);
      const currentItem = this.running.get(profileId);
      const mayEmitForGeneration = !currentItem || currentItem === item;
      if (mayEmitForGeneration && options.emitStatus !== false && !item.statusEmitted) {
        item.statusEmitted = true;
        this.emit({ type: 'status', id: profileId, running: false, stopping: false, error, reason });
      }
      if (mayEmitForGeneration && options.emitProfileClosed && live?.advanced?.cloudBackup && !wasStopping && !item.profileClosedEmitted) {
        item.profileClosedEmitted = true;
        this.emit({
          type: 'profile-closed',
          id: profileId,
          cloudBackup: true,
          cookieExported,
          profile: live,
          lifecycleGeneration: item.lifecycleGeneration,
          reason,
        });
      }
      return { id: profileId, running: false, reason };
    };

    const cleanupPromise = cleanup();
    cleanupPromise.lifecycleItem = item;
    cleanupPromise.lifecycleGeneration = item.lifecycleGeneration;
    cleanupPromise.lifecycleSettled = false;
    item.cleanupPromise = cleanupPromise;
    cleanupPromise.then(
      () => {
        cleanupPromise.lifecycleSettled = true;
        if (item.cleanupPromise === cleanupPromise) item.cleanupPromise = null;
      },
      (error) => {
        cleanupPromise.lifecycleSettled = true;
        // Keep the running item and lock visible, but allow an explicit retry after
        // the child eventually exits instead of memoizing a rejected promise forever.
        item.cleanupFailed = true;
        item.cleanupState = 'blocked';
        item.cleanupError = error;
        if (item.cleanupPromise === cleanupPromise) item.cleanupPromise = null;
      },
    );
    return cleanupPromise;
  },

  handleBrowserGone(profileId, item, reason = 'browser-gone', options = {}) {
    if (!item) return Promise.resolve({ id: profileId, running: false });
    if (item.cleanedUp) return Promise.resolve({ id: profileId, running: false });
    const pending = this.stopping.get(profileId);
    if (pending?.lifecycleSettled && this.stopping.get(profileId) === pending) this.stopping.delete(profileId);
    const activePending = this.stopping.get(profileId);
    if (activePending && (!activePending.lifecycleItem || activePending.lifecycleItem === item)) return activePending;
    if (item.cleanupPromise?.lifecycleSettled) item.cleanupPromise = null;
    if (item.cleanupPromise) return item.cleanupPromise;

    const current = this.running.get(profileId);
    const latestGeneration = Math.max(
      Number(this.lifecycleGenerations?.get(profileId)) || 0,
      Number(current?.lifecycleGeneration) || 0,
      Number(activePending?.lifecycleGeneration) || 0,
    );
    const staleGeneration = Number(item.lifecycleGeneration) > 0
      && latestGeneration > Number(item.lifecycleGeneration);
    if (staleGeneration || (current && current !== item) || (activePending && activePending.lifecycleItem && activePending.lifecycleItem !== item)) {
      // A late exit/error from an older generation must never replace the stop
      // barrier or status of the current browser generation.
      return this.cleanupRunningItem(profileId, item, {
        reason,
        expected: true,
        error: null,
        kill: options.kill !== false,
        waitForExit: options.waitForExit !== false,
        exitTimeout: options.exitTimeout,
        // A replacement generation may already be preparing the same profile.
        // Do not rewrite its Preferences from an old process callback.
        markCleanExit: false,
        emitStatus: false,
        emitProfileClosed: false,
        ignoreForeignLock: true,
      });
    }

    // Startup failures must survive process cleanup so the next launch can
    // enforce the consecutive-delivery-failure limit.
    if (profileId && !item.startupPending && reason !== 'start-failed') {
      this.resetFingerprintVerificationFailures(profileId);
    }
    const cleanupPromise = this.cleanupRunningItem(profileId, item, {
      reason,
      expected: options.expected !== undefined ? options.expected : item.stopping === true,
      error: options.error,
      kill: options.kill !== false,
      waitForExit: options.waitForExit !== false,
      exitTimeout: options.exitTimeout,
      markCleanExit: options.markCleanExit,
      emitProfileClosed: options.emitProfileClosed !== false,
    });
    cleanupPromise.lifecycleItem = item;
    cleanupPromise.lifecycleGeneration = item.lifecycleGeneration;
    this.stopping.set(profileId, cleanupPromise);
    beginProfileStop(this, profileId, item);
    observeProfileStop(this, profileId, cleanupPromise, item);
    return cleanupPromise;
  },

  waitForBrowserExitAfterClose(child, connection, method, timeout) {
    if (isChildExited(child)) return Promise.resolve(true);
    if (connection?.closed || typeof connection?.command !== 'function') return Promise.resolve(false);
    // A browser can exit before acknowledging the close command. Register the
    // waiter first and send only to the original browser endpoint.
    const exited = this.waitForChildExit(child, timeout);
    try {
      void Promise.resolve(connection.command(method, {}, Math.min(timeout, 5000))).catch(() => {});
    } catch (_) { /* Child exit still determines whether force-kill is needed. */ }
    return exited;
  },

  waitForChildExit(child, timeout = 3000) {
    if (isChildExited(child)) return Promise.resolve(true);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.removeListener?.('exit', onExit);
        child.removeListener?.('close', onExit);
        resolve(value);
      };
      const onExit = () => finish(true);
      const timer = setTimeout(() => finish(isChildExited(child)), timeout);
      child.once?.('exit', onExit);
      child.once?.('close', onExit);
    });
  },

  async drainProfileHelpers(root) {
    if (!root) return { known: true, pids: [], attempts: 0, timedOut: false };
    return isolation.drainProcessesUsingProfile(root, {
      attempts: HELPER_CLEANUP_ATTEMPTS,
      delayMs: HELPER_CLEANUP_DELAY_MS,
      timeoutMs: HELPER_CLEANUP_TIMEOUT_MS,
    });
  },

  /**
   * Watch launched browser: user clicking window X often leaves Chrome helpers alive
   * or never fires child 'exit'. Poll CDP — if port dies or all pages are gone, stop env.
   */
  startRunningWatch(item) {
    if (!item || item.watchController || item.cleanedUp || item.stopping) return;
    const profileId = item.profile?.id;
    const controller = new AbortController();
    const { signal } = controller;
    item.watchController = controller;
    const ownsWatch = () => item.watchController === controller && !item.cleanedUp && !item.stopping
      && this.running.get(profileId) === item;
    void this.captureRunningCookies?.(item);
    let firefoxSnapshotRetryAt = 0;
    const tick = async () => {
      if (!ownsWatch()) return;
      item.watchTimer = null;
      let pageCount = -1;
      let observedTabs = null;
      let observedContexts = null;
      const sessionRevision = item.sessionTabRevision;
      let cdpAlive = false;
      let processAlive = true;
      if (item.pid) {
        try {
          process.kill(item.pid, 0);
        } catch (error) {
          // Windows: EPERM/EACCES means the PID still exists but is not signalable — keep watching.
          processAlive = Boolean(error && (error.code === 'EPERM' || error.code === 'EACCES'));
        }
      }
      if (processAlive) void this.captureRunningCookies?.(item);
      // Firefox uses its own BiDi connection for liveness and tab snapshots.
      const cdpCapable = Boolean(item.port) && item.engine !== 'firefox';
      const transport = watchTransport(item);
      const replies = transport?.successfulReplies;
      let probeTimedOut = false;
      if (processAlive && cdpCapable) {
        const { alive, tabs, timedOut } = await readChromiumWatchTabs(item, signal, transport);
        cdpAlive = alive;
        probeTimedOut = timedOut;
        observedTabs = tabs ?? null;
        pageCount = observedTabs?.length ?? -1;
      } else if (processAlive && item.engine === 'firefox') {
        if (transport && !transport.closed) {
          try {
            // A busy content process can stall the entire context snapshot.
            // Confirm a missed probe on the smaller session endpoint before
            // killing a live process. Never replace tabs with a status reply.
            const confirm = item.watchDeadTicks > 0;
            if (confirm || performance.now() < firefoxSnapshotRetryAt) {
              const status = await transport.command('session.status', {}, { timeout: confirm ? 5000 : 2000, signal });
              // An established session reports ready=false (cannot accept a new session).
              cdpAlive = typeof status?.ready === 'boolean' && !transport.closed;
              if (confirm && cdpAlive) firefoxSnapshotRetryAt = Math.max(firefoxSnapshotRetryAt, performance.now() + 10000);
            } else {
              const tree = await transport.command('browsingContext.getTree', { maxDepth: 0 }, { timeout: 2000, signal });
              cdpAlive = Array.isArray(tree?.contexts) && tree.contexts.every(context => typeof context?.url === 'string');
              if (cdpAlive) observedContexts = tree.contexts;
            }
          } catch (error) {
            probeTimedOut = error?.code === 'BIDI_COMMAND_TIMEOUT' && error.method === 'session.status';
            // Large data URLs can overflow a tab snapshot. Keep the last good
            // tabs and avoid transferring the same large result every 2.4 s.
            if (error?.code === 'BIDI_RESPONSE_TOO_LARGE' && error.method === 'browsingContext.getTree'
                && !transport.closed && transport === item.bidiConnection) {
              cdpAlive = true;
              firefoxSnapshotRetryAt = performance.now() + 30000;
            }
          }
        }
      } else cdpAlive = processAlive;

      // Stop may have started while the CDP probes were in flight. Never let a
      // stale watcher callback act on, or reschedule itself for, a torn-down item.
      if (!ownsWatch()) return;
      rememberSessionTabs(item, observedTabs || observedContexts, sessionRevision);

      if (item.engine === 'firefox') {
        try { assertUrlAccessPolicySupported(runtimePolicyProfile(item.profile, this.profiles?.get?.(profileId)), 'firefox'); }
        catch (error) {
          item.cdpError = error.message;
          this.invalidateStatusCache?.(profileId);
          this.emit({ type: 'sync-error', action: 'url-access-policy', id: profileId, message: error.message });
          await this.handleBrowserGone(profileId, item, 'url-access-policy-unsupported', {
            expected: false, error: error.message, kill: true, waitForExit: true,
          }).catch((cleanupError) => this.emit({ type: 'sync-error', id: profileId, message: cleanupError.message }));
          return;
        }
      }

      if (!processAlive || !cdpAlive) {
        item.watchDeadTicks = (item.watchDeadTicks || 0) + 1;
        item.watchEmptyTicks = 0;
        // pid gone: stop immediately. A live process with a dead debug port can
        // be a transient renderer/GC stall, so demand an escalating number of
        // consecutive failures (2, 3, then 4 — the cap) before killing a
        // browser the OS still reports as healthy.
        const deadThreshold = Math.min(2 + Math.max(0, (item.watchKillAttempts || 0)), 4);
        // Other commands can succeed while a snapshot is blocked. Allow just
        // one more tick, without resetting failures or treating it as a snapshot.
        const recheck = processAlive && item.pid && probeTimedOut && item.watchDeadTicks === deadThreshold
          && transport && !transport.closed && transport === watchTransport(item) && transport.successfulReplies > replies;
        if (!processAlive || (item.watchDeadTicks >= deadThreshold && !recheck)) {
          item.watchKillAttempts = (item.watchKillAttempts || 0) + 1;
          item.watchDeadTicks = 0;
          const protocol = item.engine === 'firefox' ? 'bidi' : 'cdp';
          const reason = processAlive ? protocol + '-dead' : 'process-exit';
          this.handleBrowserGone(profileId, item, reason, {
            kill: true,
            waitForExit: true,
          }).catch((error) => this.emit({ type: 'sync-error', action: 'watch-cleanup', id: profileId, message: error.message }));
          return;
        }
      } else {
        item.watchDeadTicks = 0;
        item.watchKillAttempts = 0;
        // All windows closed (X on last window): no page targets remain.
        // Firefox has no CDP page targets at all, so an empty reading carries
        // no information there — never auto-stop a live Firefox from it.
        if (pageCount === 0 && cdpCapable) {
          item.watchEmptyTicks = (item.watchEmptyTicks || 0) + 1;
          if (item.watchEmptyTicks >= 2) {
            // Gracefully stop environment so UI matches closed browser
            this.stop(profileId).catch((error) => {
              if (this.running.get(profileId) !== item) return;
              this.emit({ type: 'sync-error', action: 'auto-stop-empty', id: profileId, message: error.message });
              this.handleBrowserGone(profileId, item, 'empty-windows', {
                kill: true,
                waitForExit: true,
              }).catch((error) => this.emit({ type: 'sync-error', action: 'auto-stop-empty-cleanup', id: profileId, message: error.message }));
            });
            return;
          }
        } else {
          item.watchEmptyTicks = 0;
          // New tabs must receive the same fingerprint inject as the launch tab.
          // Observe failures inside the watch loop and stop an unmanaged live target.
          if (pageCount > 0 && item.fingerprint && item.profile && !item.fpEnsureBusy) {
            item.fpEnsureBusy = true;
            const reFp = item.nativeKernelFingerprint
              ? fingerprintForNativeKernelInject(item.fingerprint)
              : item.fingerprint;
            this.applyRuntimeSettings(item.port, item.profile, reFp, {
              appliedTargetIds: item.fpAppliedTargets || new Set(),
              appliedFingerprintHash: item.fpAppliedHash,
              trackOn: item,
              phase: 'watch-ensure',
              observedTabs,
              signal,
            }).catch((error) => {
              if (!ownsWatch()) return;
              item.cdpError = `fingerprint injection failed: ${error.message}`;
              // cdpError is part of the public status view (local API reads it
              // directly); this path emits no 'status' event, so invalidate
              // explicitly.
              this.invalidateStatusCache?.(profileId);
              this.emit({
                type: 'fingerprint-injection-failed',
                id: profileId,
                message: error.message,
              });
              return this.handleBrowserGone(profileId, item, 'runtime-fingerprint-failed', {
                expected: false, error: error.message, kill: true, waitForExit: true,
              }).catch((cleanupError) => this.emit({ type: 'sync-error', id: profileId, message: cleanupError.message }));
            }).finally(() => {
              if (item.watchController === controller) item.fpEnsureBusy = false;
            });
          }
        }
      }
      // 2.4s is enough for new-tab FP inject without burning CDP every 1.2s across fleets.
      if (ownsWatch()) {
        item.watchTimer = setTimeout(tick, 2400);
      }
    };
    // Stagger windows launched together so their polls do not arrive in a burst.
    item.watchTimer = setTimeout(tick, 2500 + Math.floor(Math.random() * 600));
  },

  clearRunningWatch(item) {
    if (!item) return;
    const controller = item.watchController;
    item.watchController = null;
    controller?.abort();
    item.startupExtensionGuardController?.abort();
    item.startupExtensionGuardController = null;
    item.fpEnsureBusy = false;
    if (item.watchTimer) {
      clearTimeout(item.watchTimer);
      item.watchTimer = null;
    }
    if (item.cookieChangeTimer) {
      clearTimeout(item.cookieChangeTimer);
      item.cookieChangeTimer = null;
    }
    item.watchEmptyTicks = 0;
    item.watchDeadTicks = 0;
  },

  requestLifecycleStop(id, generation) {
    if (!this.lifecycleStopRequests) this.lifecycleStopRequests = new Map();
    this.lifecycleStopRequests.set(id, generation == null ? true : generation);
    const start = this.starting?.get(id);
    if (start && (generation == null || start.lifecycleGeneration === generation)) {
      start.abortController?.abort(startCancelledError(id));
    }
  },

  isLifecycleStopRequested(id, generation) {
    const requested = this.lifecycleStopRequests?.get(id);
    return requested === true || requested === generation;
  },

  clearLifecycleStopRequest(id, generation) {
    if (!this.lifecycleStopRequests) return;
    if (generation === undefined) return;
    const requested = this.lifecycleStopRequests.get(id);
    if (requested === generation || (generation === null && requested === true)) {
      this.lifecycleStopRequests.delete(id);
    }
  },

  reserveLifecycleGeneration(id) {
    this.lifecycleGenerations ||= new Map();
    this.lifecycleGenerationRequests ||= new Map();
    const next = Math.max(Number(this.lifecycleGenerations.get(id)) || 0,
      Number(this.lifecycleGenerationRequests.get(id)) || 0) + 1;
    // Canceled or failed reservations must not recycle the stop request ID.
    this.lifecycleGenerationRequests.set(id, next);
    return next;
  },

  beginShutdown() {
    this.shuttingDown = true;
    for (const [id, start] of this.starting || []) start.abortController?.abort(startCancelledError(id));
    for (const [id, restart] of this.restarting || []) restart.abortController.abort(startCancelledError(id));
  },

  assertStartGenerationActive(id, generation) {
    if (this.shuttingDown || this.stopAllInProgress || this.isLifecycleStopRequested(id, generation)) {
      throw startCancelledError(id);
    }
  },};
