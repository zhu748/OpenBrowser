'use strict';

const { buildFingerprint, buildInjectionScript, buildWorkerInjectionScript, assertFingerprintConsistency } = require('./fingerprint');
const { firefoxUserAgent, assertBrowserKernelMajor } = require('./kernel-versions');
const { resolveUaPatchVersion } = require('./ua-version');
const { evaluateFingerprintDelivery } = require('./request-header-rewriter');
const { buildDocumentDeliveryProbe, LIVE_PROBE_EXPRESSION } = require('./fingerprint/delivery-probe');
const { resolveFingerprintGeolocation } = require('./fingerprint/geolocation-policy');
const { BoundedLru } = require('./bounded-lru');
const { BoundedWorkQueue } = require('../network/bounded-work-queue');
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
  // Per-context native errors can include a unique id on every new tab.
  const reportWarning = (message) => {
    const detail = String(message).slice(0, 800);
    if (warnings.length < 32 && !warnings.includes(detail)) warnings.push(detail);
  };
  // The BiDi socket can be listening while Firefox is still starting its
  // content processes. Give this one handshake its own startup budget.
  // A second session.new could race a successful but delayed first reply.
  const session = await connection.command('session.new', {
    capabilities: { alwaysMatch: { acceptInsecureCerts: Boolean(profile.advanced?.ignoreHttpsError) } },
  }, 20000);
  assertBrowserKernelMajor(fingerprint.kernelVersion, session?.capabilities?.browserVersion);
  const installWorkerFilter = options.installWorkerFilter || options.installLocalWorkerFilter;
  // On Firefox 162 even an empty BiDi preload kept closed tabs and their
  // removed frames alive. Use the same document script in the profile's
  // temporary extension on verified kernels. Only one registration owns it.
  const source = buildInjectionScript(fingerprint);
  const modernFirefox = Number.parseInt(fingerprint.kernelVersion, 10) >= 159;
  const offerDocument = Boolean(options.installWorkerFilter) && modernFirefox;
  const installed = await installWorkerFilter?.(offerDocument ? source : undefined);
  const extensionDocuments = offerDocument && installed?.documentStart === true;
  // Scope settings from Firefox's own context tree. A missing userContext
  // must never be treated as a default-container tab.
  const tree = await connection.command('browsingContext.getTree', {});
  const contexts = tree.contexts || [];
  if (!contexts.length) throw new Error('Firefox has no initial browsing context');
  const topLevelContexts = contexts.map((c) => c.context);
  const reportsUserContexts = modernFirefox || contexts.some(c => c.userContext != null);
  // Firefox keeps per-tab overrides in session data even after tab closure.
  // Register immutable settings once in a confirmed default user context.
  // Other containers, mixed sessions and older kernels keep explicit scopes.
  const defaultOnly = extensionDocuments && contexts.every(c => c.userContext === 'default');
  const inherited = new Set();
  // Document delivery and per-tab emulation have separate lifetimes.
  // A closed tab must also release a command with a missing reply.
  const applyEmulation = async (contextIds, label, signal, isDefault) => {
    if (!contextIds.length) return;
    const setupWarnings = [];
    const command = (method, params) => {
      signal?.throwIfAborted();
      return connection.command(method, params, signal && { signal });
    };
    const scoped = async (method, params) => {
      try { return await command(method, { contexts: contextIds, ...params }); }
      catch (error) {
        // Older builds reject the then-unknown `contexts` field; retry once without it so
        // an ERI kernel keeps working while a current one gets the scoped form.
        if (!modernFirefox && String(error.code || error.message || '').includes('invalid argument')) {
          return command(method, params);
        }
        throw error;
      }
    };
    const common = async (method, params, perTab = scoped) => {
      if (isDefault && inherited.has(method)) return;
      if (isDefault && label === 'initial') {
        try {
          await command(method, { userContexts: ['default'], ...params });
          inherited.add(method);
          return;
        } catch (error) {
          // Scope support varies by command. Keep working defaults and
          // retry just the unsupported setting on explicit tab ids.
          if (!['invalid argument', 'unsupported operation', 'unknown command', 'no such user context'].includes(error.code)) throw error;
        }
      }
      return perTab(method, params);
    };
    try { await common('emulation.setUserAgentOverride', { userAgent: fingerprint.userAgent }); }
    catch (error) {
      if (isMissingContext(error)) throw error;
      setupWarnings.push(`emulation.setUserAgentOverride(${label}): ${error.message}`);
    }
    if (fingerprint.timezone) {
      try { await common('emulation.setTimezoneOverride', { timezone: fingerprint.timezone }); }
      catch (error) {
        if (isMissingContext(error)) throw error;
        setupWarnings.push(`emulation.setTimezoneOverride(${label}): ${error.message}`);
      }
    }
    if (fingerprint.screen) {
      const { width, height, devicePixelRatio } = fingerprint.screen;
      const applyDisplay = async (method, params) => {
        try { await command(method, params); }
        catch (error) {
          if (!['unknown command', 'unsupported operation'].includes(error.code)) throw error;
          setupWarnings.push(`Firefox 内核不支持原生屏幕覆盖 (${method})，CSS 媒体查询可能与页面指纹不同`);
        }
      };
      await common('emulation.setScreenSettingsOverride', { screenArea: { width, height } },
        (method, params) => applyDisplay(method, { contexts: contextIds, ...params }));
      await common('browsingContext.setViewport', { devicePixelRatio }, async (method, params) => {
        for (const context of contextIds) await applyDisplay(method, { context, ...params });
      });
    }
    // On Firefox 160, emulation.setLocaleOverride reduces Accept-Language
    // to one tag. Preserve the native language list. Regional formats use
    // the launch preferences and an available system locale on Linux.
    if (position) {
      // There is no safe host-location fallback when the configured position cannot be delivered.
      await scoped('emulation.setGeolocationOverride', { coordinates: position });
    }
    // A tab can disappear while an optional command is in flight. Publish
    // degraded settings only for a context that completed setup.
    signal?.throwIfAborted();
    for (const message of setupWarnings) reportWarning(message);
  };
  // The same context owns setup and all subsequent managed navigations.
  // A destruction event must also retire an outstanding delivery probe.
  const pendingContexts = new Map();
  const initialEmulation = applyEmulation(topLevelContexts, 'initial', undefined, defaultOnly);
  const initialTabs = contexts.map(({ context, userContext }) => {
    const controller = new AbortController();
    pendingContexts.set(context, { task: initialEmulation, userContext, controller });
    return { context, signal: controller.signal };
  });
  await initialEmulation;
  const ensureContext = (context, label, userContext) => {
    let owner = pendingContexts.get(context);
    if (!owner) {
      owner = { controller: new AbortController(), announced: false };
      const { signal } = owner.controller;
      owner.task = Promise.resolve().then(() => applyEmulation([context], label, signal, userContext === 'default'));
      pendingContexts.set(context, owner);
      // A navigation can arrive after contextDestroyed. Retire its failed
      // task even when there will be no further destruction notification.
      // An overlapping contextCreated still owns its normal failure check.
      owner.task.catch(() => {
        if (!owner.announced && pendingContexts.get(context) === owner) pendingContexts.delete(context);
      });
    }
    if (label === 'new-context') {
      owner.announced = true;
      owner.userContext ??= userContext;
    }
    return owner;
  };
  // Batch failures awaiting a tree, but never reuse a snapshot requested
  // before the failure. Keep at most one query in flight per connection.
  let treeIdle = Promise.resolve(), queuedTree;
  const waitingContexts = [];
  const freshContextTree = (context, task) => {
    waitingContexts.push([context, task]);
    if (!queuedTree) {
      queuedTree = treeIdle.then(() => {
        queuedTree = null;
        const needed = waitingContexts.some(([id, ready]) => pendingContexts.get(id)?.task === ready);
        waitingContexts.length = 0;
        if (!needed) return null;
        return connection.command('browsingContext.getTree', { maxDepth: 0 }, 2000);
      }).catch(() => null);
      treeIdle = queuedTree.then(() => {});
    }
    return queuedTree;
  };
  let preload;
  if (!extensionDocuments) {
    const registration = await connection.command('script.addPreloadScript', { functionDeclaration: `() => {\n${source}\n}` });
    if (!registration.script) throw new Error('Firefox did not register the fingerprint preload script');
    preload = registration.script;
  }
  // Firefox 159 and 162 enumerate live Workers, but script.evaluate
  // resolves only window realms. Each failed lookup fans out to every
  // frame. Once the combined extension is active, keep this session
  // off that path, even if another client subscribes to realm events.
  const workerSource = extensionDocuments ? null : buildWorkerInjectionScript(fingerprint);
  const previousEvent = connection.onEvent;
  // Large fallback evaluations must leave room on BiDi for navigation
  // and liveness checks. A short-lived Worker may finish in the queue.
  const evaluations = new BoundedWorkQueue({ concurrency: 8, maxQueued: 256, waitMs: 8000 });
  const pendingWorkers = new Map();
  const setupWorker = async (event, conn) => {
    const id = event.params.realm;
    if (!id || pendingWorkers.has(id)) return previousEvent?.(event, conn);
    const owner = new AbortController();
    pendingWorkers.set(id, owner);
    try {
      await previousEvent?.(event, conn);
      try {
        await evaluations.run(owner.signal, () => {
          if (!conn.closed) return evaluateBidi(conn, { realm: id }, workerSource, { signal: owner.signal });
        });
      } catch (error) {
        // Firefox 162 may serialize the missing realm lookup as a remote
        // TypeError. Never discard an arbitrary script or protocol failure.
        const missingRealm = owner.signal.aborted || error.code === 'no such realm'
          || (error.code === 'no such frame' && error.message === `Realm with id ${id} not found`)
          || (error.code === 'unknown error' && error.message === `TypeError: can't access property "context", realm is null`);
        if (!missingRealm) {
          // An optional diagnostic hook must not take down unrelated tabs.
          try { await options.onWorkerError?.(error); } catch (_) {}
        }
      }
    } finally {
      if (pendingWorkers.get(id) === owner) pendingWorkers.delete(id);
    }
  };
  connection.onEvent = async (event, conn) => {
    const realm = event.params;
    if (workerSource && event.method === 'script.realmDestroyed') {
      const owner = pendingWorkers.get(realm?.realm);
      pendingWorkers.delete(realm?.realm);
      owner?.abort();
    }
    if (workerSource && event.method === 'script.realmCreated' && /worker$/.test(realm?.type || '')) return setupWorker(event, conn);
    // Child frames inherit top-level native settings; the emulation commands do
    // not accept frame contexts. Reserve the task before awaiting other listeners.
    const contextReady = event.method === 'browsingContext.contextCreated' && realm?.context && realm.parent == null
      ? ensureContext(realm.context, 'new-context', realm.userContext).task : null;
    if (event.method === 'browsingContext.contextDestroyed') {
      const owner = pendingContexts.get(realm?.context);
      pendingContexts.delete(realm?.context);
      owner?.controller.abort(Object.assign(new Error('Firefox tab closed'), { code: 'no such frame' }));
    }
    await previousEvent?.(event, conn);
    if (contextReady) {
      try {
        await contextReady;
      } catch (error) {
        // A user can close the tab before a scoped command replies. The
        // destruction event may follow the failed command on the wire.
        if (pendingContexts.get(realm.context)?.task !== contextReady) return;
        // A discarded renderer may report an unknown error or never
        // acknowledge a command. A timeout alone cannot prove the tab is
        // gone. Only a fresh, valid tree may retire the failed setup.
        if (isMissingContext(error) || error?.code === 'unknown error'
            || error?.code === 'timeout' || error?.code === 'BIDI_COMMAND_TIMEOUT') {
          const tree = await freshContextTree(realm.context, contextReady);
          if (pendingContexts.get(realm.context)?.task !== contextReady) return;
          if (Array.isArray(tree?.contexts) && tree.contexts.every(entry =>
            typeof entry?.context === 'string' && entry.context.trim() && entry.context !== realm.context)) {
            pendingContexts.delete(realm.context);
            return;
          }
        }
        throw error;
      }
    }
  };
  const events = ['browsingContext.contextCreated', 'browsingContext.contextDestroyed'];
  if (workerSource) events.push('script.realmCreated', 'script.realmDestroyed');
  await connection.command('session.subscribe', { events });
  const probe = buildDocumentDeliveryProbe(fingerprint);
  // An explicitly navigated top-level blank has no matching parent origin.
  // Check its URL inside the same evaluation so a racing navigation cannot
  // receive a late install in place of document-start delivery.
  const blankProbe = extensionDocuments ? `(() => {
    if (/^about:(?:blank|srcdoc)(?:[?#]|$)/i.test(location.href)) {
      ${source}
    }
    return ${probe};
  })()` : probe;
  const inspectDocument = async (context, expression, signal) => {
    signal.throwIfAborted();
    const live = await evaluateBidi(connection, { context }, expression, { signal });
    signal.throwIfAborted();
    const verified = evaluateFingerprintDelivery(profile, fingerprint, live, { strict: true });
    if (!verified.ok) throw new Error('Firefox 指纹交付校验失败：' + verified.mismatches.map((m) => m.message).join('; '));
    for (const warning of verified.warnings) reportWarning(warning);
  };
  const verifyDocument = (context, blank, signal) =>
    inspectDocument(context, blank ? blankProbe : extensionDocuments ? probe : LIVE_PROBE_EXPRESSION, signal);
  for (const { context, signal } of initialTabs) {
    signal.throwIfAborted();
    await evaluateBidi(connection, { context }, source, { signal });
    await inspectDocument(context, probe, signal);
  }
  // The primary tab can close during a sibling's probe. Do not publish
  // its context as the startup navigation target after it has gone.
  initialTabs[0].signal.throwIfAborted();
  // Gecko keys native permissions by both container and origin. Keep
  // in-flight writes outside the bounded history so they cannot be evicted.
  const permissions = new BoundedLru({ maxEntries: 256, maxBytes: 128 * 1024, sizeOf: () => 0 });
  const pendingPermissions = new Map();
  const prepareNavigation = async (context, url, signal) => {
    if (permission === 'prompt' || !['http:', 'https:'].includes(url.protocol)) return;
    const owner = pendingContexts.get(context);
    if (!owner) throw new Error('Firefox 标签已关闭，无法设置容器定位权限');
    // Managed navigation can beat contextCreated. Never guess the default
    // container or reuse a reply for a tab that was destroyed meanwhile.
    if (reportsUserContexts && (typeof owner.userContext !== 'string' || !owner.userContext.trim())) {
      const tree = await connection.command('browsingContext.getTree', { root: context, maxDepth: 0 }, signal && { signal });
      signal?.throwIfAborted();
      const scope = tree?.contexts?.find(tab => tab?.context === context)?.userContext;
      if (pendingContexts.get(context) !== owner || typeof scope !== 'string' || !scope.trim()
          || (owner.userContext && owner.userContext !== scope)) {
        throw new Error('无法确认 Firefox 标签所属容器，已取消定位权限设置');
      }
      owner.userContext = scope;
    }
    const { origin } = url;
    const { userContext } = owner;
    const key = JSON.stringify([userContext || 'default', origin]);
    if (permissions.get(key)) return;
    let setting = pendingPermissions.get(key);
    if (!setting) {
      setting = connection.command('permissions.setPermission', {
        descriptor: { name: 'geolocation' }, state: permission, origin,
        ...(userContext && userContext !== 'default' && { userContext }),
      }).then(() => permissions.set(key, true)).finally(() => pendingPermissions.delete(key));
      pendingPermissions.set(key, setting);
    }
    await setting;
  };
  // Firefox's extension document_start does not cover standalone local
  // files. Scope the original BiDi registration to that tab and navigation.
  // Await the registration even on cancellation so a late ID is retired.
  const withFilePreload = extensionDocuments ? async (context, navigate) => {
    const { script } = await connection.command('script.addPreloadScript', {
      contexts: [context], functionDeclaration: `() => {
        if (location.protocol === 'file:') {
          ${source}
        }
      }`,
    });
    if (!script) throw new Error('Firefox did not register the local file preload script');
    try {
      return await navigate();
    } finally {
      if (!connection.closed) {
        try { await connection.command('script.removePreloadScript', { script }); }
        catch (error) {
          if (!connection.closed && error.code !== 'no such script') throw error;
        }
      }
    }
  } : null;
  contextEmulation.set(connection, { ensureContext, prepareNavigation, verifyDocument, withFilePreload });
  return {
    context: contexts[0].context, preload, warnings,
    capabilities: {
      engine: 'firefox', cdp: false, bidi: true, fingerprintDelivery: true,
      fingerprintVerification: true, runtimeInjection: true, documentStartInjection: true,
      documentDelivery: extensionDocuments ? 'extension' : 'bidi',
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

async function navigateFirefoxContext(connection, context, url, { wait = 'complete', timeout = 15000, onNavigationError, signal: callerSignal } = {}) {
  callerSignal?.throwIfAborted();
  const policy = contextEmulation.get(connection);
  if (!policy) throw new Error('Firefox fingerprint initialization is required before navigation');
  if (!context) throw new Error('Firefox did not create a browsing context');
  const destination = new URL(url);
  const owner = policy.ensureContext(context, 'navigation');
  // Setup and permission writes may serve other callers. Cancel only this
  // wait on shared work, but drop the private navigation and probe commands.
  const lifetime = owner.controller.signal;
  const signal = callerSignal ? AbortSignal.any([lifetime, callerSignal]) : lifetime;
  await waitForLaunchProbe(owner.task, signal);
  signal.throwIfAborted();
  await waitForLaunchProbe(policy.prepareNavigation(context, destination, signal), signal);
  signal.throwIfAborted();
  const navigate = (destinationUrl, state, budget) => {
    signal.throwIfAborted();
    const send = () => {
      signal.throwIfAborted();
      return connection.command('browsingContext.navigate', { context, url: destinationUrl, wait: state }, { timeout: budget, signal });
    };
    const request = policy.withFilePreload && destinationUrl.startsWith('file:')
      ? policy.withFilePreload(context, send) : send();
    return waitForLaunchProbe(request, signal);
  };
  let result;
  try {
    result = await navigate(destination.href, wait, timeout);
  } catch (error) {
    signal.throwIfAborted();
    // File navigation also issues registration and removal commands.
    // Their failures must not trigger the slow-page recovery path.
    if (error.method && error.method !== 'browsingContext.navigate') throw error;
    if (onNavigationError && destination.href !== 'about:blank'
        && (error.code === 'timeout' || error.message === 'BiDi timeout: browsingContext.navigate')) {
      const recovered = await navigate('about:blank', 'interactive', 4000);
      signal.throwIfAborted();
      if (recovered?.url !== 'about:blank') throw error;
      await waitForLaunchProbe(policy.verifyDocument(context, true, signal), signal);
      signal.throwIfAborted();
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
  signal.throwIfAborted();
  if (blank || loaded.protocol !== 'about:') await waitForLaunchProbe(policy.verifyDocument(context, blank, signal), signal);
  signal.throwIfAborted();
  return result;
}

async function navigateFirefoxStartup(connection, context, urls, { onNavigationError, signal } = {}) {
  if (!contextEmulation.has(connection)) throw new Error('Firefox fingerprint initialization is required before navigation');
  urls = [...new Set(urls.map(startupNavigationUrl).filter(Boolean))];
  await runStartupNavigations(urls, async (url, index, navigationSignal) => {
    const target = index === 0 ? context : (await waitForLaunchProbe(
      connection.command('browsingContext.create', { type: 'tab' }, { signal: navigationSignal }), navigationSignal)).context;
    // Explicitly navigate the new tab to a local document so its preload and
    // native settings are verified before starting the site's request.
    if (index > 0 && url !== 'about:blank') {
      await navigateFirefoxContext(connection, target, 'about:blank', { wait: 'interactive', signal: navigationSignal });
    }
    await navigateFirefoxContext(connection, target, url, { wait: 'interactive', onNavigationError, signal: navigationSignal });
  }, signal);
}

module.exports = { buildFirefoxFingerprint, initializeFirefoxFingerprint, navigateFirefoxContext, navigateFirefoxStartup };
