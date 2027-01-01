'use strict';

/**
 * Fingerprint injection mixin for BrowserEngine (prototype-assigned by
 * engine.js): service-worker/worker-realm injection, per-session page attach
 * injection (before target resume), startup delivery verification, start-page
 * fingerprint verification, and network-driven fingerprint patches. The two helpers
 * shared with engine.js's applyRuntimeSettings — fingerprintConfigHash and
 * isEphemeralDocumentUrl — are re-exported here and imported back by engine.js.
 */

const cdp = require('../cdp');
const { setTimeout: delay, setImmediate: nextTurn } = require('node:timers/promises');
const { createCssFontResponseRewriter } = require('../automation/css-font-response-rewrite');
const { ImageSizeFilter } = require('../automation/image-size-filter');
const { applyFingerprintToTab, buildFingerprint, buildWorkerInjectionScript, forgetFingerprintOwner, forgetFingerprintTarget } = require('../automation/fingerprint');
const { fpLog } = require('../automation/fingerprint-debug-log');
const { buildDocumentDeliveryProbe } = require('../automation/fingerprint/delivery-probe');
const { deriveFontPlaceholder } = require('../automation/font-placeholder');
const { fingerprintForNativeKernelInject } = require('../automation/kernel-init-sync');
const { resolveProfileLanguage, resolveProfileTimezone } = require('../automation/locale-from-country');
const { runtimePolicyProfile, applyTargetRuntimePolicy, forgetTargetRuntimePolicy } = require('./runtime-policy');
const { getPlatformFontPayload } = require('../automation/query-local-font-blob-gate');
const { RequestHeaderRewriter, evaluateFingerprintDelivery } = require('../automation/request-header-rewriter');
const { WorkerScriptPrefixer, TRANSIENT_ERRORS: TRANSIENT_PREFIX_ERRORS } = require('../automation/worker-script-prefixer');
const crypto = require('crypto');
const { ServiceWorkerScriptGate } = require('../automation/service-worker-script-gate');
const { OpenerlessPageGate } = require('../automation/openerless-page-gate');
const { closePageFingerprintConnection } = require('./fingerprint-transport');
const { isCommandTimeout } = require('../network/cdp-connection');
const { BoundedWorkQueue } = require('../network/bounded-work-queue');
const { FingerprintSession, isActiveFingerprintSession, SessionLocales } = require('./fingerprint-session');
const { navigateStartupDocument, observeSessionTab, rememberSessionTabs } = require('./startup-session');
const { waitForLaunchProbe } = require('./launch-preparation');
const { applyNetworkConditions, applyNavigationNetworkConditions } = require('./network-conditions');
const { hostScreenSummary } = require('./launch-display');
const { readKernelVersion } = require('./launch-profile');
const { profileWriteGuard } = require('./profile-write-guard');
const INITIAL_TARGET_IDLE_MS = 8000;
const TARGET_DETACH_BATCH_MS = 25;
const TARGET_DETACH_GRACE_MS = 250;
const RESUME_RETRY_MS = 2500;
const pageLikeTypes = new Set(['page', 'iframe', 'popup', 'webview']);
const workerTypes = new Set(['worker', 'shared_worker', 'service_worker']);
const internalUrl = /^(chrome|chrome-untrusted|chrome-extension|chrome-search|edge|edge-untrusted|edge-extension|devtools):/i;
const browserUiUrl = /^(?:chrome(?:-untrusted|-search)?|edge(?:-untrusted)?):/i;
const WORKER_SCRIPT_RESPONSE_PATTERNS = Object.freeze([
  // Chrome 143+ worker, shared worker, service worker scripts and module worker imports
  // all arrive with resourceType "Other"; regular <script> tags arrive as "Script"
  // and would otherwise trigger unnecessary Response pauses only to be skipped.
  { urlPattern: '*', requestStage: 'Response', resourceType: 'Other' },
]);

function hasSetCookieHeader(headers) {
  if (!headers) return false;
  for (const name in headers) {
    if (name.toLowerCase() === 'set-cookie') return true;
  }
  return false;
}

async function applyWorkerNetworkOverride(runCommand, sessionId, requestHeaderRewriter) {
  await runCommand('Network.enable', {}, { sessionId, timeout: 3000 });
  const workerUa = requestHeaderRewriter.enabled ? requestHeaderRewriter.persona : null;
  if (workerUa) {
    await runCommand('Network.setUserAgentOverride', {
      userAgent: workerUa.userAgent,
      ...(requestHeaderRewriter.nativeAcceptLanguageConfigured ? {} : { acceptLanguage: workerUa.acceptLanguage }),
      platform: workerUa.platformNav || workerUa.platform,
      ...(requestHeaderRewriter.supportsClientHints ? { userAgentMetadata: workerUa.metadata } : {}),
    }, { sessionId, timeout: 3000 });
  }
}

async function ensureFontBlobBridgeBinding(invoke, fontBlobBridge) {
  if (!fontBlobBridge?.channelName) return;
  try {
    await invoke('Runtime.addBinding', { name: fontBlobBridge.channelName });
  } catch (error) {
    if (!/already (exists|registered|bound)/i.test(error?.message || '')) throw error;
  }
}

// Stable identity of the document-start config. Two inject payloads built from the same
// fingerprint serialise identically, so this is what decides whether a live tab still matches
// what the runtime intends to apply.
const fingerprintConfigHash = (fp) => {
  try {
    return crypto.createHash('sha1').update(JSON.stringify(fp || {})).digest('hex').slice(0, 16);
  } catch (_) {
    return '';
  }
};

/**
 * Documents that will be replaced by a real navigation before any page content runs
 * (the initial about:blank tab at startup). The fingerprint evaluated into them does
 * not need the multi-megabyte font payload: the document-start registration covers
 * every later navigation with the full source.
 */
function isEphemeralDocumentUrl(url) {
  const text = String(url || '').trim().toLowerCase();
  return text === '' || text === 'about:blank';
}

module.exports = {
  async startWorkerFingerprintInjection(item, fingerprint, { signal } = {}) {
    signal?.throwIfAborted();
    // Every worker handler captures this connection's own fingerprint. Concurrent
    // profile launches must never share a process-global "latest" identity.
    const source = buildWorkerInjectionScript(fingerprint);
    if (fingerprint?.fontBlobBridge && !item.fontBlobBridge) {
      item.fontBlobBridge = fingerprint.fontBlobBridge;
    }
    // Chromium 143+ gate (see the worker branch in onAttached): worker-session
    // Runtime.evaluate of the real source deadlocks intermittently, so delivery goes
    // through script-response prefixing. Decided here, before any target attaches, so
    // the browser-level Fetch arm below and every page worker branch see the flag.
    const kernelMajor = Number(String(item.kernelVersion || fingerprint?.kernelVersion || '').split('.')[0]) || 0;
    item.workerScriptPrefixDelivery = kernelMajor >= 143;
    const browserWs = item.cdpConnection?.webSocketUrl ?? await cdp.browserSocket(item.port, { signal });
    signal?.throwIfAborted();
    // Response rewriting runs below the parser, before static HTML/CSS is turned into a
    // stylesheet or sandboxed srcdoc iframe. It complements document hooks, which only see dynamic writes.
    // Keep Fetch interception gated on fontsEnabled so fontListMode="real" preserves incremental HTML streaming.
    const fontsEnabled = Boolean(fingerprint?.fonts && Array.isArray(fingerprint.fonts.list));
    const rewriteSkips = new Map([
      ['skip-rewrite-budget', 'rewrite.budget-exceeded'],
      ['skip-rewrite-queue', 'rewrite.queue-saturated'],
      ['skip-body-timeout', 'rewrite.body-timeout'],
      ['skip-protected-body', 'rewrite.protected-body'],
      ['skip-body-encoding', 'rewrite.unsupported-encoding'],
    ]);
    const fontResponseRewriter = createCssFontResponseRewriter({
      enabled: fontsEnabled,
      fontsEnabled,
      personaFonts: fingerprint?.fonts?.list || [],
      fingerprint,
      sandboxConfig: fingerprint && typeof fingerprint === 'object' ? fingerprint : null,
      blockedFont: deriveFontPlaceholder(fingerprint),
      logger: (details) => {
        const reason = rewriteSkips.get(details?.type);
        if (reason) {
          // Report each cause once per browser, without storing page URLs.
          rewriteSkips.delete(details.type);
          void fpLog(reason, { profileId: item.profile.id, resourceType: details.resourceType });
          const warning = '部分页面或样式表保留了原始响应，静态字体保护可能不完整';
          item.fingerprintWarnings ||= [];
          if (!item.fingerprintWarnings.includes(warning)) item.fingerprintWarnings.push(warning);
        }
        if (['handle-error', 'enable-error', 'fulfill-error', 'continue-error'].includes(details?.type)) {
          const errMsg = String(details?.error || '');
          if (/Can only get response body|No resource with given identifier/i.test(errMsg)) {
            return;
          }
          console.warn('[OpenBrowser] css font response rewriter error:', details?.error || details);
          item.cssFontResponseRewriteError = String(details.error || 'response rewrite error');
        }
      },
    });
    item.cssFontResponseRewriter = fontResponseRewriter;
    const imageError=error=>{if(!item.stopping&&!item.cleanedUp)this.emit({type:'image-size-filter-error',id:item.profile?.id,message:error.message,channel:'local:error',payload:'图片过滤失败：'+error.message});};
    const imageSizeFilter=new ImageSizeFilter({limit:item.profile?.advanced?.imageMaxBytes||0,onError:imageError});
    item.imageSizeFilter=imageSizeFilter;
    // Chromium 157+ worker delivery: page-level Fetch prefixing of worker scripts.
    // Created up front with the full source; only consulted when the runtime probe
    // marks the browser as requiring prefix delivery (item.workerScriptPrefixDelivery).
    const workerScriptPrefixer = new WorkerScriptPrefixer({
      source,
      logger: (details) => this.emit({ type: details?.type, id: item.profile?.id, url: details?.url }),
    });
    item.workerScriptPrefixer = workerScriptPrefixer;
    const requestHeaderRewriter = new RequestHeaderRewriter({
      profile: item.profile,
      fingerprint,
      getPolicyProfile: () => runtimePolicyProfile(item.profile, this.profiles?.get?.(item.profile.id)),
      isInternalRequest: (url) => Boolean(this.startPageServer?.server && this.startPageServer.isStartPageUrl?.(url)),
      onFatalError: (error) => {
        if (!isActive(connection)) return;
        item.requestHeaderRewriteError = error.message;
        this.emit({ type: 'fingerprint-injection-failed', id: item.profile.id, stage: 'request-headers', message: error.message });
        this.handleBrowserGone(item.profile.id, item, 'request-header-rewrite-failed', {
          expected: false, error: error.message, kill: true, waitForExit: true,
        }).catch((cleanupError) => this.emit({ type: 'sync-error', id: item.profile.id, message: cleanupError.message }));
      },
      logger: (details) => {
        if (details?.type === 'request-rewrite-error') {
          item.requestHeaderRewriteError = details.error;
        }
      },
    });
    item.requestHeaderRewriter = requestHeaderRewriter;
    const locales = new SessionLocales(error => {
      const warning = '部分页面的区域格式恢复失败，日期或数字可能使用浏览器默认格式';
      item.fingerprintWarnings ||= [];
      if (item.fingerprintWarnings.includes(warning)) return;
      item.fingerprintWarnings.push(warning);
      return this.emit({ type: 'fingerprint-locale-warning', id: item.profile.id, message: error.message });
    });
    // One owner for DedicatedWorker, SharedWorker and ServiceWorker delivery.
    // A document preload can be several MiB. Keep a burst of paused tabs
    // from serializing all of them and starting all install timers at once.
    const pageInstalls = new BoundedWorkQueue({ concurrency: 4, maxQueued: 256, waitMs: 30000 });
    // Share at most one encoded source while paused pages overlap. Nothing
    // is retained by an idle profile, including after cancellation in the queue.
    const preloadCache = new Map();
    const runPageInstall = async (state, install) => {
      if (pageInstalls.active) state.preloadCache = preloadCache;
      if (pageInstalls.active >= pageInstalls.concurrency) locales.frameQueued(state);
      try {
        await pageInstalls.run(state.controller.signal, install);
      } finally {
        state.preloadCache = null;
        if (!pageInstalls.active) preloadCache.clear();
      }
    };
    const targetSetup = new Map();
    const sessionStates = new Map();
    const openerlessTargets = new Map();
    // The watch fallback must not compete with this paused-target owner.
    // This live map is cleared by cancellation/detach and never marks a
    // pending document as delivered.
    item.fingerprintSessionStates = sessionStates;
    const report = (error, targetInfo = {}, stage) => {
      const targetType = targetInfo.type || '';
      const worker = workerTypes.has(targetType);
      stage ||= worker ? 'worker-inject' : pageLikeTypes.has(targetType) ? targetType + '-inject' : 'target-inject';
      if (worker) {
        item.workerFingerprintError = error.message;
        this.emit({
          type: 'worker-fingerprint-injection-failed',
          id: item.profile.id, targetType, message: error.message,
        });
      }
      this.emit({
        type: 'fingerprint-injection-failed',
        id: item.profile?.id, targetType, stage,
        operation: error.method || stage,
        ...(error.setupTimeout && { setupTimeout: error.setupTimeout }),
        message: error.message,
      });
    };

    // Tracking for initial pre-existing target attach and fetch enablement barrier
    const workerSessionToTargetId = new Map();
    const policySessions = new Map();
    item.fingerprintTargetSessions = policySessions;
    const pendingInitialTargets = new Set();
    const initialProgress = new Map();
    const completedInitialTargets = new Set();
    // A discovery reply can describe a target destroyed while the request was in flight.
    let destroyedDuringDiscovery = new Set();
    let barrierResolve;
    let barrierReject;
    let barrierSettled = false;
    let barrierTimer = null;

    const barrierPromise = new Promise((resolve, reject) => {
      barrierResolve = resolve;
      barrierReject = reject;
    });

    barrierPromise.catch(() => {}); // observed again by the startup await below

    const settleBarrier = (err) => {
      if (barrierSettled) return;
      barrierSettled = true;
      initialProgress.clear();
      if (barrierTimer) {
        clearTimeout(barrierTimer);
        barrierTimer = null;
      }
      if (err) {
        barrierReject(err);
      } else {
        barrierResolve();
      }
    };

    const replacementFor = (state) => {
      for (const other of sessionStates.values()) {
        if (other !== state && other.targetId === state.targetId && !other.reason) return true;
      }
      return false;
    };
    const ownsConnection = (connection) => item.workerFingerprintConnection === connection;
    const isActive = (connection) => ownsConnection(connection)
      && !connection.closed && !item.stopping && !item.cleanedUp;
    // Watch must defer to recovery from detach through the last attach reply.
    const pendingDetachChecks = new Map();
    item.fingerprintRecoveries = pendingDetachChecks;
    const cancelDetachCheck = targetId => {
      const controller = pendingDetachChecks.get(targetId);
      pendingDetachChecks.delete(targetId);
      controller?.abort();
    };
    const cancelAll = (connection) => {
      preloadCache.clear();
      for (const controller of pendingDetachChecks.values()) controller.abort();
      pendingDetachChecks.clear();
      for (const state of sessionStates.values()) state.cancel('closed');
      sessionStates.clear();
      workerSessionToTargetId.clear();
      targetSetup.clear();
      if (ownsConnection(connection)) {
        item.fpAppliedTargets?.clear();
        item.attachedWorkerTargets?.clear();
        item.networkConditionsSessions?.clear();
      }
    };
    const cleanupRequests = (sessionId, stillAttached = false) => {
      requestHeaderRewriter.cleanupSession(sessionId);
      workerScriptPrefixer.cleanupSession(sessionId);
      fontResponseRewriter.cleanupSession(sessionId);
      imageSizeFilter.cleanupSession(sessionId, { stillAttached });
    };
    const releaseSession = (sessionId, reason) => {
      const state = sessionStates.get(sessionId);
      if (state) {
        // A crash or deadline can have aborted setup in the same turn.
        // Keep that original error, but honor any subsequent ownership loss.
        state.releaseReason = reason;
        state.cancel(reason);
      }
      sessionStates.delete(sessionId);
      policySessions.delete(sessionId);
      workerSessionToTargetId.delete(sessionId);
      targetSetup.delete(sessionId);
      item.networkConditionsSessions?.delete(sessionId);
      cleanupRequests(sessionId);
      return state;
    };
    const readTargets = async (connection, signal) => {
      try {
        // A failed confirmation read must not retire the shared CDP transport.
        const snapshot = await connection.command('Target.getTargets', {}, { timeout: 3000, signal, trackTimeouts: false });
        if (!Array.isArray(snapshot?.targetInfos)) return null;
        return new Map(snapshot.targetInfos.map(target => [target.targetId || target.id, target]));
      } catch (_) { return null; }
    };
    const targetNeedsSession = (snapshot, state) => {
      if (!snapshot) return true;
      const target = snapshot.get(state.targetId);
      if (!target) return false;
      // Stopped/idle service workers remain listed by Target.getTargets with attached=false
      // after Chromium terminates their execution context; waitForDebuggerOnStart re-attaches them if woken.
      if (target.type === 'service_worker' && target.attached === false) return false;
      if (target.type && target.type !== 'page' && internalUrl.test(target.url || '')) return false;
      // New-tab UI frames can attach with an empty URL and still be listed
      // briefly after detach. Use the current browser-reported URL.
      return !(state.targetType === 'iframe' && target.type === 'iframe' && browserUiUrl.test(target.url));
    };
    let queuedDetachRead;
    const readDetachedTargets = (connection, signal, firstRead) => {
      signal.throwIfAborted();
      if (!queuedDetachRead || queuedDetachRead.controller.signal.aborted) {
        const controller = new AbortController();
        const batch = { controller, consumers: 0 };
        queuedDetachRead = batch;
        // Chromium can deliver destruction several poll cycles after detach.
        // Batch initial checks briefly, without delaying the two confirmations.
        // No consumer can join a snapshot once its command has been sent.
        const options = { signal: controller.signal };
        const dispatch = firstRead ? delay(TARGET_DETACH_BATCH_MS, undefined, options) : nextTurn(undefined, options);
        batch.promise = dispatch.then(() => {
          if (queuedDetachRead === batch) queuedDetachRead = null;
          return !controller.signal.aborted && isActive(connection) ? readTargets(connection, controller.signal) : null;
        }, () => null);
      }
      const batch = queuedDetachRead;
      batch.consumers++;
      return waitForLaunchProbe(batch.promise, signal).finally(() => {
        if (--batch.consumers !== 0) return;
        if (queuedDetachRead === batch) queuedDetachRead = null;
        batch.controller.abort();
      });
    };
    const confirmDetachedTargetNeedsSession = async (state, connection, recover) => {
      if (!isActive(connection) || replacementFor(state)) return false;
      const { targetId } = state;
      cancelDetachCheck(targetId);
      const controller = new AbortController();
      pendingDetachChecks.set(targetId, controller);
      const lifecycleSignal = item.watchController?.signal ?? signal;
      const checkSignal = lifecycleSignal ? AbortSignal.any([controller.signal, lifecycleSignal]) : controller.signal;
      const obsolete = () => checkSignal.aborted || !isActive(connection) || replacementFor(state);
      const needsSession = async firstRead => targetNeedsSession(await readDetachedTargets(connection, checkSignal, firstRead), state);
      try {
        const needed = await needsSession(true);
        if (obsolete() || !needed) return false;
        // Renderer teardown can send the detach before the browser removes
        // the target from discovery, even across consecutive snapshots.
        const confirmed = await needsSession();
        if (obsolete() || !confirmed) return false;
        // A top-level authorization tab can also detach before Chromium
        // closes it. Allow teardown or replacement to finish before stopping
        // an environment that may still have other healthy tabs.
        await delay(TARGET_DETACH_GRACE_MS, undefined, { signal: checkSignal });
        if (obsolete()) return false;
        const remaining = await needsSession();
        if (obsolete() || !remaining) return false;
        if (recover) await recover(checkSignal, obsolete);
        return true;
      } catch (error) {
        if (checkSignal.aborted) return false;
        throw error;
      } finally {
        if (pendingDetachChecks.get(targetId) === controller) pendingDetachChecks.delete(targetId);
      }
    };
    const confirmLostReadySession = (state, connection) => confirmDetachedTargetNeedsSession(
      state, connection, async (signal, obsolete) => {
        const { targetId } = state;
        let reattached;
        try {
          reattached = await connection.command('Target.attachToTarget', {
            targetId, flatten: true,
          }, { timeout: 3000, trackTimeouts: false, signal });
        } catch (error) {
          if (obsolete() || /no target with given id|target closed/i.test(error.message)) return;
          // A refused attach alone does not establish that the target closed.
          const snapshot = await readTargets(connection, signal);
          if (obsolete() || !targetNeedsSession(snapshot, state)) return;
        }
        if (obsolete()) return;
        if (reattached?.sessionId) {
          const { sessionId } = reattached;
          if (targetSetup.has(sessionId)) return;
          const snapshot = await readTargets(connection, signal);
          if (obsolete() || !targetNeedsSession(snapshot, state) || targetSetup.has(sessionId)) return;
          // A real attach event normally arrives before the command reply.
          // Only synthesize it for a target confirmed to still exist.
          const targetInfo = snapshot?.get(targetId);
          if (targetInfo) {
            await onAttached({
              method: 'Target.attachedToTarget',
              params: { sessionId, targetInfo, waitingForDebugger: false },
            }, connection);
            return;
          }
        }
        if (obsolete()) return;
        await this.handleBrowserGone(item.profile.id, item, 'fingerprint-session-detached', {
          expected: false, error: 'A live target lost its verified fingerprint session', kill: true, waitForExit: true,
        });
      },
    );

    const onRendererCrash = state => {
      if (!state?.rendererCrashed()) return;
      cleanupRequests(state.sessionId, true);
      item.fpAppliedTargets?.delete(state.targetId);
      item.fpTabFailures?.delete(state.targetId);
      this.emit({ type: 'fingerprint-renderer-crashed', id: item.profile.id, targetId: state.targetId });
    };
    const onAttached = (event, connection) => {
      if (!isActive(connection)) return;
      // A crashed renderer may remain listed as a page with its original
      // session. Both domains report the same crash on recent Chromium builds.
      if (event?.method === 'Inspector.targetCrashed') {
        onRendererCrash(sessionStates.get(event.sessionId));
        return;
      }
      if (event?.method === 'Target.targetCrashed') {
        const id = event.params?.targetId;
        if (id) for (const state of sessionStates.values()) {
          if (state.targetId === id) onRendererCrash(state);
        }
        return;
      }
      if (event?.method === 'Inspector.targetReloadedAfterCrash' || event?.method === 'Page.frameNavigated') {
        const state = sessionStates.get(event.sessionId);
        if (state && (event.method === 'Inspector.targetReloadedAfterCrash' || event.params?.frame?.id === state.targetId)) {
          state.rendererReloaded(event.params?.frame?.loaderId);
        }
      }
      if (event?.method === 'Target.targetCreated' || event?.method === 'Target.targetInfoChanged') {
        if (event.method === 'Target.targetCreated') workerScriptPrefixer.targetCreated(event.params?.targetInfo);
        observeSessionTab(item, event.params?.targetInfo);
        return;
      }
      if (event?.method?.startsWith('Runtime.executionContext')) {
        sessionStates.get(event.sessionId)?.openerlessPageGate?.observeContext(event);
      }
      if (event?.method === 'Debugger.scriptParsed') {
        sessionStates.get(event.sessionId)?.serviceWorkerGate?.recordScript(event.params || {});
        return;
      }
      if (event?.method === 'Debugger.paused') {
        const state = sessionStates.get(event.sessionId);
        const gate = state?.serviceWorkerGate || state?.openerlessPageGate;
        if (gate) return gate.handlePaused(event.params || {});
      }
      // Font payload lazy-load host bridge (consumer side)
      if (event?.method === 'Runtime.bindingCalled') {
        const bridge = item?.fontBlobBridge || item?.fingerprint?.fontBlobBridge || fingerprint?.fontBlobBridge;
        if (bridge?.channelName && event.params?.name === bridge.channelName) {
          const owner = sessionStates.get(event.sessionId);
          if (event.sessionId && !owner) return;
          (async () => {
            try {
              let parsed = null;
              try {
                parsed = JSON.parse(event.params?.payload || '{}');
              } catch (_) {
                return;
              }
              const { action, platform, token, wanted } = parsed || {};
              const validTokens = new Set([
                bridge?.token,
                item?.fontBlobBridge?.token,
                item?.fingerprint?.fontBlobBridge?.token,
                fingerprint?.fontBlobBridge?.token,
              ].filter(Boolean));
              const isTokenValid = Boolean(token && (
                validTokens.has(token) ||
                (bridge?.channelName && bridge.channelName.startsWith('_') && token.startsWith(bridge.channelName.slice(1))) ||
                (event.params?.name && event.params.name.startsWith('_') && token.startsWith(event.params.name.slice(1)))
              ));
              // 安全校验：action 必须是 getFontBytes 且 token 必须有效
              if (action !== 'getFontBytes' || !isTokenValid) {
                return;
              }
              const targetPlatform = platform || bridge.platform || 'windows';
              const targetWanted = wanted || bridge.wanted || undefined;
              const payload = getPlatformFontPayload(targetPlatform, { wanted: targetWanted });
              const expr = `try {
                const targetFn = (typeof FontData !== 'undefined' && FontData?.prototype?.blob)
                  ? FontData.prototype.blob
                  : Function.prototype.toString;
                Function.prototype.toString.call(targetFn, ${JSON.stringify(token)}, 'provideBytes', ${JSON.stringify(payload)});
              } catch (_) {}`;
              const evaluate = params => owner
                ? owner.command('Runtime.evaluate', params, { timeout: 8000 })
                : connection.command('Runtime.evaluate', params, { timeout: 8000 });
              const params = { expression: expr, awaitPromise: false, returnByValue: false };
              const contextId = event.params?.executionContextId;
              if (contextId == null) await evaluate(params);
              else {
                try { await evaluate({ ...params, contextId }); }
                catch (_) {
                  if (!owner?.reason && isActive(connection)) await evaluate(params);
                }
              }
            } catch (_) {}
          })();
          return;
        }
      }
      if (!item.stopping && event?.method === 'Network.responseReceivedExtraInfo'
          && hasSetCookieHeader(event.params?.headers)) {
        this.scheduleCookieChangeCapture?.(item);
      }
      if (imageSizeFilter.enabled && event) imageSizeFilter.observe(event);
      // A removed frame can end a load before its Fetch acknowledgement.
      // Retire the pending command now so it cannot expire on a live socket.
      if (event?.method === 'Network.loadingFailed') {
        requestHeaderRewriter.cleanupFailedRequest(event);
        fontResponseRewriter.cleanupFailedRequest(event);
        imageSizeFilter.cleanupFailedRequest(event);
        workerScriptPrefixer.cleanupFailedRequest(event);
        return;
      }
      // Fetch.requestPaused at Request stage (responseStatusCode == null) is handled by
      // requestHeaderRewriter to guarantee that main-frame navigations, subresources, and workers
      // carry persona User-Agent, Client Hints (sec-ch-ua*), and Accept-Language without host leaks.
      if (event?.method === 'Fetch.requestPaused' && event.params?.requestId && event.params?.responseStatusCode == null && event.params?.responseErrorReason == null) {
        // Chromium 143+ workers: worker script responses get the injection source
        // prefixed at the response stage (see workerScriptPrefixer). The request
        // stage still flows through requestHeaderRewriter so persona UA and
        // Client Hints headers apply; the prefixer only records the request id.
        if (item.workerScriptPrefixDelivery && String(event.params.resourceType || '') === 'Other') {
          // Chrome 143+ worker, shared worker, service worker scripts and module worker
          // imports arrive with resourceType "Other". The prefixer ignores
          // image requests and passes non-JS responses through without a read.
          try { workerScriptPrefixer.track(event); } catch (_) {}
        }
        const interceptResponse = !event.sessionId && openerlessTargets.has(event.params.frameId)
          && ((fontResponseRewriter.enabled && ['Document', 'Stylesheet'].includes(event.params.resourceType))
            || (imageSizeFilter.enabled && event.params.resourceType === 'Image'));
        try { requestHeaderRewriter.handleEvent(event, connection, { interceptResponse }); } catch (_) {}
        return;
      }

      // Response-stage pause of a tracked worker script: fulfill with the injected prefix.
      if (event?.method === 'Fetch.requestPaused' && event.params?.requestId
        && (event.params?.responseStatusCode != null || event.params?.responseErrorReason != null)
        && item.workerScriptPrefixDelivery && workerScriptPrefixer?.hasTracked(event)) {
        workerScriptPrefixer.handlePaused(event, connection).catch((error) => {
          if (!isActive(connection)) return;
          if (!TRANSIENT_PREFIX_ERRORS.test(String(error?.message))) report(error, { type: 'worker' }, 'worker-response');
          if (error.fatal) this.handleBrowserGone(item.profile.id, item, 'worker-response-failed', {
            expected: false, error: error.message, kill: true, waitForExit: true,
          }).catch(() => {});
        });
        return;
      }

      if(imageSizeFilter.matches(event)){
        imageSizeFilter.handlePaused(event,connection).catch(error=>{
          if(!isActive(connection))return;
          imageError(error);if(error.released)return;
          report(error, { type: 'page' }, 'image-response');
          this.handleBrowserGone(item.profile.id,item,'image-filter-failed',{expected:false,error:error.message,kill:true,waitForExit:true}).catch(failure=>this.emit({type:'image-size-filter-error',id:item.profile?.id,message:failure.message}));
        });return;
      }
      // Fetch.requestPaused is delivered on this same browser connection. It must be dispatched
      // before the Target branch below, otherwise a paused parser response can wait forever.
      try { fontResponseRewriter.handleEvent(event, connection); } catch (_) {}

      // Clean up in-flight requests when a target session detaches or closes
      if (event?.method === 'Target.detachedFromTarget') {
        const detachedSessionId = event.params?.sessionId;
        const detachedTargetId = event.params?.targetId || (detachedSessionId ? workerSessionToTargetId.get(detachedSessionId) : null);
        const detachedState = detachedSessionId ? releaseSession(detachedSessionId, 'detached') : null;
        let hasReplacement = false;
        for (const [id, target] of policySessions) {
          if (id !== detachedSessionId && target.targetId === detachedTargetId) { hasReplacement = true; break; }
        }
        if (!hasReplacement && detachedTargetId && item.attachedWorkerTargets) {
          item.attachedWorkerTargets.delete(detachedTargetId);
        }
        if (detachedTargetId) {
          forgetFingerprintTarget(connection, `target:${detachedTargetId}`, detachedSessionId);
          if (!hasReplacement) item.fpAppliedTargets?.delete(detachedTargetId);
        }
        if (detachedTargetId) forgetTargetRuntimePolicy(item, detachedTargetId, connection, detachedSessionId);
        if (detachedState?.ready) {
          return confirmLostReadySession(detachedState, connection).catch((error) => report(error, { type: detachedState.targetType }, 'target-detach'));
        }
        return;
      }

      // If an initial target closes before attaching, unblock barrier without hanging
      if (event?.method === 'Target.targetDestroyed') {
        const destroyedId = event.params?.targetId;
        if (!destroyedId) return;
        workerScriptPrefixer.targetDestroyed(destroyedId);
        item.startupTabReadiness?.destroyed(destroyedId);
        if (!item.stopping) void this.captureRunningCookies?.(item);
        destroyedDuringDiscovery?.add(destroyedId);
        cancelDetachCheck(destroyedId);
        forgetTargetRuntimePolicy(item, destroyedId);
        forgetFingerprintTarget(connection, `target:${destroyedId}`);
        closePageFingerprintConnection(item, destroyedId);
        item.fpAppliedTargets?.delete(destroyedId);
        item.fpTabFailures?.delete(destroyedId);
        if (destroyedId && item.attachedWorkerTargets) {
          item.attachedWorkerTargets.delete(destroyedId);
        }
        for (const [session, target] of workerSessionToTargetId) {
          if (target === destroyedId) releaseSession(session, 'destroyed');
        }
        if (destroyedId && pendingInitialTargets.has(destroyedId)) {
          pendingInitialTargets.delete(destroyedId);
          if (pendingInitialTargets.size === 0) {
            settleBarrier();
          }
        }
        return;
      }

      if (event.method !== 'Target.attachedToTarget' || item.stopping || item.cleanedUp) return;
      const { sessionId, targetInfo = {}, waitingForDebugger } = event.params || {};
      if (!sessionId) return;
      if (targetSetup.has(sessionId)) return targetSetup.get(sessionId);
      const targetId = targetInfo.targetId;
      let workerOwner = null;
      if (item.workerScriptPrefixDelivery && targetInfo.type === 'service_worker' && targetId) {
        for (const other of sessionStates.values()) {
          if (other.targetId === targetId && !other.reason) { workerOwner = other; break; }
        }
      }
      if (workerOwner?.serviceWorkerGate) {
        // Browser and page auto-attach both announce the same SW. A second
        // Debugger agent can pause the first agent's delivery commands, or
        // resume its breakpoint. Keep exactly one pre-script delivery owner.
        // Detaching an extra startup session too early can itself release the
        // worker. Wait until the owner's ordered breakpoint commands are sent,
        // release this session's startup latch, then detach after verification.
        return (async () => {
          await workerOwner.run(() => workerOwner.serviceWorkerGate.started);
          await connection.command('Runtime.runIfWaitingForDebugger', {}, { sessionId, timeout: 3000 });
          await workerOwner.run(() => workerOwner.serviceWorkerGate.completion);
          await connection.command('Target.detachFromTarget', { sessionId }, { sessionId: event.sessionId, timeout: 3000 });
        })().catch(error => {
          if (workerOwner.reason || !isActive(connection) || /No session with given id|Session closed|Target closed/i.test(error.message)) return;
          report(error, targetInfo);
          return this.handleBrowserGone(item.profile.id, item, 'duplicate-worker-session', {
            expected: false, error: error.message, kill: true, waitForExit: true,
          });
        });
      }
      if (targetId) workerSessionToTargetId.set(sessionId, targetId);
      const isInitial = Boolean(targetId && pendingInitialTargets.has(targetId));
      const state = new FingerprintSession({ sessionId, targetId, targetType: targetInfo.type, item, connection, isInitial, locales });
      if (isInitial && state.renderer) {
        state.onSetupProgress = method => {
          if (!barrierSettled && pendingInitialTargets.has(targetId)) {
            initialProgress.set(targetId, { state, method, at: performance.now() });
          }
        };
      }
      const pausedFrame = waitingForDebugger && targetInfo.type === 'iframe';
      if (pausedFrame) locales.startFrame(state);
      sessionStates.set(sessionId, state);
      const scopedConnection = { command: (method, params, options) => state.command(method, params, options) };
      const runStateCommand = (method, params, opts) => state.command(method, params, opts);

      const setup = (async () => {
        // Keep one resume latch per target. The openerless path below hands
        // off from the browser's navigation pause to the renderer debugger.
        let pausedTargetNeedsResume = Boolean(waitingForDebugger);
        const pageBudget = targetInfo.type === 'iframe' ? 5000 : 8000;
        const resumeTarget = async (timeout = !isInitial && state.renderer ? pageBudget : 3000) => {
          state.assertActive();
          if (!pausedTargetNeedsResume) return;
          pausedTargetNeedsResume = false;
          if (state.serviceWorkerGate) {
            await state.serviceWorkerGate.resume();
            this.emit({ type: 'service-worker-first-script-injected', id: item.profile?.id, targetId, sessionId });
          } else {
            const method = 'Runtime.runIfWaitingForDebugger';
            const canRetry = !isInitial && state.renderer && !state.openerlessPageGate;
            if (canRetry && item.startupTabReadiness && state.targetType === 'page') {
              state.startupResumeDeadline = performance.now() + timeout + RESUME_RETRY_MS;
            }
            try { await state.command(method, {}, { timeout }); }
            catch (error) {
              // Chromium may already be running this page when the reply
              // expires. This command is a no-op on a running target. Only
              // recheck an installed, non-startup page or frame, once, on
              // the same live session. The early navigation gate is separate.
              if (!canRetry || !isCommandTimeout(error, method)
                  || !isActive(connection) || sessionStates.get(sessionId) !== state) throw error;
              await state.command(method, {}, { timeout: RESUME_RETRY_MS });
            } finally {
              if (state.startupResumeDeadline) state.startupResumeDeadline = 0;
            }
          }
          // Chrome 157: Network.enable on a PAUSED service worker times out; it works
          // right after the pause is released. Deferred SW network setup lands here.
          if (state.serviceWorkerNeedsNetwork) {
            state.serviceWorkerNeedsNetwork = false;
            try {
              await applyWorkerNetworkOverride(runStateCommand, sessionId, requestHeaderRewriter);
            } catch (error) {
              // The SW may already be stopped (no clients); its script is prefixed
              // regardless, so this is a best-effort header override, never fatal.
              this.emit({ type: 'service-worker-network-setup-deferred-failed', id: item.profile?.id, message: error.message });
            }
          }
        };
        const armResponseRewriting = async (timeout) => {
          const patterns = [
            ...(item.workerScriptPrefixDelivery ? [] : [{ urlPattern: '*', requestStage: 'Request' }]),
            ...(imageSizeFilter.enabled ? [{ urlPattern: '*', requestStage: 'Response', resourceType: 'Image' }] : []),
            ...(fontResponseRewriter.enabled ? [
              { urlPattern: '*', requestStage: 'Response', resourceType: 'Document' },
              { urlPattern: '*', requestStage: 'Response', resourceType: 'Stylesheet' },
            ] : []),
          ];
          if (!patterns.length) return;
          if (!item.workerScriptPrefixDelivery || imageSizeFilter.enabled) {
            await state.command('Fetch.enable', { patterns }, { sessionId, timeout });
            return;
          }
          await fontResponseRewriter.enable(scopedConnection, { sessionId, timeout });
        };
        try {
          if (pageLikeTypes.has(targetInfo.type)) {
            // Nested attach so workers/iframes under this page also pause for inject.
            await state.command('Target.setAutoAttach', {
              autoAttach: true,
              waitForDebuggerOnStart: true,
              flatten: true,
              // SWs belong to the browser auto-attach owner. Exclude them here
              // before creation, rather than racing two startup/debugger agents.
              ...(item.workerScriptPrefixDelivery ? { filter: [{ type: 'service_worker', exclude: true }, {}] } : {}),
            }, { sessionId });
            if (isInitial) {
              // Startup barrier targets are known-ready and must be sanitized before first paint.
              // Critical: inject fingerprint BEFORE resuming the page/iframe target.
              // Polling in startRunningWatch is only a fallback, not the primary path.
              await state.run(() => this.applyFingerprintToSession(connection, sessionId, item, fingerprint, { ...targetInfo, waitingForDebugger, setupGuard: state }));
              // Enable Fetch while this page/iframe is paused. The next navigation then receives
              // sanitized HTML/CSS bytes before the renderer tokenizes its static styles.
              await armResponseRewriting(8000);
            } else if (item.workerScriptPrefixDelivery && waitingForDebugger && targetInfo.type === 'page'
              && !targetInfo.url && !targetInfo.canAccessOpener) {
              const networkConditions = item.profile.privacy?.networkConditions;
              const simulatedLatency = networkConditions ? await applyNavigationNetworkConditions(
                (method, params) => state.command(method, params, { timeout: 3000 }), networkConditions) : 0;
              const navigationBudget = 30000 + simulatedLatency;
              // Chromium may need to release the original navigation to
              // create its renderer. Gate its first script until native
              // overrides and the document preload are installed.
              const gate = new OpenerlessPageGate(state);
              state.openerlessPageGate = gate;
              openerlessTargets.set(targetId, state);
              try {
                await gate.arm(resumeTarget, navigationBudget);
                await runPageInstall(state, async () => {
                  await state.run(() => this.applyFingerprintToSession(connection, sessionId, item, fingerprint, {
                    ...targetInfo, waitingForDebugger: false, openerlessPageGate: gate, setupGuard: state,
                  }));
                  await armResponseRewriting(pageBudget);
                });
                await gate.release();
              } finally {
                state.openerlessPageGate = null;
                if (openerlessTargets.get(targetId) === state) openerlessTargets.delete(targetId);
              }
            } else {
              const install = () => state.installWithin(pageBudget, async () => {
                await state.run(() => this.applyFingerprintToSession(connection, sessionId, item, fingerprint, {
                  ...targetInfo, waitingForDebugger, setupGuard: state,
                }));
                await armResponseRewriting(pageBudget);
              });
              if (waitingForDebugger) await runPageInstall(state, install);
              else await install();
            }
          } else if (workerTypes.has(targetInfo.type) && !internalUrl.test(String(targetInfo.url || ''))) {
            if (!item.attachedWorkerTargets) item.attachedWorkerTargets = new Set();
            // item.workerScriptPrefixDelivery is decided in startWorkerFingerprintInjection
            // (Chromium >= 143). See the long comment there for the deadlock rationale.
            if (item.workerScriptPrefixDelivery) {
              if (targetInfo.type === 'service_worker') {
                if (!waitingForDebugger) throw new Error('Cannot verify first-script fingerprint delivery on an already running Service Worker');
                state.serviceWorkerGate = new ServiceWorkerScriptGate(state, fingerprint);
                // SW scripts load through the browser process: the browser-level Fetch
                // domain (armed in startWorkerFingerprintInjection) prefixes them.
                // Network setup only works AFTER the pause is released on Chrome 157,
                // so defer it to resumeTarget().
                state.serviceWorkerNeedsNetwork = true;
              } else {
                // Dedicated/Shared workers: script prefixing (page-level Fetch) carries
                // the JS mocks; the network-layer override below keeps their fetch()
                // headers persona too (works on paused dedicated workers, unlike SWs).
                await applyWorkerNetworkOverride(runStateCommand, sessionId, requestHeaderRewriter);
              }
            } else {
              await applyWorkerNetworkOverride(runStateCommand, sessionId, requestHeaderRewriter);
              await state.command('Fetch.enable', {
                patterns: [{ urlPattern: '*', requestStage: 'Request' }],
              }, { sessionId, timeout: 3000 }).catch((error) => {
                if (!/wasn't found|not found/i.test(String(error?.message))) throw error;
                item.workerFetchDomainUnavailable = true;
                this.emit({
                  type: 'worker-fetch-domain-unavailable',
                  id: item.profile?.id,
                  targetType: targetInfo.type,
                  message: 'Worker session Fetch domain unavailable; relying on Network.setUserAgentOverride',
                });
              });
              // Worker fingerprint injection (DedicatedWorker, SharedWorker, and ServiceWorker)
              // Evaluated before runIfWaitingForDebugger so the worker global scope carries persona
              // mocks before evaluating initial worker scripts. Short timeout guarantees no hang.
              const evaluation = await state.command('Runtime.evaluate', { expression: source }, { sessionId, timeout: 3000 });
              if (evaluation?.exceptionDetails) {
                throw new Error(evaluation.exceptionDetails.exception?.description || evaluation.exceptionDetails.text || 'Worker fingerprint execution failed');
              }
            }
            await applyTargetRuntimePolicy({ owner: item, targetId: targetId || sessionId, targetType: targetInfo.type,
              registrationOwner: connection, registrationScope: sessionId,
              profile: runtimePolicyProfile(item.profile, this.profiles?.get?.(item.profile.id)),
              invoke: (method, params) => state.command(method, params, { timeout: 3000 }),
            });
          }
          if (pausedFrame) await locales.resumeFrame(state, resumeTarget);
          else await resumeTarget();
          if (!isActive(connection)) state.cancel('closed');
          state.assertActive();
          state.ready = Boolean(targetId && (pageLikeTypes.has(targetInfo.type) || workerTypes.has(targetInfo.type)) && !internalUrl.test(String(targetInfo.url || '')));
          if (state.ready) cancelDetachCheck(targetId);
          if (state.ready && workerTypes.has(targetInfo.type)) item.attachedWorkerTargets?.add(targetId);
          if (state.ready) {
            policySessions.set(sessionId, { targetId, type: targetInfo.type });
          }
          if (pageLikeTypes.has(targetInfo.type) && targetId) {
            if (!item.fpAppliedTargets) item.fpAppliedTargets = new Set();
            item.fpAppliedTargets.add(targetId);
            item.fpTabFailures?.delete(targetId);
            item.startupTabReadiness?.ready(targetId);
          }
          if (isInitial && !completedInitialTargets.has(targetId)) {
            completedInitialTargets.add(targetId);
            pendingInitialTargets.delete(targetId);
            if (pendingInitialTargets.size === 0) settleBarrier();
          }
        } catch (error) {
          pausedTargetNeedsResume = false;
          if (!state.reason) state.cancel('failed', error.message);
          if (sessionStates.get(sessionId) === state) sessionStates.delete(sessionId);
          if (state.reason === 'closed' || !isActive(connection)) return;
          if (state.releaseReason === 'destroyed') return;
          if (state.releaseReason === 'detached') {
            const needed = await confirmDetachedTargetNeedsSession(state, connection);
            if (!isActive(connection) || replacementFor(state)) return;
            if (!needed) {
              pendingInitialTargets.delete(targetId);
              if (!pendingInitialTargets.size) settleBarrier();
              return;
            }
          }
          report(error, targetInfo);
          // Closing an iframe/worker target can be unsupported; confirm the target still exists and lacks
          // a replacement session before stopping the entire browser.
          try {
            const closed = targetId && await connection.command('Target.closeTarget', { targetId }, { timeout: 3000 });
            if (!closed?.success) throw new Error('Target closure was not confirmed');
          } catch (_) {
            if (isActive(connection) && !replacementFor(state)) {
              const stillNeeded = targetId
                ? await confirmDetachedTargetNeedsSession(state, connection).catch(() => true)
                : true;
              if (stillNeeded && isActive(connection) && !replacementFor(state)) {
                this.handleBrowserGone(item.profile.id, item, 'fingerprint-target-failed', { expected: false, error: error.message, kill: true, waitForExit: true }).catch(() => {});
              }
            }
          }
          if (isInitial) {
            settleBarrier(new Error(`Initial target session attach failed for ${targetId}: ${error.message}`));
          }
        } finally {
          if (isInitial) state.onSetupProgress = null;
        }
      })();
      targetSetup.set(sessionId, setup);
      return setup;
    };

    const dispose = (connection) => {
      if (connection) {
        if (ownsConnection(connection)) item.startupTabReadiness?.disconnect();
        cancelAll(connection);
        forgetFingerprintOwner(connection);
      }
      policySessions.clear();
      try { requestHeaderRewriter.destroy(); } catch (_) {}
      try { fontResponseRewriter.destroy?.(); } catch (_) {}
      imageSizeFilter.destroy();
      try { workerScriptPrefixer.destroy(); } catch (_) {}
    };
    const connection = await cdp.connect(browserWs, {
      onEvent: onAttached,
      onDisconnect: (error, disconnected) => {
        dispose(disconnected);
        if (!barrierSettled) {
          settleBarrier(new Error(`CDP connection closed before initial target barrier resolved: ${error?.message || error}`));
        }
        if (!ownsConnection(disconnected) || item.cleanedUp || item.stopping) return;
        this.handleBrowserGone(item.profile.id, item, 'worker-cdp-disconnect', {
          expected: false,
          error: error?.message || String(error),
          kill: true,
          waitForExit: true,
        }).catch((cleanupError) => this.emit({
          type: 'sync-error',
          action: 'worker-cdp-disconnect-cleanup',
          id: item.profile.id,
          message: cleanupError.message,
        }));
      },
      timeout: 8000,
      signal,
    }).catch(error => {
      dispose();
      signal?.throwIfAborted();
      throw error;
    });

    const origClose = connection.close.bind(connection);
    connection.close = () => {
      dispose(connection);
      if (!barrierSettled) {
        settleBarrier(new Error('CDP connection closed before initial target barrier resolved'));
      }
      return origClose();
    };
    item.workerFingerprintConnection = connection;

    const cancelSetup = () => connection.close();
    try {
      signal?.throwIfAborted();
      if (item.cleanedUp || item.stopping) throw new Error('Browser item is already stopping or cleaned up');
      signal?.addEventListener('abort', cancelSetup, { once: true });
      await connection.command('Target.setDiscoverTargets', { discover: true });

      // Identify existing targets before setAutoAttach to establish the initial target barrier
      let discoveredTargets = [];
      try {
        const targetsRes = await connection.command('Target.getTargets', {}, { timeout: 8000 });
        if (!Array.isArray(targetsRes?.targetInfos)) throw new Error('Invalid target discovery result');
        discoveredTargets = targetsRes.targetInfos;
      } catch (_) {
        signal?.throwIfAborted();
        const fallbackTargets = await cdp.targets(item.port, { signal });
        if (!Array.isArray(fallbackTargets)) throw new Error('Cannot enumerate initial fingerprint targets');
        discoveredTargets = fallbackTargets;
      }
      signal?.throwIfAborted();

      for (const t of discoveredTargets) {
        const tid = t.targetId || t.id;
        const ttype = t.type;
        const turl = String(t.url || '');
        if (tid && !destroyedDuringDiscovery.has(tid) && !internalUrl.test(turl)
          && (pageLikeTypes.has(ttype) || workerTypes.has(ttype))) {
          pendingInitialTargets.add(tid);
        }
      }
      destroyedDuringDiscovery = null;

      if (pendingInitialTargets.size === 0) {
        settleBarrier();
      } else {
        // A cold renderer can acknowledge several commands on time but
        // take more than one command budget overall. Each outstanding
        // target must make progress independently. A missing attachment
        // or an old session can never borrow time from another page.
        const start = performance.now();
        const cutoff = start + 2 * INITIAL_TARGET_IDLE_MS;
        const check = () => {
          if (barrierSettled) return;
          const now = performance.now();
          let oldest = now, lastAcknowledged = null;
          for (const id of pendingInitialTargets) {
            const progress = initialProgress.get(id);
            const state = progress?.state;
            if (!state || sessionStates.get(state.sessionId) !== state || !isActiveFingerprintSession(item, state)) {
              oldest = start;
              lastAcknowledged = null;
              break;
            }
            if (progress.at <= oldest) {
              oldest = progress.at;
              lastAcknowledged = progress.method;
            }
          }
          const remaining = Math.min(cutoff, oldest + INITIAL_TARGET_IDLE_MS) - now;
          if (remaining > 0) {
            barrierTimer = setTimeout(check, Math.ceil(remaining));
            barrierTimer.unref?.();
            return;
          }
          const targets = Array.from(pendingInitialTargets).join(', ');
          const elapsedMs = Math.round(now - start);
          const error = new Error(`Initial target session attach barrier timed out after ${elapsedMs}ms (targets: ${targets})`);
          error.setupTimeout = {
            kind: now >= cutoff ? 'deadline' : 'idle', elapsedMs, idleMs: Math.round(now - oldest), lastAcknowledged,
          };
          settleBarrier(error);
        };
        check();
      }

      await connection.command('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
      });

      // Chromium 143+ Service Worker scripts load through the browser process and
      // bypass page-level Fetch interception. Arm the browser-level Fetch domain so
      // workerScriptPrefixer can rewrite their responses too (request stage passes
      // through, response stage gets the injection prefix). Harmless on builds where
      // the classic evaluate delivery runs instead — those never set the flag.
      if (item.workerScriptPrefixDelivery) {
        await connection.command('Fetch.enable', {
          patterns: [
            { urlPattern: '*', requestStage: 'Request' },
            ...WORKER_SCRIPT_RESPONSE_PATTERNS,
          ],
        }, { timeout: 8000 });
      }

      // Synchronize on the initial target barrier before returning to prevent navigation race
      await barrierPromise;
      signal?.throwIfAborted();
      if (!isActive(connection)) throw new Error('Fingerprint connection closed during startup');
    } catch (error) {
      settleBarrier(error);
      connection.close();
      if (item.workerFingerprintConnection === connection) {
        item.workerFingerprintConnection = null;
      }
      signal?.throwIfAborted();
      throw error;
    } finally {
      signal?.removeEventListener('abort', cancelSetup);
    }
    return connection;
  },
  async applyFingerprintToSession(connection, sessionId, item, fingerprint, targetInfo = {}) {
    const profile = item?.profile || {};
    const network = this.networkInfo.get(profile.id) || {};
    const enriched = {
      ...profile,
      exitLatitude: profile.exitLatitude ?? network.latitude,
      exitLongitude: profile.exitLongitude ?? network.longitude,
    };
    const baseFp = fingerprint || item.fingerprint
      || buildFingerprint(enriched, { timezone: resolveProfileTimezone(profile, network) || null });
    const injectFp = item.nativeKernelFingerprint
      ? fingerprintForNativeKernelInject(baseFp)
      : baseFp;
    // session-scoped CDP calls for targets attached with flatten:true
    const isSubframe = targetInfo?.type === 'iframe';
    const isWaiting = Boolean(targetInfo?.waitingForDebugger || targetInfo?.isWaiting);
    const openerlessPageGate = targetInfo?.openerlessPageGate;
    const setupGuard = targetInfo.setupGuard;
    setupGuard?.assertActive();
    if (item.fingerprintPageConnections?.has(targetInfo?.targetId)) {
      // Retire the old session before applying the new session's native
      // overrides, so old-agent teardown cannot undo the new emulation.
      // Blank/paused targets cannot run a site during this handover.
      if (!isWaiting && !isEphemeralDocumentUrl(targetInfo?.url)) {
        throw Object.assign(new Error('Cannot transfer fingerprint ownership on an active document'), {
          code: 'FINGERPRINT_HANDOVER_UNSAFE',
        });
      }
      closePageFingerprintConnection(item, targetInfo.targetId);
    }
    const sessionCall = async (method, params = {}, timeout = 8000) => {
      try {
        setupGuard?.assertActive();
        // Optimization: on targets paused waiting for debugger at startup, Runtime.evaluate
        // blocks until Runtime.runIfWaitingForDebugger is called, hanging for 6-8s timeout.
        // Page.addScriptToEvaluateOnNewDocument already guarantees sync execution on document start.
        if (isWaiting && method === 'Runtime.evaluate') {
          return {};
        }
        if (openerlessPageGate && method === 'Runtime.evaluate') return await openerlessPageGate.evaluate(params, timeout);
        return setupGuard
          ? await setupGuard.command(method, params, { timeout })
          : await connection.command(method, params, { sessionId, timeout });
      } catch (err) {
        if (isSubframe && /Command can only be executed on top-level targets|Cannot find default execution context/i.test(String(err?.message || err))) {
          return {};
        }
        throw err;
      }
    };
    // Apply before resume. A configured offline/throttle policy must succeed.
    const netSim = enriched.privacy?.networkConditions;
    if (!isSubframe && (netSim || item.networkConditionsSessions?.has(sessionId))) {
      await applyNetworkConditions(sessionCall, netSim);
      item.networkConditionsSessions ||= new Set();
      if (netSim) item.networkConditionsSessions.add(sessionId);
      else item.networkConditionsSessions.delete(sessionId);
    }
    const fontBlobBridge = injectFp?.fontBlobBridge || baseFp?.fontBlobBridge || item?.fontBlobBridge || item?.fingerprint?.fontBlobBridge;
    if (fontBlobBridge?.channelName) {
      if (!item.fontBlobBridge) item.fontBlobBridge = fontBlobBridge;
      await ensureFontBlobBridgeBinding(sessionCall, fontBlobBridge);
    }
    await applyFingerprintToTab(sessionCall, null, injectFp, enriched, {
      // Keep one registration per connection/session. Once this persistent
      // session is ready it can replace the initial page-WebSocket owner.
      applyKey: `target:${targetInfo?.targetId || sessionId}`,
      registrationOwner: connection,
      registrationScope: sessionId,
      targetType: targetInfo?.type,
      isSubframe,
      isWaiting,
      livePatchDocument: !openerlessPageGate && isEphemeralDocumentUrl(targetInfo?.url),
    });
    await applyTargetRuntimePolicy({ owner: item, targetId: targetInfo?.targetId || sessionId,
      registrationOwner: connection, registrationScope: sessionId,
      targetType: targetInfo?.type || 'page', waiting: isWaiting,
      profile: runtimePolicyProfile(profile, this.profiles?.get?.(profile.id)), invoke: sessionCall,
    });
    if (openerlessPageGate) {
      const result = await sessionCall('Runtime.evaluate', {
        expression: buildDocumentDeliveryProbe(injectFp, { paused: true }), returnByValue: true,
      }, 4000);
      const verified = evaluateFingerprintDelivery(enriched, baseFp, result.result?.value, { strict: true, probeHighEntropy: false });
      if (result.exceptionDetails || !verified.ok) {
        throw new Error('Openerless tab fingerprint verification failed: ' + verified.mismatches.map(mismatch => mismatch.message).join(', '));
      }
    }
    setupGuard?.assertActive();
    const hash = fingerprintConfigHash(injectFp);
    if (setupGuard) setupGuard.fingerprintHash = hash;
    item.fpAppliedHash = hash;
    item.fingerprint = baseFp;
    return injectFp;
  },
  /** Verify the live startup document before opening any configured URL. */
  async verifyStartupFingerprintDelivery(item, profile, fingerprint = null, options = {}) {
    const { signal } = options;
    signal?.throwIfAborted();
    const profileId = profile?.id || item?.profile?.id || 'unknown';
    const maxConsecutiveFailures = options.maxConsecutiveFailures || 3;
    const windowMs = options.failureWindowMs || (5 * 60 * 1000);

    const lastFailureTime = this.deliveryVerificationFailureTimestamps?.get(profileId) || 0;
    if (lastFailureTime > 0 && Date.now() - lastFailureTime > windowMs) {
      this.resetFingerprintVerificationFailures(profileId);
    }

    const priorFailures = this.deliveryVerificationFailures.get(profileId) || 0;

    if (priorFailures >= maxConsecutiveFailures) {
      const errorMsg = "同一环境连续指纹交付校验失败已达上限 (" + maxConsecutiveFailures + " 次)，已阻止访问目标站点";
      await fpLog('verify.delivery-blocked-consecutive-limit', {
        profileId,
        priorFailures,
        maxConsecutiveFailures,
      });
      signal?.throwIfAborted();
      return {
        ok: false,
        blocked: true,
        consecutiveLimitReached: true,
        mismatches: [{ field: 'consecutiveFailures', expected: "< " + maxConsecutiveFailures, actual: priorFailures, message: errorMsg }],
        message: errorMsg,
        warnings: [],
      };
    }

    const port = item?.port;
    if (!port && !options.probe && options.mockProbe === undefined) {
      return {
        ok: false,
        blocked: true,
        mismatches: [{ field: 'port', message: '未获取到调试端口，无法校验指纹交付' }],
        warnings: [],
        liveProbe: null,
      };
    }

    const timeout = Math.min(5000, Math.max(1000, Number(options.timeout) || 3500));
    const targetFp = fingerprint || item?.fingerprint || {};
    let liveProbe = null;
    let probeWarning = null;

    if (typeof options.probe === 'function') {
      try {
        liveProbe = await waitForLaunchProbe(options.probe(), signal);
      } catch (err) {
        signal?.throwIfAborted();
        probeWarning = "探针执行异常: " + (err?.message || String(err));
        liveProbe = { probeError: probeWarning };
      }
    } else if (options.mockProbe !== undefined) {
      liveProbe = options.mockProbe;
    } else {
      try {
        const tabs = await cdp.tabs(port, { signal }).catch(() => []);
        signal?.throwIfAborted();
        // Probe initial blank tab or current start page tab
        const probeTab = tabs.find((t) => isEphemeralDocumentUrl(t.url) && item.fpAppliedTargets?.has(t.id))
          || tabs.find((t) => isEphemeralDocumentUrl(t.url))
          || tabs.find((t) => this.isStartPageUrl(t.url));
        if (!probeTab?.webSocketDebuggerUrl) {
          probeWarning = '未找到可用于探针校验的初始标签页';
          liveProbe = { probeError: probeWarning };
        } else {
          const injectFp = fingerprintForNativeKernelInject(targetFp);
          const expression = buildDocumentDeliveryProbe(injectFp);
          const readProbe = async () => {
            signal?.throwIfAborted();
            const response = await cdp.call(probeTab.webSocketDebuggerUrl, 'Runtime.evaluate', {
              expression, returnByValue: true, awaitPromise: true,
            }, { timeout, signal });
            const exception = response?.exceptionDetails || response?.result?.exceptionDetails;
            return exception ? { probeError: exception.text || 'Probe script failed' }
              : (response?.result?.value ?? response?.value ?? null);
          };
          liveProbe = await readProbe();
          if (liveProbe?.installationMissing && liveProbe.blankDocument && isEphemeralDocumentUrl(probeTab.url)
              && !item.stopping && !item.cleanedUp) {
            const hash = fingerprintConfigHash(injectFp);
            const registered = [...item.fingerprintSessionStates?.values() || []].some(state =>
              state.targetId === probeTab.id && state.ready && state.fingerprintHash === hash
              && isActiveFingerprintSession(item, state));
            if (registered) {
              // The initial blank realm can change as CDP takes ownership.
              // Let the persistent registration run in a fresh local document.
              await fpLog('verify.delivery-retry-blank-document', { profileId, targetId: probeTab.id });
              await navigateStartupDocument(probeTab, 'about:blank', { timeout, signal });
              liveProbe = await readProbe();
            }
          }
        }
      } catch (err) {
        signal?.throwIfAborted();
        probeWarning = "CDP 探针执行异常: " + (err?.message || String(err));
        liveProbe = { probeError: probeWarning };
      }
    }

    signal?.throwIfAborted();
    const evalResult = evaluateFingerprintDelivery(profile, targetFp, liveProbe, { strict: true });
    if (probeWarning && !evalResult.warnings.includes(probeWarning)) {
      evalResult.warnings.push(probeWarning);
    }

    await fpLog('verify.delivery-result', {
      profileId,
      ok: evalResult.ok,
      mismatchCount: evalResult.mismatches.length,
      warningCount: evalResult.warnings.length,
      mismatches: evalResult.mismatches,
      warnings: evalResult.warnings,
      liveProbeSummary: liveProbe ? {
        platform: liveProbe.platform,
        userAgent: liveProbe.userAgent ? String(liveProbe.userAgent).slice(0, 80) : null,
        uaDataPlatform: liveProbe.uaDataPlatform,
        timezone: liveProbe.timezone,
        webglVendor: liveProbe.webglVendor,
        webglRenderer: liveProbe.webglRenderer,
        languages: liveProbe.languages,
        hardwareConcurrency: liveProbe.hardwareConcurrency,
        deviceMemory: liveProbe.deviceMemory,
      } : null,
    });
    signal?.throwIfAborted();
    if (item?.stopping || item?.cleanedUp || item?.childExitState?.exited || item?.childExitState?.error) {
      throw new Error('浏览器在指纹交付校验期间退出');
    }

    if (!evalResult.ok) {
      const newFailureCount = priorFailures + 1;
      const MAX_FAILURE_TRACK_SIZE = 200;
      if (this.deliveryVerificationFailures.has(profileId)) {
        this.deliveryVerificationFailures.delete(profileId);
        this.deliveryVerificationFailureTimestamps?.delete(profileId);
      } else if (this.deliveryVerificationFailures.size >= MAX_FAILURE_TRACK_SIZE) {
        const oldestKey = this.deliveryVerificationFailures.keys().next().value;
        if (oldestKey !== undefined) {
          this.deliveryVerificationFailures.delete(oldestKey);
          this.deliveryVerificationFailureTimestamps?.delete(oldestKey);
        }
      }
      this.deliveryVerificationFailures.set(profileId, newFailureCount);
      if (!this.deliveryVerificationFailureTimestamps) this.deliveryVerificationFailureTimestamps = new Map();
      this.deliveryVerificationFailureTimestamps.set(profileId, Date.now());
      const mismatchText = evalResult.mismatches.map((m) => m.message || String(m)).join('; ');
      return {
        ok: false,
        blocked: true,
        mismatches: evalResult.mismatches,
        message: "指纹交付校验失败: " + mismatchText,
        warnings: evalResult.warnings,
        liveProbe,
      };
    }

    // Success: clear consecutive failure counter
    this.resetFingerprintVerificationFailures(profileId);
    return {
      ok: true,
      blocked: false,
      mismatches: [],
      warnings: evalResult.warnings,
      liveProbe,
    };
  },
  /** Verify every startup tab again without stacking a second live injection. */
  async ensureStartPageFingerprint(item, profile, injectFp, { signal } = {}) {
    signal?.throwIfAborted();
    if (!item?.port) throw new Error('Missing CDP port for post-navigation verification');
    const sessionRevision = item.sessionTabRevision;
    const observedTabs = await cdp.tabs(item.port, { signal });
    signal?.throwIfAborted();
    await this.applyRuntimeSettings(item.port, profile, injectFp, {
      appliedTargetIds: item.fpAppliedTargets instanceof Set ? item.fpAppliedTargets : new Set(),
      appliedFingerprintHash: item.fpAppliedHash,
      trackOn: item, phase: 'post-startpage', verifyApplied: true, signal, observedTabs,
    });
    // Refresh the local information table after verified delivery.
    signal?.throwIfAborted();
    rememberSessionTabs(item, observedTabs, sessionRevision);
    await this.refreshVerifiedStartPage(observedTabs, profile, { signal });
    signal?.throwIfAborted();
    return injectFp;
  },
  fingerprintPatchFromNetwork(network = {}, profile = {}) {
    const privacy = { ...(profile.privacy || {}) };
    const language = resolveProfileLanguage({
      ...profile,
      privacy: { ...privacy, languageMode: privacy.languageMode || 'ip' },
    }, network);
    const timezone = resolveProfileTimezone(profile, network);
    const tzMode = String(privacy.timezoneMode || 'ip').trim().toLowerCase();
    const patch = {
      exitIp: network.ip || '',
      exitCountryCode: network.countryCode || '',
      exitTimezone: timezone,
      exitLatitude: network.latitude ?? null,
      exitLongitude: network.longitude ?? null,
      exitCheckedAt: network.checkedAt || new Date().toISOString(),
      language,
      privacy: { ...privacy },
    };
    if ((tzMode === 'ip' || tzMode === 'custom') && timezone) {
      patch.privacy.timezoneMode = privacy.timezoneMode || 'ip';
      patch.privacy.timezone = timezone;
    }
    if ((privacy.languageMode === 'ip' || privacy.langFromIp !== false) && language) {
      patch.privacy.languageMode = privacy.languageMode || 'ip';
      patch.language = language;
    }
    return patch;
  },
  resetFingerprintVerificationFailures(profileId) {
    if (profileId) {
      this.deliveryVerificationFailures?.delete(profileId);
      this.deliveryVerificationFailureTimestamps?.delete(profileId);
    } else {
      this.deliveryVerificationFailures?.clear();
      this.deliveryVerificationFailureTimestamps?.clear();
    }
  },
  async inspectFingerprint(profileId) {
    const running = this.running.get(profileId);
    if (running?.fingerprint && !running.stopping && !running.cleanedUp) {
      const fingerprint = this.fingerprintFor(profileId);
      const verified = (running.engine || fingerprint.engine) === 'firefox'
        ? running.capabilities?.fingerprintDelivery : running.fingerprintVerified;
      return { ...fingerprint, delivery: verified ? 'verified-document' : 'configured' };
    }
    const profile = this.profiles.get(profileId);
    if (!profile) throw new Error('profile not found');
    const assertCurrent = profileWriteGuard(this, profileId);
    const family = this.profilePrefersFirefox(profile) ? 'firefox' : 'chromium';
    const version = await readKernelVersion(this, this.chooseBrowser(profile, family));
    assertCurrent();
    const fingerprint = this.fingerprintFor(profileId, version);
    return { ...fingerprint, delivery: fingerprint.delivery ?? 'configured' };
  },
  fingerprintFor(profileOrId, resolvedKernelVersion) {
    const profile = typeof profileOrId === 'string'
      ? (this.profiles.get(profileOrId) || this.running.get(profileOrId)?.profile)
      : profileOrId;
    if (!profile) throw new Error('profile not found');
    const running = this.running?.get(profile.id);
    if (running?.fingerprint && !running.stopping && !running.cleanedUp) {
      const fingerprint = structuredClone(running.fingerprint);
      if ((running.engine || fingerprint.engine) === 'firefox') {
        fingerprint.delivery = running.capabilities?.fingerprintDelivery ? 'verified-document' : 'configured';
      }
      return fingerprint;
    }
    if (this.profilePrefersFirefox?.(profile)) {
      const fingerprint = require('../automation/firefox-fingerprint').buildFirefoxFingerprint({
        ...profile, hostScreen: profile.hostScreen ?? hostScreenSummary(),
      }, resolvedKernelVersion ?? this.chooseBrowser(profile, 'firefox').version);
      return { ...fingerprint, delivery: 'configured' };
    }
    const kernelVersion = resolvedKernelVersion ?? (profile.kernelVersion || this.chooseBrowser(profile, 'chromium').version);
    return buildFingerprint({ ...profile, kernelVersion, hostScreen: profile.hostScreen ?? hostScreenSummary() });
  },

fingerprintConfigHash,
isEphemeralDocumentUrl,
ensureFontBlobBridgeBinding,
};
