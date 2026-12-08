'use strict';

/**
 * runtime-settings mixin for BrowserEngine (prototype-assigned by engine.js).
 * Extracted verbatim from engine.js during the decomposition; see the class
 * body in engine.js for the remaining methods and engine/start.js for the
 * startup routine that drives these.
 */

const cdp = require('../cdp');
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
    const trackOn = options.trackOn;
    const pending = new Set();
    if (watch) for (const state of trackOn?.fingerprintSessionStates?.values() || []) {
      if (!state.ready && isActiveFingerprintSession(trackOn, state)) pending.add(state.targetId);
    }
    const tabs = observedTabs.filter(tab => !pending.has(tab.id));
    // A session can finish attaching while the sweep awaits a page socket.
    // Recheck the live owner only on the direct fallback path.
    function hasAttachedOwner(targetId) {
      if (!watch) return false;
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
      for (const id of applied) {
        if (!liveIds.has(id)) applied.delete(id);
      }
    }
    // Only a recorded hash may invalidate the cache: callers that never tracked one keep the
    // previous behaviour, while a real config change forces every live tab to be re-applied.
    const configChanged = Boolean(options.appliedFingerprintHash)
      && options.appliedFingerprintHash !== fpHash();
    if (configChanged) applied.clear();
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
    closePageFingerprintConnections(policyOwner, liveTargetIds());
    const sessions = options.trackOn?.fingerprintTargetSessions || new Map();
    const flatConnection = trackOn?.workerFingerprintConnection;
    const ownsFlatTarget = (targetId, sessionId) => Boolean(flatConnection && !flatConnection.closed
      && !trackOn.stopping && !trackOn.cleanedUp && trackOn.workerFingerprintConnection === flatConnection
      && trackOn.fingerprintTargetSessions?.get(sessionId)?.targetId === targetId);
    function assertFlatTarget(targetId, sessionId) {
      signal?.throwIfAborted();
      if (!ownsFlatTarget(targetId, sessionId)) {
        throw Object.assign(new Error('Fingerprint target session was closed'), { code: 'FINGERPRINT_TARGET_CLOSED' });
      }
    }
    async function invokeFlat(targetId, sessionId, method, params, timeout) {
      assertFlatTarget(targetId, sessionId);
      const result = await flatConnection.command(method, params, { sessionId, timeout, signal });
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
    const sessionTargets = new Map([...sessions].map(([sessionId, target]) => [target.targetId, { ...target, sessionId }]));
    const policyIds = new Set(tabs.map((tab) => tab.id));
    for (const id of sessionTargets.keys()) policyIds.add(id);
    pruneRuntimePolicyPages(policyOwner, policyIds);
    const policyTargets = new Map(tabs.map((tab) => [tab.id, { targetType: 'page', tab }]));
    for (const [id, target] of sessionTargets) {
      policyTargets.set(id, { targetType: target.type, sessionId: target.sessionId, tab: policyTargets.get(id)?.tab });
    }
    const settings = compileTargetRuntimePolicy(policyProfile);
    let closedTabs;
    for (const [targetId, target] of policyTargets) {
      signal?.throwIfAborted();
      if (!target.sessionId && hasAttachedOwner(targetId)) continue;
      try {
        const update = applyTargetRuntimePolicy({ owner: policyOwner, targetId, settings, targetType: target.targetType,
          registrationOwner: target.sessionId ? flatConnection : pageFingerprintRegistration(policyOwner, target.tab),
          registrationScope: target.sessionId || '',
          invoke: target.sessionId
            ? (method, params) => invokeFlat(targetId, target.sessionId, method, params, 5000)
            : async (method, params) => invokePage(targetId, await openFallback(target.tab), method, params),
        });
        // Settled policy has no command in flight and needs no abort listener.
        if (update) await waitForLaunchProbe(update, signal);
      } catch (error) {
        signal?.throwIfAborted();
        const changedOwner = () => target.sessionId ? !ownsFlatTarget(targetId, target.sessionId) : hasAttachedOwner(targetId);
        if (error?.code === 'FINGERPRINT_FALLBACK_RETIRED' || changedOwner()) continue;
        const current = target.tab ? await readTabs().catch(() => null) : null;
        signal?.throwIfAborted();
        if (changedOwner()) continue;
        if (current && !current.some((tab) => tab.id === targetId)) {
          // Do not open or verify a target again from the older tab listing.
          (closedTabs ||= new Set()).add(targetId);
          applied.delete(targetId);
          closePageFingerprintConnection(policyOwner, targetId);
          continue;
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
    if (!force && !options.verifyApplied && tabs.every((tab) => closedTabs?.has(tab.id) || applied.has(tab.id))) {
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
      if (closedTabs?.has(tab.id)) continue;
      const flat = sessionTargets.get(tab.id);
      if (!flat && hasAttachedOwner(tab.id)) continue;
      if (!force && !options.verifyApplied && applied.has(tab.id)) {
        await log('inject.skip-tab', { phase, profileId: profile.id, tabId: tab.id, url: tab.url, reason: 'already-applied' });
        continue;
      }
      try {
        const connection = flat ? flatConnection : await openFallback(tab);
        const invoke = (method, params, timeout = 8000) => flat
          ? invokeFlat(tab.id, flat.sessionId, method, params, timeout)
          : invokePage(tab.id, connection, method, params, timeout);
        const fontBlobBridge = fp?.fontBlobBridge || options?.trackOn?.fontBlobBridge || options?.trackOn?.fingerprint?.fontBlobBridge;
        if (fontBlobBridge?.channelName && tab.webSocketDebuggerUrl) {
          if (options?.trackOn) { options.trackOn.fontBlobBridge = fontBlobBridge; options.trackOn.fingerprint = fp; }
          await ensureFontBlobBridgeBinding(invoke, fontBlobBridge);
        }
        if (force || !applied.has(tab.id)) await waitForLaunchProbe(applyFingerprintToTab(invoke, null, fp, enriched, {
          applyKey: `target:${tab.id}`,
          registrationOwner: connection,
          registrationScope: flat?.sessionId || '',
          livePatchDocument: isEphemeralDocumentUrl(tab.url),
        }), signal);
        // Website code can legitimately replace the function used by the
        // installation check. Verify live values there, and require the
        // installation check on documents owned by the browser or workspace.
        const controlled = isEphemeralDocumentUrl(tab.url) || this.isStartPageUrl?.(tab.url);
        const probe = await invoke('Runtime.evaluate', {
          expression: controlled ? (controlledProbe ??= buildDocumentDeliveryProbe(fp)) : LIVE_PROBE_EXPRESSION,
          returnByValue: true, awaitPromise: true,
        }, 8000);
        const live = probe?.result?.value ?? probe?.value ?? null;
        const exception = probe?.exceptionDetails || probe?.result?.exceptionDetails;
        const verified = evaluateFingerprintDelivery(profile, fp, exception ? { probeError: exception.text || 'Probe script failed' } : live, { strict: true });
        if (!verified.ok) {
          const error = new Error('指纹交付校验失败：' + verified.mismatches.map((m) => m.message).join('; '));
          error.code = 'FINGERPRINT_DELIVERY_FAILED';
          error.mismatches = verified.mismatches;
          throw error;
        }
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
          const state = trackOn.fingerprintSessionStates?.get(flat.sessionId);
          if (state) state.fingerprintHash = fpHash();
        } else {
          assertFallbackOwner(tab.id);
          confirmPageFingerprintConnection(policyOwner, tab.id, connection);
        }
        applied.add(tab.id);
        verifiedTabs += 1;
        // A recovered tab clears its watch-phase failure history.
        if (watch && trackOn?.fpTabFailures?.has(tab.id)) trackOn.fpTabFailures.delete(tab.id);
      } catch (error) {
        signal?.throwIfAborted();
        const replaced = () => flat ? hasVerifiedReplacement(tab.id, flat.sessionId)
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
        // Watch-phase tolerance: a transient timeout or probe exception on one live
        // tab (long task blocking the 8s evaluate, a site replacing the probe
        // surface) must not take the whole environment down on its first occurrence.
        // The tab is retried on the next sweep and the failure only escalates after
        // consecutive sweeps - startup phases and explicit verification passes
        // (verifyApplied) keep the immediate fail-closed throw.
        // Tolerable is only the *verification* class: a CDP timeout
        // (connection.command deadline) or a delivery-verification failure
        // (probe ran, values mismatched / surface replaced). Transport-level
        // errors - the command itself rejecting, a dropped socket, a broken
        // session - mean delivery cannot run at all and stay fail-closed:
        // swallowing them would silently leave a tab un-fingerprinted while
        // reporting the environment as healthy (reinject-guard contract).
        const transientDeliveryFailure = error?.code === 'FINGERPRINT_DELIVERY_FAILED'
          || /^CDP timeout:/.test(String(error?.message || ''));
        if (watch && !options.verifyApplied && transientDeliveryFailure && trackOn) {
          const failures = trackOn.fpTabFailures || (trackOn.fpTabFailures = new Map());
          const count = (failures.get(tab.id) || 0) + 1;
          failures.set(tab.id, count);
          if (count < 3) {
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
