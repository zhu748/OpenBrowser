'use strict';

const { isCommandTimeout } = require('../network/cdp-connection');
const { runCancellable, ENDED_SESSION } = require('../network/cdp-operation');

// Chromium applies the locale to a renderer process. One session owns
// it, even if several pages or frames share that process. Detaching the
// owner restores the browser default for the surviving frames as well.
const LOCALE_COMMAND = 'Emulation.setLocaleOverride';
const localeBusy = error => /^Another locale override is already in effect\.?$/i.test(error?.message);
const FRAME_START_IDLE_MS = 175;
const SHARED_LOCALE_IDLE_MS = 750;
const FRAME_START_LIMIT_MS = 1500;
const BACKLOG_START_LIMIT_MS = 2500;
const MAX_LOCALE_RECOVERIES = 4;

class SessionLocales {
  constructor(warn) {
    this.warn = warn;
    this.shared = new Set();
    this.retries = new Set();
    this.lastClaimId = 0;
    this.starting = new Set();
    this.waitingOwners = new Map();
    this.lastProgress = 0;
    this.frameConflict = false;
    this.queuedFrame = false;
    this.revision = 0;
    this.recoveries = new Set();
    this.scheduled = false;
  }

  track(state, locale, result) {
    this.shared.delete(state);
    this.retries.delete(state);
    // Keep the original position across retries until this session or
    // renderer is released. A reapplication is not a new participant.
    const previous = state.localeClaim;
    const firstClaimId = previous?.firstClaimId ?? ++this.lastClaimId;
    const claim = { locale, revision: this.revision, firstClaimId };
    state.localeClaim = claim;
    return result.then(reply => {
      if (state.localeClaim === claim) {
        // Independent owners must never wait on each other.
        claim.granted = true;
        this.finishFrameStart(state);
      }
      return reply;
    }, error => {
      if (state.localeClaim === claim) {
        // A timed-out retry may have acquired the renderer or left
        // the old conflict intact. Keep both possibilities until a
        // relevant owner leaves. Initial setup failures still propagate.
        claim.uncertain = this.recoveries.has(previous) && isCommandTimeout(error, LOCALE_COMMAND);
        if (localeBusy(error) || claim.uncertain) {
          // Only a new conflict reply can widen the set of possible owners.
          claim.lastPossibleOwner = claim.uncertain ? previous.lastPossibleOwner : this.lastClaimId;
          this.shared.add(state);
          if (this.starting.has(state)) {
            // Replies for the same renderer can arrive well after the
            // first conflicting frame resumed. Keep the longer idle
            // limit until every overlapping start has finished.
            this.frameConflict = true;
            this.lastProgress = performance.now();
          }
          // The original owner can detach before this reply arrives.
          if (claim.uncertain ? previous.ownerReleased : claim.revision !== this.revision) {
            this.retries.add(state);
            this.schedule();
          }
        } else {
          this.finishFrameStart(state);
          state.localeClaim = null;
        }
      }
      throw error;
    });
  }

  // Chromium can restore the process default before it delivers the
  // owner's detach event. An overlapping frame can then format its first
  // date with that default. Let paused peers start while the owner lives.
  startFrame(state) {
    if (this.frameConflict) this.lastProgress = performance.now();
    this.starting.add(state);
  }

  frameQueued(state) {
    if (this.starting.has(state)) this.queuedFrame = true;
  }

  frameProgress(state, now) {
    if (this.starting.has(state)) this.lastProgress = now;
  }

  finishFrameStart(state) {
    if (!this.starting.delete(state)) return;
    this.lastProgress = performance.now();
    if (!this.starting.size) {
      this.frameConflict = false;
      this.queuedFrame = false;
      for (const resume of this.waitingOwners.values()) resume();
    }
  }

  async resumeFrame(state, resumeTarget) {
    if (state.localeClaim?.granted && this.starting.size) await this.waitForFrames(state);
    // If no owner is waiting, a previous frame could have closed
    // before Chrome delivered its detach event. Submit one bounded
    // retry ahead of resume without waiting for its reply.
    const needsRetry = this.retries.has(state) || (!this.waitingOwners.size && this.shared.has(state));
    if (needsRetry && this.recoveries.size < MAX_LOCALE_RECOVERIES) this.recover(state);
    // Release other owners once the command has been submitted. Its reply
    // may itself depend on another paused frame in the same renderer.
    const sent = resumeTarget();
    this.finishFrameStart(state);
    return sent;
  }

  waitForFrames(state) {
    // Only confirmed conflicts can use extra time when a paused peer
    // had to queue for an installation slot. All limits are measured
    // from the original wait, even if new frames keep arriving.
    return new Promise(resolve => {
      const start = performance.now();
      const resume = () => {
        clearTimeout(timer);
        this.waitingOwners.delete(state);
        resolve();
      };
      const check = () => {
        const idle = this.frameConflict ? SHARED_LOCALE_IDLE_MS : FRAME_START_IDLE_MS;
        const limit = this.frameConflict && this.queuedFrame ? BACKLOG_START_LIMIT_MS : FRAME_START_LIMIT_MS;
        const remaining = Math.min(this.lastProgress + idle, start + limit) - performance.now();
        if (remaining > 0) timer = setTimeout(check, Math.ceil(remaining));
        else resume();
      };
      let timer = setTimeout(check, FRAME_START_IDLE_MS);
      this.waitingOwners.set(state, resume);
    });
  }

  release(state) {
    this.waitingOwners.get(state)?.();
    this.finishFrameStart(state);
    const claim = state.localeClaim;
    if (!claim) return;
    state.localeClaim = null;
    this.retries.delete(state);
    if (this.shared.delete(state) && !claim.uncertain) return;
    for (const pending of this.recoveries) {
      if (pending.lastPossibleOwner >= claim.firstClaimId) pending.ownerReleased = true;
    }
    this.revision++;
    for (const peer of this.shared) {
      if (peer.localeClaim.lastPossibleOwner >= claim.firstClaimId) this.retries.add(peer);
    }
    this.schedule();
  }

  // Coalesce simultaneous closures. Queued recoveries share the same
  // capacity as the one-time check before an unprotected frame resumes.
  schedule() {
    if (this.scheduled || !this.retries.size || this.recoveries.size >= MAX_LOCALE_RECOVERIES) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      // Prioritize frames that have yet to run their first script.
      for (const state of this.starting) {
        if (this.recoveries.size >= MAX_LOCALE_RECOVERIES) break;
        if (this.retries.has(state)) this.recover(state);
      }
      for (const state of this.retries) {
        if (this.recoveries.size >= MAX_LOCALE_RECOVERIES) break;
        this.recover(state);
      }
    });
  }

  recover(state) {
    this.retries.delete(state);
    const claim = state.localeClaim;
    if (!claim || !this.live(state)) return;
    this.recoveries.add(claim);
    state.command(LOCALE_COMMAND, { locale: claim.locale }, {
      signal: state.renderer.signal, timeout: 2500, trackTimeouts: false,
    }).catch(error => {
      // A reply may confirm session loss before the detach event.
      // Do not let that stale reply mask a live session's warning.
      if (this.live(state) && !localeBusy(error) && !ENDED_SESSION.test(error?.message)) {
        // A failing diagnostics sink must not stop other recoveries.
        Promise.resolve().then(() => this.warn?.(error)).catch(() => {});
      }
    }).finally(() => { this.recoveries.delete(claim); this.schedule(); });
  }

  live(state) {
    return isActiveFingerprintSession(state.item, state) && !state.renderer.signal.aborted
      && !state.item.stopping && !state.item.cleanedUp;
  }
}

// Cancel a setup operation as soon as its session loses ownership. Commands
// already sent cannot be recalled, but their late results cannot continue setup.
class FingerprintSession {
  constructor({ sessionId, targetId, targetType, item, connection, isInitial = false, locales }) {
    Object.assign(this, { sessionId, targetId, targetType, item, connection, isInitial, locales });
    this.ready = false;
    this.reason = null;
    this.controller = new AbortController();
    // Chromium can replace the renderer without detaching the CDP session.
    // Keep the document-start registration, but invalidate work on the old renderer.
    if (targetType === 'page' || targetType === 'iframe') this.renderer = new AbortController();
  }

  rendererCrashed() {
    if (!this.renderer || this.reason || this.renderer.signal.aborted) return false;
    if (!this.ready) {
      this.cancel('failed', 'Renderer crashed during fingerprint setup');
      return false;
    }
    this.locales?.release(this);
    this.renderer.abort(Object.assign(new Error('Page renderer crashed'), { code: 'FINGERPRINT_RENDERER_CRASHED' }));
    this.policyTimeouts = 0;
    this.timeoutSettings = null;
    this.recoveryTimeouts = 0;
    this.verifyAfterCrash = true;
    return true;
  }

  rendererReloaded(loaderId) {
    if (this.reason || !this.renderer) return;
    if (this.renderer.signal.aborted) {
      // Inspector can announce a replacement before the response headers
      // arrive. A 204, download or cancelled navigation may never commit.
      if (this.targetType === 'page' && (this.pageEventsEnabled || this.loaderId)
          && (!loaderId || loaderId === this.loaderId)) return;
      this.renderer = new AbortController();
    }
    if (loaderId && loaderId !== this.loaderId) {
      this.loaderId = loaderId;
      this.policyTimeouts = 0;
      this.timeoutSettings = null;
      if (this.verifyAfterCrash) {
        this.recoveryTimeouts = 0;
        this.item.fpTabFailures?.delete(this.targetId);
      }
    }
  }

  cancel(reason, message = 'Fingerprint target session ' + reason, setupTimeout) {
    if (this.reason) return;
    this.reason = reason;
    this.locales?.release(this);
    this.error = Object.assign(new Error(message), { code: 'FINGERPRINT_SESSION_CANCELLED', reason });
    if (setupTimeout) this.error.setupTimeout = setupTimeout;
    this.controller.abort(this.error);
  }

  assertActive() {
    if (!this.reason && (this.item.stopping || this.item.cleanedUp || this.connection.closed)) this.cancel('closed');
    if (this.reason) throw this.error;
  }

  async run(operation, callerSignal) {
    this.assertActive();
    const signal = callerSignal ? AbortSignal.any([this.controller.signal, callerSignal]) : this.controller.signal;
    const result = await runCancellable(signal, () => Promise.resolve().then(() => {
      this.assertActive();
      signal.throwIfAborted();
      return operation(signal);
    }));
    this.assertActive();
    return result;
  }

  // Charge only time spent installing. A successful command can buy a
  // slow renderer more time, but never extend setup past two full budgets.
  // The underlying command timeouts remain independent.
  async installWithin(budget, install) {
    const start = performance.now();
    const cutoff = start + 2 * budget;
    let lastProgress = start, lastAcknowledged = null;
    this.onSetupProgress = method => {
      lastProgress = performance.now();
      lastAcknowledged = method;
      // Registration and response setup can still be progressing long
      // after the renderer answered the locale request.
      if (this.targetType === 'iframe') this.locales?.frameProgress(this, lastProgress);
    };
    const expire = () => {
      const now = performance.now();
      const remaining = Math.min(cutoff, lastProgress + budget) - now;
      if (lastProgress > start && remaining > 0) {
        timer = setTimeout(expire, Math.ceil(remaining));
        return;
      }
      this.cancel('timeout', 'Fingerprint target injection timeout', {
        kind: now >= cutoff ? 'deadline' : 'idle',
        elapsedMs: Math.round(now - start), idleMs: Math.round(now - lastProgress), lastAcknowledged,
      });
    };
    let timer = setTimeout(expire, budget);
    try { return await install(); }
    finally {
      clearTimeout(timer);
      this.onSetupProgress = null;
    }
  }

  command(method, params = {}, options = {}) {
    let result = this.run(signal => this.connection.command(method, params, {
      // New page setup handles its own failure before publishing readiness.
      // Three busy renderers must not disconnect an unrelated healthy tab.
      trackTimeouts: this.isInitial || this.ready || !this.renderer,
      ...(method === 'Page.addScriptToEvaluateOnNewDocument' && this.preloadCache && { preloadCache: this.preloadCache }),
      ...options, sessionId: this.sessionId, signal,
    }), options.signal);
    if (method === LOCALE_COMMAND && params?.locale && this.locales && this.renderer
        && !this.renderer.signal.aborted && !this.reason) {
      result = this.locales.track(this, params.locale, result);
    }
    if (method !== 'Page.enable' && !this.onSetupProgress) return result;
    return result.then(reply => {
      if (method === 'Page.enable') this.pageEventsEnabled = true;
      this.onSetupProgress?.(method);
      return reply;
    });
  }
}

function isActiveFingerprintSession(item, state) {
  return Boolean(state.connection && state.connection === item.workerFingerprintConnection
    && !state.connection.closed && !state.reason);
}

module.exports = { FingerprintSession, isActiveFingerprintSession, SessionLocales };
