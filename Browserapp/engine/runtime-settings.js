'use strict';

/**
 * runtime-settings mixin for BrowserEngine (prototype-assigned by engine.js).
 * Extracted verbatim from engine.js during the decomposition; see the class
 * body in engine.js for the remaining methods and engine/start.js for the
 * startup routine that drives these.
 */

const { setTimeout: delay } = require('node:timers/promises');
const cdp = require('../cdp');
const { isCommandTimeout } = require('../network/cdp-connection');
const MAX_BACKGROUND_FAILURES = 3;
const FINAL_GRACE_MS = 1500;
const RETRYABLE_POLICY_COMMANDS = ['Network.enable', 'Network.setBlockedURLs', 'Page.enable', 'Runtime.evaluate'];
const NAVIGATED_DURING_PROBE = /^(?:Execution context was destroyed|Cannot find context with specified id|Inspected target navigated or closed)\.?$/i;
const { applyFingerprintToTab, buildFingerprint } = require('../automation/fingerprint');
const { resolveProfileTimezone } = require('../automation/locale-from-country');
const { fpLog, summarizeFp, logPath: fingerprintLogPath } = require('../automation/fingerprint-debug-log');
const { buildDocumentDeliveryProbe, LIVE_PROBE_EXPRESSION } = require('../automation/fingerprint/delivery-probe');
const { sanitizeUrlForLog } = require('../automation/log-sanitizer');
const { compileUrlAccessPolicy } = require('../automation/url-access-policy');
const { runtimePolicyProfile, compileTargetRuntimePolicy, applyTargetRuntimePolicy, pruneRuntimePolicyPages } = require('./runtime-policy');
const { evaluateFingerprintDelivery } = require('../automation/request-header-rewriter');
const { fingerprintConfigHash, isEphemeralDocumentUrl, ensureFontBlobBridgeBinding } = require('./fingerprint-injection');
const { pageFingerprintConnection, pageFingerprintRegistration, confirmPageFingerprintConnection,
  closePageFingerprintConnection, closePageFingerprintConnections } = require('./fingerprint-transport');
const { isActiveFingerprintSession } = require('./fingerprint-session');
const { waitForLaunchProbe } = require('./launch-preparation');

// A cached target ID can outlive its session. Confirm another managed
// page is still available before trying to isolate a stalled one.
function hasManagedSibling(item, targetId, tabs, applied) {
  const candidates = new Set(tabs.map(tab => tab.id).filter(id =>
    id !== targetId && applied.has(id) && !item.fingerprintRecoveries?.has(id)));
  for (const state of item.fingerprintSessionStates.values()) {
    if (candidates.has(state.targetId) && state.targetType === 'page' && state.ready
      && !state.renderer?.signal.aborted && !state.verifyAfterCrash && !state.policyTimeouts
      && isActiveFingerprintSession(item, state)) return true;
  }
  for (const id of candidates) {
    const entry = item.fingerprintPageConnections?.get(id);
    if (entry?.verified && !entry.closed && entry.connection && !entry.connection.closed) return true;
  }
  return false;
}

async function closeStalledPage(item, target, tabs, applied, signal) {
  const { targetId, owner, sessionId, renderer } = target;
  const connection = item.workerFingerprintConnection;
  if (!tabs?.some(tab => tab.id === targetId) || !hasManagedSibling(item, targetId, tabs, applied)) return false;
  if (item.fingerprintSessionStates?.get(sessionId) !== owner || item.fingerprintRecoveries?.has(targetId)
      || owner.loaderId !== target.loaderId || owner.renderer?.signal !== renderer || renderer?.aborted
      || !isActiveFingerprintSession(item, owner)) return false;
  for (const state of item.fingerprintSessionStates.values()) {
    if (state !== owner && state.targetId === targetId && isActiveFingerprintSession(item, state)) return false;
  }
  signal?.throwIfAborted();
  const options = { timeout: 1500, trackTimeouts: false, signal };
  const current = () => {
    signal?.throwIfAborted();
    return !item.stopping && !item.cleanedUp && !connection.closed && item.workerFingerprintConnection === connection;
  };
  // The user can close the page first, or the acknowledgement can be lost.
  // Never send a second close. Confirm disappearance on the original socket.
  let acknowledged = false, uncertain = false;
  try {
    const reply = await connection.command('Target.closeTarget', { targetId }, options);
    acknowledged = reply?.success === true;
  } catch (error) {
    uncertain = isCommandTimeout(error, 'Target.closeTarget');
    if (!uncertain && !/^No target with given id(?: found)?\.?$/i.test(error?.message)) throw error;
  }
  const deadline = performance.now() + 2500;
  do {
    if (!current()) return false;
    if (acknowledged || uncertain) await delay(150, undefined, { signal });
    if (!current()) return false;
    const result = await connection.command('Target.getTargets', {}, options);
    if (!current()) return false;
    const targets = result?.targetInfos;
    if (!Array.isArray(targets) || !targets.every(t => typeof t?.targetId === 'string' && t.targetId.trim())) return false;
    if (!targets.some(t => t.targetId === targetId)) return acknowledged ? 'closed' : 'gone';
  } while ((acknowledged || uncertain) && performance.now() < deadline);
  return false;
}

module.exports = {
  async applyRuntimeSettings(port, profile, fingerprint = null, options = {}) {
    const { signal } = options;
    signal?.throwIfAborted();
    const readTabs = () => cdp.tabs(port, { signal });
    const log = (event, details) => waitForLaunchProbe(fpLog(event, details), signal);
    const phase = String(options.phase || 'applyRuntimeSettings');
    const observedTabs = options.observedTabs ?? await readTabs();
    signal?.throwIfAborted();
    const watch = phase === 'watch-ensure';
    const background = watch && !options.verifyApplied;
    const trackOn = options.trackOn;
    const pending = new Set(watch ? trackOn?.fingerprintRecoveries?.keys() : undefined);
    if (watch) for (const state of trackOn?.fingerprintSessionStates?.values() || []) {
      if (!state.ready && isActiveFingerprintSession(trackOn, state)) pending.add(state.targetId);
    }
    const tabs = observedTabs.filter(tab => !pending.has(tab.id));
    // A session can finish attaching while the sweep awaits a page socket.
    // Recheck the live owner only on the direct fallback path.
    function hasAttachedOwner(targetId) {
      if (!watch) return false;
      if (trackOn?.fingerprintRecoveries?.has(targetId)) return true;
      for (const state of trackOn?.fingerprintSessionStates?.values() || []) {
        if (state.targetId === targetId && isActiveFingerprintSession(trackOn, state)) return true;
      }
      return false;
    }
    function assertFallbackOwner(targetId) {
      signal?.throwIfAborted();
      if (hasAttachedOwner(targetId)) {
        throw Object.assign(new Error('Fingerprint fallback has been superseded by auto-attach'), { code: 'FINGERPRINT_FALLBACK_RETIRED' });
      }
    }
    const startup = phase === 'pre-startpage' || phase === 'post-startpage';
    if (startup && !tabs.length) throw new Error('No page target available for fingerprint delivery');
    const network = this.networkInfo.get(profile.id) || {};
    // merge IP-detected geo/tz into profile for fingerprint apply
    const enriched = {
      ...profile,
      exitLatitude: profile.exitLatitude ?? network.latitude,
      exitLongitude: profile.exitLongitude ?? network.longitude,
    };
    const fp = fingerprint || buildFingerprint(enriched, { timezone: resolveProfileTimezone(profile, network) || null });
    const policyProfile = runtimePolicyProfile(profile, this.profiles?.get?.(profile.id));
    // Share the digest across comparison and the delivery bookkeeping for this pass.
    let fpHashCached = null;
    const fpHash = () => (fpHashCached ?? (fpHashCached = fingerprintConfigHash(fp)));
    // Track which CDP page targets already received inject (new tabs must not skip FP)
    const applied = options.appliedTargetIds instanceof Set ? options.appliedTargetIds : new Set();
    // A CDP tab listing can be older than a verified auto-attach event.
    function liveTargetIds() {
      const ids = new Set(observedTabs.map(tab => tab.id));
      for (const state of options.trackOn?.fingerprintSessionStates?.values() || []) {
        if (state.targetId && isActiveFingerprintSession(options.trackOn, state)) ids.add(state.targetId);
      }
      return ids;
    }
    function pruneAppliedTargets() {
      const liveIds = liveTargetIds();
      for (const id of trackOn?.fpTabFailures?.keys() || []) {
        if (!liveIds.has(id)) trackOn.fpTabFailures.delete(id);
      }
      for (const id of applied) {
        if (!liveIds.has(id)) applied.delete(id);
      }
    }
    // Only a recorded hash may invalidate the cache: callers that never tracked one keep the
    // previous behaviour, while a real config change forces every live tab to be re-applied.
    const configChanged = Boolean(options.appliedFingerprintHash)
      && options.appliedFingerprintHash !== fpHash();
    if (configChanged) {
      applied.clear();
      trackOn?.fpTabFailures?.clear();
    }
    // The browser-level Fetch owner handles access policy and persona headers
    // together. Startup may validate it on blank tabs before that owner exists;
    // all subsequent restricted browsing requires the live owner.
    const requestOwner = options.trackOn?.requestHeaderRewriter;
    if (requestOwner && !requestOwner.destroyed) requestOwner.refreshUrlPolicy(policyProfile);
    else if (compileUrlAccessPolicy(policyProfile).active
      && !(phase === 'pre-startpage' && tabs.every((tab) => isEphemeralDocumentUrl(tab.url)))) {
      throw new Error('网址访问规则拦截尚未就绪，已停止继续浏览');
    }
    const policyOwner = options.trackOn || applied;
    const openFallback = async (tab) => {
      assertFallbackOwner(tab.id);
      const connection = await waitForLaunchProbe(pageFingerprintConnection(this, policyOwner, tab, { signal }), signal);
      assertFallbackOwner(tab.id);
      return connection;
    };
    const invokePage = async (targetId, connection, method, params, timeout) => {
      assertFallbackOwner(targetId);
      const result = await connection.command(method, params, { timeout, signal });
      assertFallbackOwner(targetId);
      return result;
    };
    // Pending auto-attach sessions own their policy before they enter
    // fingerprintTargetSessions. A watch sweep must skip updating those
    // pages without pruning a registration that is still being installed.
    const policyIds = liveTargetIds();
    closePageFingerprintConnections(policyOwner, policyIds);
    const sessions = options.trackOn?.fingerprintTargetSessions || new Map();
    const flatConnection = trackOn?.workerFingerprintConnection;
    const sessionTargets = new Map();
    for (const [sessionId, target] of sessions) {
      const owner = trackOn.fingerprintSessionStates?.get(sessionId);
      sessionTargets.set(target.targetId, { ...target, sessionId, owner, renderer: owner?.renderer?.signal, loaderId: owner?.loaderId });
    }
    // Keep a snapshot of the renderer signal. A crash followed by a fast
    // reload must still retire a sweep started on the previous document.
    const retired = target => background && target?.renderer?.aborted;
    const ownsFlatTarget = (targetId, sessionId) => Boolean(flatConnection && !flatConnection.closed
      && !trackOn.stopping && !trackOn.cleanedUp && trackOn.workerFingerprintConnection === flatConnection
      && trackOn.fingerprintTargetSessions?.get(sessionId)?.targetId === targetId);
    function assertFlatTarget(targetId, sessionId) {
      signal?.throwIfAborted();
      sessionTargets.get(targetId)?.renderer?.throwIfAborted();
      if (!ownsFlatTarget(targetId, sessionId)) {
        throw Object.assign(new Error('Fingerprint target session was closed'), { code: 'FINGERPRINT_TARGET_CLOSED' });
      }
    }
    async function invokeFlat(targetId, sessionId, method, params, timeout) {
      assertFlatTarget(targetId, sessionId);
      const { owner, renderer } = sessionTargets.get(targetId);
      const lifetime = renderer && signal ? AbortSignal.any([signal, renderer]) : renderer || signal;
      const commandOptions = { timeout, signal: lifetime };
      // Renderer-specific deadlines must not retire a healthy browser socket.
      if (background && renderer) commandOptions.trackTimeouts = false;
      const result = owner?.connection === flatConnection && owner.command
        ? await owner.command(method, params, commandOptions)
        : await flatConnection.command(method, params, { ...commandOptions, sessionId });
      assertFlatTarget(targetId, sessionId);
      return result;
    }
    function hasVerifiedReplacement(targetId, sessionId) {
      if (ownsFlatTarget(targetId, sessionId) || !applied.has(targetId)) return false;
      for (const state of trackOn.fingerprintSessionStates?.values() || []) {
        if (state.targetId === targetId && state.ready && isActiveFingerprintSession(trackOn, state)
          && state.fingerprintHash === fpHash()) return true;
      }
      return false;
    }
    const recoveringPage = target => Boolean(target?.owner?.ready && target.owner.verifyAfterCrash
      && target.owner.fingerprintHash && target.owner.fingerprintHash === fpHash());
    const changedDocument = target => target.owner.loaderId !== target.loaderId
      || trackOn.fingerprintSessionStates.get(target.sessionId) !== target.owner;
    for (const id of sessionTargets.keys()) policyIds.add(id);
    pruneRuntimePolicyPages(policyOwner, policyIds);
    const policyTargets = new Map(tabs.map((tab) => [tab.id, { targetType: 'page', tab }]));
    for (const [id, target] of sessionTargets) {
      policyTargets.set(id, { ...target, targetType: target.type, tab: policyTargets.get(id)?.tab });
    }
    const settings = compileTargetRuntimePolicy(policyProfile);
    const samePolicy = other => other?.blockVideo === settings.blockVideo && other.portKey === settings.portKey;
    const policyChanged = () => !samePolicy(compileTargetRuntimePolicy(runtimePolicyProfile(profile, this.profiles?.get?.(profile.id))));
    const deferredTabs = new Set();
    const isolateStalledPage = async (target, current, attempts) => {
      const { targetId } = target;
      const superseded = () => trackOn.workerFingerprintConnection && trackOn.workerFingerprintConnection !== flatConnection
        && !trackOn.workerFingerprintConnection.closed;
      let status;
      try { status = await closeStalledPage(trackOn, target, current, applied, signal); }
      catch (error) {
        signal?.throwIfAborted();
        if (superseded()) return 'superseded';
        throw error;
      }
      signal?.throwIfAborted();
      if (superseded()) return 'superseded';
      if (!status) return false;
      applied.delete(targetId);
      trackOn.fpTabFailures?.delete(targetId);
      deferredTabs.add(targetId);
      if (status === 'closed') this.emit?.({ type: 'fingerprint-unresponsive-tab-closed', id: profile.id, targetId, attempts });
      return status;
    };
    const skipTab = id => deferredTabs.has(id) || retired(sessionTargets.get(id));
    for (const [targetId, target] of policyTargets) {
      signal?.throwIfAborted();
      if (retired(target) || (!target.sessionId && hasAttachedOwner(targetId))) continue;
      const retryablePage = background && target.targetType === 'page' && target.owner?.ready
        && (applied.has(targetId) || recoveringPage(target)) && isActiveFingerprintSession(trackOn, target.owner);
      if (retryablePage && target.owner.policyTimeouts && !samePolicy(target.owner.timeoutSettings)) target.owner.policyTimeouts = 0;
      let interruptedEvaluation;
      const invokePolicy = async (method, params) => {
        for (const timeout of [5000, FINAL_GRACE_MS]) {
          try { return await invokeFlat(targetId, target.sessionId, method, params, timeout); }
          catch (error) {
            if (method === 'Runtime.evaluate' && NAVIGATED_DURING_PROBE.test(error?.message)) interruptedEvaluation = error;
            // A long task can end just as the third deadline expires. Give
            // only the repeatable operation one short chance to acknowledge.
            if (timeout === FINAL_GRACE_MS || !retryablePage || (target.owner.policyTimeouts || 0) < MAX_BACKGROUND_FAILURES - 1
                || !RETRYABLE_POLICY_COMMANDS.includes(method) || !isCommandTimeout(error, method)
                || changedDocument(target) || policyChanged()) throw error;
          }
        }
      };
      try {
        const update = applyTargetRuntimePolicy({ owner: policyOwner, targetId, settings, targetType: target.targetType,
          registrationOwner: target.sessionId ? flatConnection : pageFingerprintRegistration(policyOwner, target.tab),
          registrationScope: target.sessionId || '',
          invoke: target.sessionId
            ? invokePolicy
            : async (method, params) => invokePage(targetId, await openFallback(target.tab), method, params),
        });
        // Settled policy has no command in flight and needs no abort listener.
        if (update) await waitForLaunchProbe(update, signal);
        if (target.owner?.policyTimeouts && !retired(target)) {
          target.owner.policyTimeouts = 0;
          target.owner.timeoutSettings = null;
        }
      } catch (error) {
        signal?.throwIfAborted();
        const changedOwner = () => target.sessionId ? !ownsFlatTarget(targetId, target.sessionId) : hasAttachedOwner(targetId);
        if (error?.code === 'FINGERPRINT_FALLBACK_RETIRED' || changedOwner()) continue;
        if (retired(target) && error?.code === 'FINGERPRINT_RENDERER_CRASHED') continue;
        const current = target.tab ? await readTabs().catch(() => null) : null;
        signal?.throwIfAborted();
        if (changedOwner() || (retired(target) && error?.code !== 'FINGERPRINT_REGISTRATION_UNCONFIRMED')) continue;
        if (current && !current.some((tab) => tab.id === targetId)) {
          // Do not open or verify a target again from the older tab listing.
          deferredTabs.add(targetId);
          applied.delete(targetId);
          closePageFingerprintConnection(policyOwner, targetId);
          continue;
        }
        // Ignore an old context only on confirmed document replacement.
        // Registration and install errors always retain their own handling.
        if (retryablePage && error === interruptedEvaluation && changedDocument(target)) {
          deferredTabs.add(targetId);
          continue;
        }
        if (retryablePage && RETRYABLE_POLICY_COMMANDS.some(method => isCommandTimeout(error, method))) {
          if (changedDocument(target) || policyChanged()) {
            deferredTabs.add(targetId);
            continue;
          }
          target.owner.timeoutSettings = settings;
          const attempts = (target.owner.policyTimeouts || 0) + 1;
          target.owner.policyTimeouts = attempts;
          if (attempts < MAX_BACKGROUND_FAILURES) {
            deferredTabs.add(targetId);
            continue;
          }
          const status = await isolateStalledPage(target, current, attempts);
          if (status === 'superseded') return fp;
          if (status) continue;
        }
        throw error;
      }
    }

    // Re-injecting a document that already carries this exact config stacks a second layer of
    // noise on the readers, which moves canvas / clientRects while the profile is already in use,
    // so a pass only covers tabs that are unmarked or that carry a different config. Recovery of
    // a single suspect tab goes through applyFingerprintToTab directly instead.
    const force = configChanged;
    signal?.throwIfAborted();
    // Steady state: the watch loop calls this every ~2.4s per running profile. When every
    // live tab already carries the inject there is nothing to do, and logging begin/skip/end
    // each time would burn disk and append tab URLs to the diagnostic log forever.
    // Prune closed targets, keep the tracked state fresh, and return quietly.
    if (!force && !options.verifyApplied && tabs.every((tab) => skipTab(tab.id) || applied.has(tab.id))) {
      pruneAppliedTargets();
      if (options.trackOn) {
        options.trackOn.fpAppliedTargets = applied;
        options.trackOn.fpAppliedHash = fpHash();
        options.trackOn.fingerprint = fp;
      }
      return fp;
    }

    await log('inject.begin', {
      phase,
      profileId: profile.id,
      port,
      tabCount: tabs.length,
      tabUrls: tabs.map((t) => ({ id: t.id, url: String(t.url || '').slice(0, 200) })),
      intended: summarizeFp(fp),
      logFile: fingerprintLogPath(),
    });

    let verifiedTabs = 0;
    let controlledProbe;
    for (const tab of tabs) {
      signal?.throwIfAborted();
      if (skipTab(tab.id)) continue;
      const flat = sessionTargets.get(tab.id);
      if (!flat && hasAttachedOwner(tab.id)) continue;
      if (!force && !options.verifyApplied && applied.has(tab.id)) {
        await log('inject.skip-tab', { phase, profileId: profile.id, tabId: tab.id, url: tab.url, reason: 'already-applied' });
        continue;
      }
      let verifying = false;
      const recovering = !force && recoveringPage(flat);
      const backgroundRecovery = background && recovering && flat.type === 'page';
      const staleRecovery = () => background && recovering && changedDocument(flat);
      // Allow a final grace period on the original recovery command. A
      // verification script should not be evaluated twice in the same sweep.
      const grace = backgroundRecovery && flat.owner.recoveryTimeouts === MAX_BACKGROUND_FAILURES - 1 ? FINAL_GRACE_MS : 0;
      let binding = false;
      try {
        const connection = flat ? flatConnection : await openFallback(tab);
        const invoke = (method, params, timeout = 8000) => flat
          ? invokeFlat(tab.id, flat.sessionId, method, params, timeout + grace)
          : invokePage(tab.id, connection, method, params, timeout);
        const fontBlobBridge = fp?.fontBlobBridge || options?.trackOn?.fontBlobBridge || options?.trackOn?.fingerprint?.fontBlobBridge;
        if (fontBlobBridge?.channelName && tab.webSocketDebuggerUrl) {
          if (options?.trackOn) { options.trackOn.fontBlobBridge = fontBlobBridge; options.trackOn.fingerprint = fp; }
          binding = true;
          await ensureFontBlobBridgeBinding(invoke, fontBlobBridge);
          binding = false;
        }
        // A new renderer inherits this session's existing registration.
        // Verify it once before publishing readiness again.
        if (staleRecovery()) continue;
        if (force || (!recovering && !applied.has(tab.id))) await waitForLaunchProbe(applyFingerprintToTab(invoke, null, fp, enriched, {
          applyKey: `target:${tab.id}`,
          registrationOwner: connection,
          registrationScope: flat?.sessionId || '',
          livePatchDocument: isEphemeralDocumentUrl(tab.url),
        }), signal);
        // Website code can legitimately replace the function used by the
        // installation check. Verify live values there, and require the
        // installation check on documents owned by the browser or workspace.
        const controlled = isEphemeralDocumentUrl(tab.url) || this.isStartPageUrl?.(tab.url);
        verifying = true;
        const probe = await invoke('Runtime.evaluate', {
          expression: controlled ? (controlledProbe ??= buildDocumentDeliveryProbe(fp)) : LIVE_PROBE_EXPRESSION,
          returnByValue: true, awaitPromise: true,
        }, 8000);
        if (staleRecovery()) continue;
        const live = probe?.result?.value ?? probe?.value ?? null;
        const exception = probe?.exceptionDetails || probe?.result?.exceptionDetails;
        const verified = evaluateFingerprintDelivery(profile, fp, exception ? { probeError: exception.text || 'Probe script failed' } : live, { strict: true });
        if (!verified.ok) {
          const error = new Error('指纹交付校验失败：' + verified.mismatches.map((m) => m.message).join('; '));
          error.code = 'FINGERPRINT_DELIVERY_FAILED';
          error.mismatches = verified.mismatches;
          throw error;
        }
        verifying = false;
        if (options.trackOn && verified.warnings.length) {
          options.trackOn.fingerprintWarnings = [...new Set([
            ...(options.trackOn.fingerprintWarnings || []), ...verified.warnings,
          ])];
        }
        await log('inject.tab-ok', {
          phase, profileId: profile.id, tabId: tab.id,
          url: sanitizeUrlForLog(tab.url).slice(0, 240), intended: summarizeFp(fp), live,
        });
        if (flat) {
          assertFlatTarget(tab.id, flat.sessionId);
          if (staleRecovery()) continue;
          const state = trackOn.fingerprintSessionStates?.get(flat.sessionId);
          if (state) {
            state.fingerprintHash = fpHash();
            state.verifyAfterCrash = false;
            state.recoveryTimeouts = 0;
          }
        } else {
          assertFallbackOwner(tab.id);
          confirmPageFingerprintConnection(policyOwner, tab.id, connection);
        }
        applied.add(tab.id);
        verifiedTabs += 1;
        // A recovered tab clears its watch-phase failure history.
        trackOn?.fpTabFailures?.delete(tab.id);
      } catch (error) {
        signal?.throwIfAborted();
        const replaced = () => flat
          ? (retired(flat) || (verifying && staleRecovery()) || (background && trackOn?.fingerprintRecoveries?.has(tab.id))
            || hasVerifiedReplacement(tab.id, flat.sessionId))
          : (error?.code === 'FINGERPRINT_FALLBACK_RETIRED' || hasAttachedOwner(tab.id));
        if (replaced()) {
          await log('inject.defer-tab', { phase, profileId: profile.id, tabId: tab.id, reason: 'auto-attach-owner' });
          continue;
        }
        await log('inject.tab-fail', {
          phase,
          profileId: profile.id,
          tabId: tab.id,
          url: sanitizeUrlForLog(tab.url).slice(0, 240),
          error: String(error.message || error),
        });
        // A closed target is harmless only when a fresh snapshot confirms its removal.
        // Timeouts, script exceptions and missing probes on live tabs remain failures.
        const liveTabs = await readTabs().catch(() => null);
        signal?.throwIfAborted();
        if (replaced()) continue;
        applied.delete(tab.id);
        if (liveTabs && !liveTabs.some((entry) => entry.id === tab.id)) {
          trackOn?.fpTabFailures?.delete(tab.id);
          continue;
        }
        // A named binding is idempotent for the surviving registration.
        // An installer evaluation with an unknown outcome is never retried.
        const retryBinding = recovering && binding && isCommandTimeout(error, 'Runtime.addBinding');
        if (retryBinding && staleRecovery()) continue;
        const probeTimeout = verifying && isCommandTimeout(error, 'Runtime.evaluate');
        const transientProbe = verifying && (error?.code === 'FINGERPRINT_DELIVERY_FAILED'
          || probeTimeout || NAVIGATED_DURING_PROBE.test(error?.message));
        if (background && (transientProbe || retryBinding) && trackOn) {
          const failures = trackOn.fpTabFailures || (trackOn.fpTabFailures = new Map());
          const count = (failures.get(tab.id) || 0) + 1;
          failures.set(tab.id, count);
          if (backgroundRecovery) {
            const state = flat.owner;
            state.recoveryTimeouts = retryBinding || probeTimeout ? (state.recoveryTimeouts || 0) + 1 : 0;
            if (state.recoveryTimeouts >= MAX_BACKGROUND_FAILURES) {
              const status = await isolateStalledPage(flat, liveTabs, state.recoveryTimeouts);
              if (status === 'superseded') return fp;
              if (status) continue;
            }
          }
          if (count < MAX_BACKGROUND_FAILURES) {
            await log('inject.tab-retry', { phase, profileId: profile.id, tabId: tab.id, attempt: count });
            continue;
          }
        }
        throw error;
      }
      // Only verified targets enter the applied set.
    }
    signal?.throwIfAborted();
    if (startup && !verifiedTabs) throw new Error('No startup page remained available for fingerprint verification');
    // Drop closed targets so Set does not grow forever
    pruneAppliedTargets();
    if (options.trackOn) {
      options.trackOn.fpAppliedTargets = applied;
      options.trackOn.fpAppliedHash = fpHash();
      options.trackOn.fingerprint = fp;
    }
    await log('inject.end', { phase, profileId: profile.id, applied: applied.size, port });
    signal?.throwIfAborted();
    return fp;
  },
};
