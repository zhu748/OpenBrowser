'use strict';

const { buildFingerprint, buildInjectionScript, buildWorkerInjectionScript, assertFingerprintConsistency } = require('./fingerprint');
const { firefoxUserAgent, assertBrowserKernelMajor } = require('./kernel-versions');
const { resolveUaPatchVersion } = require('./ua-version');
const { evaluateFingerprintDelivery } = require('./request-header-rewriter');
const { buildDocumentDeliveryProbe, LIVE_PROBE_EXPRESSION } = require('./fingerprint/delivery-probe');
const { resolveFingerprintGeolocation } = require('./fingerprint/geolocation-policy');
const { evaluateBidi } = require('../network/bidi-connection');
const { startupNavigationUrl, runStartupNavigations } = require('../engine/startup-session');
const { waitForLaunchProbe } = require('../engine/launch-preparation');
const { assertUrlAccessPolicySupported } = require('./url-access-policy');

// Context events and startup navigation share the same in-flight native setup.
const contextEmulation = new WeakMap();
const isMissingContext = error => error?.code === 'no such frame' || error?.code === 'no such window';

function buildFirefoxFingerprint(profile, version) {
  assertUrlAccessPolicySupported(profile, 'firefox');
  if (/android|ios|iphone|ipad/i.test(profile.os || '')) throw new Error('Firefox 当前支持桌面设备配置，请选择 Windows、macOS 或 Linux');
  const os = /mac|darwin/i.test(profile.os) ? 'mac' : (/win/i.test(profile.os) ? 'win' : 'linux');
  const pinned = profile.privacy?.fingerprint?.userAgent || (profile.privacy?.fingerprint?.uaGenerated ? '' : profile.userAgent);
  const productVersion = profile.privacy?.fingerprint?.uaPatchRandomized
    ? resolveUaPatchVersion(version, profile.userAgent, 'firefox') : null;
  if (pinned && (!/Firefox\//i.test(pinned) || /Chrome\//i.test(pinned))) {
    throw new Error('Firefox 环境需要 Firefox/Gecko UA；清空 UA 可按实际内核自动生成');
  }
  if (pinned) {
    const major = Number(String(version || '').match(/^\d+/)?.[0]);
    const productMajor = Number(pinned.match(/\bFirefox\/(\d+)(?:\.\d+)*(?=\s|$)/i)?.[1]);
    const geckoMajor = Number(pinned.match(/\brv:(\d+)(?:\.\d+)*(?=[;\s)])/i)?.[1]);
    if (!productMajor || !geckoMajor || productMajor !== geckoMajor || (major && productMajor !== major)) {
      throw Object.assign(new Error('自定义 Firefox UA 的 Firefox/ 和 rv: 主版本必须与实际内核一致；请重新生成或清空自定义 UA'), {
        code: 'FINGERPRINT_CONFIG_INVALID',
      });
    }
  }
  const fp = buildFingerprint({
    ...profile, osVersion: '', kernelVersion: version,
    userAgent: pinned || firefoxUserAgent(os, version, { shortVersion: profile.privacy?.fingerprint?.uaReduced === true,
      ...(productVersion ? { productVersion } : {}) }),
  });
  fp.engine = 'firefox';
  fp.vendor = '';
  fp.uaProfile.vendor = '';
  fp.deviceMemory = null;
  fp.connection = null;
  fp.staticConfig.deviceMemory = null;
  fp.lazyFontPayload = false;
  fp.fontBlobBridge = null;
  fp.consistency = assertFingerprintConsistency(fp);
  return fp;
}

async function initializeFirefoxFingerprint(connection, fingerprint, profile, options = {}) {
  const warnings = [];
  const { position, permission } = resolveFingerprintGeolocation(fingerprint, profile);
  const reportWarning = (message) => { if (!warnings.includes(message)) warnings.push(message); };
  const session = await connection.command('session.new', { capabilities: { alwaysMatch: { acceptInsecureCerts: Boolean(profile.advanced?.ignoreHttpsError) } } });
  assertBrowserKernelMajor(fingerprint.kernelVersion, session?.capabilities?.browserVersion);
  const installWorkerFilter = options.installWorkerFilter || options.installLocalWorkerFilter;
  if (installWorkerFilter) await installWorkerFilter();
  // Apply native emulation to explicit top-level contexts, so the tree has to
  // be resolved BEFORE the emulation phase. The preload registration is order-independent:
  // it applies to every future document in every context, including tabs opened later.
  const tree = await connection.command('browsingContext.getTree', {});
  const contexts = tree.contexts || [];
  if (!contexts.length) throw new Error('Firefox has no initial browsing context');
  const topLevelContexts = contexts.map((c) => c.context);
  // New top-level tabs are covered by the global preload (UA/JS surfaces), but the
  // context-scoped emulation overrides have to be re-applied per context, so the arrival
  // event is subscribed before any new tab can open.
  const applyEmulation = async (contextIds, label) => {
    if (!contextIds.length) return;
    const scoped = async (method, params) => {
      try { return await connection.command(method, { contexts: contextIds, ...params }); }
      catch (error) {
        // Older builds reject the then-unknown `contexts` field; retry once without it so
        // an ERI kernel keeps working while a current one gets the scoped form.
        if (String(error.code || error.message || '').includes('invalid argument')) {
          return connection.command(method, params);
        }
        throw error;
      }
    };
    try { await scoped('emulation.setUserAgentOverride', { userAgent: fingerprint.userAgent }); }
    catch (error) {
      if (isMissingContext(error)) throw error;
      reportWarning(`emulation.setUserAgentOverride(${label}): ${error.message}`);
    }
    if (fingerprint.timezone) {
      try { await scoped('emulation.setTimezoneOverride', { timezone: fingerprint.timezone }); }
      catch (error) {
        if (isMissingContext(error)) throw error;
        reportWarning(`emulation.setTimezoneOverride(${label}): ${error.message}`);
      }
    }
    if (fingerprint.screen) {
      const { width, height, devicePixelRatio } = fingerprint.screen;
      const applyDisplay = async (method, params) => {
        try { await connection.command(method, params); }
        catch (error) {
          if (!['unknown command', 'unsupported operation'].includes(error.code)) throw error;
          reportWarning(`Firefox 内核不支持原生屏幕覆盖 (${method})，CSS 媒体查询可能与页面指纹不同`);
        }
      };
      await applyDisplay('emulation.setScreenSettingsOverride', { contexts: contextIds, screenArea: { width, height } });
      for (const context of contextIds) {
        await applyDisplay('browsingContext.setViewport', { context, devicePixelRatio });
      }
    }
    // No emulation.setLocaleOverride: on Firefox 160 the BiDi locale override rewrites the
    // Accept-Language HTTP header to the bare single locale ("de-DE"), destroying the
    // persona's language chain that intl.accept_languages would otherwise ship (measured:
    // pref "de-DE,de" alone produces header "de-DE,de;q=0.9" with a clean JS surface). The
    // Intl runtime surfaces are owned by the document injection and the TZ environment, and
    // navigator.language(s) by the injection (plus the pref in worker scopes).
    if (position) {
      // There is no safe host-location fallback when the configured position cannot be delivered.
      await scoped('emulation.setGeolocationOverride', { coordinates: position });
    }
  };
  const pendingContexts = new Map();
  const initialEmulation = applyEmulation(topLevelContexts, 'initial');
  for (const context of topLevelContexts) pendingContexts.set(context, initialEmulation);
  await initialEmulation;
  const ensureContext = (context, label = 'new-context') => {
    if (!pendingContexts.has(context)) {
      const task = Promise.resolve().then(() => applyEmulation([context], label));
      // An event handler can await an earlier listener before observing this task.
      task.catch(() => {});
      pendingContexts.set(context, task);
    }
    return pendingContexts.get(context);
  };
  // Omitting sandbox is essential: prototypes must be patched in the page's main realm.
  const source = buildInjectionScript(fingerprint);
  const preload = await connection.command('script.addPreloadScript', { functionDeclaration: `() => {\n${source}\n}` });
  if (!preload.script) throw new Error('Firefox did not register the fingerprint preload script');
  const workerSource = buildWorkerInjectionScript(fingerprint);
  const previousEvent = connection.onEvent;
  connection.onEvent = async (event, conn) => {
    const realm = event.params;
    // Child frames inherit top-level native settings; the emulation commands do
    // not accept frame contexts. Reserve the task before awaiting other listeners.
    const contextReady = event.method === 'browsingContext.contextCreated' && realm?.context && realm.parent == null
      ? ensureContext(realm.context) : null;
    if (event.method === 'browsingContext.contextDestroyed') pendingContexts.delete(realm?.context);
    await previousEvent?.(event, conn);
    if (contextReady) {
      try {
        await contextReady;
      } catch (error) {
        // A user can close the tab before a scoped command replies. The
        // destruction event may follow the failed command on the wire.
        if (pendingContexts.get(realm.context) !== contextReady) return;
        if (isMissingContext(error)) {
          const tree = await conn.command('browsingContext.getTree', { maxDepth: 0 }, 2000).catch(() => null);
          if (pendingContexts.get(realm.context) !== contextReady) return;
          if (Array.isArray(tree?.contexts) && tree.contexts.every(entry => typeof entry?.context === 'string' && entry.context !== realm.context)) {
            pendingContexts.delete(realm.context);
            return;
          }
        }
        throw error;
      }
    }
    if (event.method === 'script.realmCreated' && /worker$/.test(realm?.type || '')) {
      try { await evaluateBidi(conn, { realm: realm.realm }, workerSource); }
      catch (error) {
        // A Worker can finish before this asynchronous fallback reaches its realm.
        const missingRealm = error.code === 'no such realm'
          || (error.code === 'no such frame' && error.message === `Realm with id ${realm.realm} not found`);
        if (!missingRealm) options.onWorkerError?.(error);
      }
    }
  };
  await connection.command('session.subscribe', { events: ['script.realmCreated', 'browsingContext.contextCreated', 'browsingContext.contextDestroyed'] });
  const probe = buildDocumentDeliveryProbe(fingerprint);
  const verifyDocument = async (context, requireInstallation = false) => {
    const live = await evaluateBidi(connection, { context }, requireInstallation ? probe : LIVE_PROBE_EXPRESSION);
    const verified = evaluateFingerprintDelivery(profile, fingerprint, live, { strict: true });
    if (!verified.ok) throw new Error('Firefox 指纹交付校验失败：' + verified.mismatches.map((m) => m.message).join('; '));
    for (const warning of verified.warnings) reportWarning(warning);
  };
  for (const { context } of contexts) {
    await evaluateBidi(connection, { context }, source);
    await verifyDocument(context, true);
  }
  const permissionOrigins = new Map();
  const prepareNavigation = async (url) => {
    if (permission === 'prompt' || !['http:', 'https:'].includes(url.protocol)) return;
    const { origin } = url;
    let setting = permissionOrigins.get(origin);
    if (!setting) {
      setting = connection.command('permissions.setPermission', {
        descriptor: { name: 'geolocation' }, state: permission, origin,
      }).catch((error) => {
        permissionOrigins.delete(origin);
        throw error;
      });
      permissionOrigins.set(origin, setting);
    }
    await setting;
  };
  contextEmulation.set(connection, { ensureContext, prepareNavigation, verifyDocument });
  return {
    context: contexts[0].context, preload: preload.script, warnings,
    capabilities: {
      engine: 'firefox', cdp: false, bidi: true, fingerprintDelivery: true,
      fingerprintVerification: true, runtimeInjection: true, documentStartInjection: true,
      externalHttpsTransport: options.workerProxyReady === true ? 'forwarder-tls-http1.1' : 'native',
      workerFingerprintDelivery: options.installWorkerFilter ? 'browser-response-filter'
        : (options.workerProxyReady === true ? 'prefs-fields-plus-proxy' : 'prefs-fields'),
      localWorkerResponseFilter: Boolean(installWorkerFilter),
      workerInjection: [
        'Firefox prefs apply UA/platform/languages/timezone and cap the native CPU count.',
        options.installWorkerFilter && 'The in-browser response filter delivers Worker scripts over native HTTP(S), including through a CONNECT proxy.',
        options.workerProxyReady && 'The trusted forwarder delivers the configured Worker identity to external HTTP(S) scripts.',
        options.installLocalWorkerFilter && 'The local response filter covers HTTP(S) Worker scripts on localhost, 127.0.0.1 and ::1 before execution.',
        (options.workerProxyReady || installWorkerFilter)
          ? 'Startup invalidates incompatible persisted Service Worker registrations and retains origin storage. Restrictive CSP and unrelated cross-origin module graphs remain outside the verified matrix.'
          : 'Asynchronous realm injection cannot guarantee JS-only fields on the first Worker instruction.',
      ].filter(Boolean).join(' '),
      deviceMemoryOverride: false, extensionHotLoad: false, zoomReconcile: false,
      retention: true, startUrls: true,
    },
  };
}

async function navigateFirefoxContext(connection, context, url, { wait = 'complete', timeout = 15000, onNavigationError, signal } = {}) {
  signal?.throwIfAborted();
  const policy = contextEmulation.get(connection);
  if (!policy) throw new Error('Firefox fingerprint initialization is required before navigation');
  if (!context) throw new Error('Firefox did not create a browsing context');
  const destination = new URL(url);
  await waitForLaunchProbe(policy.ensureContext(context, 'navigation'), signal);
  signal?.throwIfAborted();
  await waitForLaunchProbe(policy.prepareNavigation(destination), signal);
  signal?.throwIfAborted();
  const navigate = (destinationUrl, state, budget) => {
    signal?.throwIfAborted();
    return waitForLaunchProbe(connection.command('browsingContext.navigate', { context, url: destinationUrl, wait: state }, budget), signal);
  };
  let result;
  try {
    result = await navigate(destination.href, wait, timeout);
  } catch (error) {
    signal?.throwIfAborted();
    if (onNavigationError && destination.href !== 'about:blank'
        && (error.code === 'timeout' || error.message === 'BiDi timeout: browsingContext.navigate')) {
      const recovered = await navigate('about:blank', 'interactive', 4000);
      signal?.throwIfAborted();
      if (recovered?.url !== 'about:blank') throw error;
      await waitForLaunchProbe(policy.verifyDocument(context, true), signal);
      signal?.throwIfAborted();
      onNavigationError('启动页面等待 DOMContentLoaded 超时');
      return;
    }
    const failure = error.code === 'unknown error' &&
      /\b(NS_ERROR_(?:NET_[A-Z0-9_]+|UNKNOWN_HOST|UNKNOWN_PROXY_HOST|PROXY_CONNECTION_REFUSED|CONNECTION_REFUSED|OFFLINE))\b/.exec(error.message);
    if (!failure || !onNavigationError) throw error;
    onNavigationError(failure[1]);
    return;
  }
  const loaded = result?.url ? new URL(result.url) : destination;
  // Firefox's privileged about: pages intentionally run without a preload.
  const blank = loaded.protocol === 'about:' && /^(?:blank|srcdoc)$/i.test(loaded.pathname);
  signal?.throwIfAborted();
  if (blank || loaded.protocol !== 'about:') await waitForLaunchProbe(policy.verifyDocument(context, blank), signal);
  signal?.throwIfAborted();
  return result;
}

async function navigateFirefoxStartup(connection, context, urls, { onNavigationError, signal } = {}) {
  if (!contextEmulation.has(connection)) throw new Error('Firefox fingerprint initialization is required before navigation');
  urls = [...new Set(urls.map(startupNavigationUrl).filter(Boolean))];
  await runStartupNavigations(urls, async (url, index, navigationSignal) => {
    const target = index === 0 ? context : (await waitForLaunchProbe(
      connection.command('browsingContext.create', { type: 'tab' }), navigationSignal)).context;
    // Explicitly navigate the new tab to a local document so its preload and
    // native settings are verified before starting the site's request.
    if (index > 0 && url !== 'about:blank') {
      await navigateFirefoxContext(connection, target, 'about:blank', { wait: 'interactive', signal: navigationSignal });
    }
    await navigateFirefoxContext(connection, target, url, { wait: 'interactive', onNavigationError, signal: navigationSignal });
  }, signal);
}

module.exports = { buildFirefoxFingerprint, initializeFirefoxFingerprint, navigateFirefoxContext, navigateFirefoxStartup };
