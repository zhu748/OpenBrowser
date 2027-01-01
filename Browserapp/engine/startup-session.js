'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const cdp = require('../cdp');
const { setTimeout: delay } = require('node:timers/promises');
const { waitForLaunchProbe } = require('./launch-preparation');
const { writeRawAtomically } = require('./state-storage');
const { isChildExited } = require('./browser-candidates');
const { assertSafeProfileChild } = require('../automation/isolation');
const SESSION_FILE = 'OpenBrowserSession.json';
const MAX_SESSION_URLS = 100;
const DEVTOOLS_PAGE_PATH = '/devtools/page/';

function startupNavigationUrl(value) {
  const raw = String(value || '').trim();
  if (!raw || raw.startsWith('-') || /[\u0000-\u001f]/.test(raw)) return null;
  const authority = /^(localhost|[\w-]+(?:\.[\w-]+)+|\[[\da-f:.]+\])(?::\d+)?(?:[/?#]|$)/i.exec(raw);
  if (authority && !/\s/.test(raw)) {
    const local = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i.test(authority[1]);
    try { return new URL((local ? 'http://' : 'https://') + raw).href; } catch (_) { return null; }
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
    if (!/^(https?|file|about):/i.test(raw)) return null;
    try { return new URL(raw).href; } catch (_) { return null; }
  }
  return 'https://www.google.com/search?q=' + encodeURIComponent(raw);
}

function isRestorableSessionUrl(url) {
  return typeof url === 'string' && url.length <= 8192 && /^(https?:\/\/|file:\/\/|about:blank$)/i.test(url);
}

function sessionUrls(values) {
  return [...new Set((Array.isArray(values) ? values : []).filter(isRestorableSessionUrl))].slice(0, MAX_SESSION_URLS);
}

async function readDeferredSessionUrls(root) {
  try {
    const file = path.join(root, SESSION_FILE);
    if ((await fs.stat(file)).size > 1024 * 1024) return [];
    return sessionUrls(JSON.parse(await fs.readFile(file, 'utf8')).urls);
  } catch (_) { return []; }
}

async function preserveLegacySession(root, engine = 'chromium') {
  const candidates = engine === 'firefox'
    ? ['sessionstore.jsonlz4', 'sessionstore.json', 'sessionstore-backups']
    : ['Default/Sessions', 'Default/Current Session', 'Default/Current Tabs', 'Default/Last Session', 'Default/Last Tabs'];
  const parent = path.join(root, 'OpenBrowserLegacySessions');
  const backup = path.join(parent, engine);
  const manifest = await assertSafeProfileChild(root, path.join(backup, 'manifest.json'));
  let saved;
  try {
    saved = await fs.readFile(manifest, 'utf8');
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (saved !== undefined) {
    const archive = JSON.parse(saved);
    if (archive?.version !== 1 || archive.engine !== engine || !Array.isArray(archive.files)
        || !archive.files.length || archive.files.some((name) => !candidates.includes(name))) {
      throw new Error('Invalid legacy session archive');
    }
    for (const name of archive.files) {
      await assertSafeProfileChild(root, path.join(backup, name), { allowMissing: false });
    }
    return null;
  }
  const available = [];
  for (const name of candidates) {
    try {
      const source = await assertSafeProfileChild(root, path.join(root, name), { allowMissing: false });
      available.push({ name, source });
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  if (!available.length) return null;
  await fs.mkdir(parent, { recursive: true, mode: 0o700 });
  const temporary = await fs.mkdtemp(path.join(parent, `.${engine}-`));
  try {
    for (const { name, source } of available) {
      const destination = path.join(temporary, name);
      await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
      await fs.cp(source, destination, { recursive: true, dereference: false });
    }
    await fs.writeFile(path.join(temporary, 'manifest.json'), JSON.stringify({
      version: 1, engine, files: available.map(({ name }) => name),
    }), { mode: 0o600 });
    await fs.rename(temporary, backup);
    return backup;
  } finally { await fs.rm(temporary, { recursive: true, force: true }); }
}

function canSaveDeferredSession(item) {
  // A child can exit before the startup catch marks delivery as blocked.
  // Preserve the previous session until launch has finished opening its tabs.
  return Boolean(item?.root && item.fingerprint && !item.startupPending && !item.verificationBlocked);
}

function hasCompleteSessionTabs(tabs) {
  return Array.isArray(tabs) && tabs.length > 0 && tabs.every(tab => typeof tab?.url === 'string' && tab.url);
}

function rememberSessionTabs(item, tabs, revision) {
  if (item.sessionTabRevision !== revision || !hasCompleteSessionTabs(tabs)) return false;
  if (tabs.every(tab => tab.id)) {
    const targets = item.sessionTabUrlsByTarget ||= new Map();
    targets.clear();
    for (const tab of tabs) targets.set(tab.id, isRestorableSessionUrl(tab.url) ? tab.url : '');
  } else {
    item.sessionTabUrlsByTarget?.clear();
    item.sessionUrls = tabs.map(tab => isRestorableSessionUrl(tab.url) ? tab.url : '');
  }
  return true;
}

function observeSessionTab(item, info) {
  if (info?.type !== 'page' || info.subtype || !info.targetId || typeof info.url !== 'string' || !info.url) return;
  const targets = item.sessionTabUrlsByTarget ||= new Map();
  const url = isRestorableSessionUrl(info.url) ? info.url : '';
  if (targets.get(info.targetId) === url || (!targets.has(info.targetId) && targets.size >= MAX_SESSION_URLS)) return;
  // Chromium emits navigation updates between watchdog polls. Keep them until
  // a nonempty list confirms which tabs remain after a close.
  targets.set(info.targetId, url);
  item.sessionTabRevision = (item.sessionTabRevision || 0) + 1;
}

function canReadSessionTabs(item) {
  if (!canSaveDeferredSession(item) || (item.child && isChildExited(item.child))) return false;
  if (item.engine === 'firefox') return Boolean(item.bidiConnection && !item.bidiConnection.closed);
  // The owned browser socket can close before the child exit event arrives.
  return Boolean(item.port && !item.cdpConnection?.closed && !item.workerFingerprintConnection?.closed);
}

async function captureDeferredSessionUrls(item) {
  if (!canReadSessionTabs(item)) return false;
  const revision = item.sessionTabRevision;
  let tabs;
  try {
    if (item.engine === 'firefox') {
      tabs = (await item.bidiConnection.command('browsingContext.getTree', { maxDepth: 0 }, 1500)).contexts;
    } else {
      const signal = AbortSignal.timeout(1500);
      const readTabs = () => cdp.tabs(item.port, { timeoutMs: 1500, signal });
      tabs = await readTabs();
      // Chromium briefly reports an empty URL while a navigation commits.
      if (tabs.length && !hasCompleteSessionTabs(tabs)) {
        await delay(50, undefined, { signal });
        if (!canReadSessionTabs(item)) return false;
        tabs = await readTabs();
      }
    }
  } catch (_) { return false; }
  // The original browser could exit while the list is being read.
  if (!canReadSessionTabs(item)) return false;
  return rememberSessionTabs(item, tabs, revision);
}

async function saveDeferredSession(item, isInternalUrl = () => false) {
  if (!canSaveDeferredSession(item)) return;
  // After the last tab closes, an empty or failed query cannot describe the
  // session the user just closed. Keep the last observed nonempty tab list.
  await (item.stopSessionCapture || captureDeferredSessionUrls(item));
  const urls = item.sessionTabUrlsByTarget?.size ? [...item.sessionTabUrlsByTarget.values()] : item.sessionUrls;
  if (!canSaveDeferredSession(item) || !urls?.length) return;
  await writeRawAtomically(path.join(item.root, SESSION_FILE), JSON.stringify({ version: 1, urls: sessionUrls(urls).filter((url) => !isInternalUrl(url)) }), 0o600);
}

function reportStartupNavigationError(engine, profileId, error, lifecycleGeneration) {
  engine.emit?.({ type: 'profile-start-page-warning', id: profileId,
    lifecycleGeneration, message: `启动网址加载失败：${error}` });
}

async function navigateStartupDocument(tab, url, { onNavigationError, assertReady, timeout = 15000, signal } = {}) {
  signal?.throwIfAborted();
  if (!tab?.webSocketDebuggerUrl) throw new Error('启动标签页调试连接不可用');
  const ready = Promise.withResolvers();
  ready.promise.catch(() => {});
  const completed = new Set();
  let navigating = false, target, timer;
  let connection;
  const cancel = () => {
    ready.reject(signal.reason);
    connection?.close();
  };
  signal?.addEventListener('abort', cancel, { once: true });
  const opening = cdp.connect(tab.webSocketDebuggerUrl, {
    signal,
    onEvent(event) {
      if (!navigating || event.method !== 'Page.lifecycleEvent') return;
      const { frameId, loaderId, name } = event.params || {};
      if (name !== 'DOMContentLoaded' || !frameId || !loaderId) return;
      const key = `${frameId}:${loaderId}`;
      if (target === key) ready.resolve();
      // The event can arrive before the Page.navigate response supplies its IDs.
      else if (!target && completed.size < 256) completed.add(key);
    },
    onDisconnect: ready.reject,
  }).then(opened => {
    connection = opened;
    if (signal?.aborted) opened.close();
    return opened;
  });
  const navigationTimeout = new Error('启动页面等待 DOMContentLoaded 超时');
  try {
    await waitForLaunchProbe(opening, signal);
    signal?.throwIfAborted();
    await connection.command('Page.enable');
    await connection.command('Page.setLifecycleEventsEnabled', { enabled: true });
    signal?.throwIfAborted();
    assertReady?.();
    navigating = true;
    timer = setTimeout(() => ready.reject(navigationTimeout), timeout);
    const result = await connection.command('Page.navigate', { url }, { timeout });
    signal?.throwIfAborted();
    if (result.errorText) {
      if (!onNavigationError) throw new Error(result.errorText);
      onNavigationError(result.errorText);
      return;
    }
    if (!result.frameId) throw new Error('启动导航缺少页面标识');
    // Same-document navigations and downloads do not create a new document.
    if (!result.loaderId || result.isDownload) return;
    target = `${result.frameId}:${result.loaderId}`;
    if (completed.has(target)) ready.resolve();
    await ready.promise;
  } catch (error) {
    signal?.throwIfAborted();
    if (!onNavigationError || (error !== navigationTimeout && error?.message !== 'CDP timeout: Page.navigate')) throw error;
    // The caller still verifies the current document before publishing readiness.
    await connection.command('Page.stopLoading', {}, { timeout: 3000 });
    signal?.throwIfAborted();
    onNavigationError(navigationTimeout.message);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
    if (!signal?.aborted) connection?.close();
  }
}

async function runStartupNavigations(urls, navigate, signal) {
  signal?.throwIfAborted();
  const group = new AbortController();
  const navigationSignal = signal ? AbortSignal.any([signal, group.signal]) : group.signal;
  let next = 0;
  const run = async () => {
    while (!navigationSignal.aborted && next < urls.length) {
      const index = next++;
      try { await navigate(urls[index], index, navigationSignal); }
      catch (error) { group.abort(error); }
    }
  };
  // A completed tab frees a slot even when another tab is still loading.
  await Promise.all(Array.from({ length: Math.min(urls.length, 3) }, run));
  navigationSignal.throwIfAborted();
}

function trackStartupTabs(item) {
  const waiting = new Map();
  const destroyed = new Set();
  let disconnected = false;
  const notReady = () => new Error('新标签页指纹未就绪，已停止打开启动网址');

  return {
    async wait(targetId, signal) {
      signal.throwIfAborted();
      if (disconnected || destroyed.has(targetId) || item.cleanedUp || item.stopping) throw notReady();
      if (item.fpAppliedTargets?.has(targetId)) return;
      const ready = Promise.withResolvers();
      waiting.set(targetId, ready);
      // A completed installation may still be awaiting the acknowledgement
      // of its final resume. Honor its original deadline once. A replacement
      // session cannot renew that wait or make the target ready by itself.
      const expire = () => ready.reject(notReady());
      let timer = setTimeout(() => {
        const now = performance.now();
        for (const state of item.fingerprintSessionStates?.values() || []) {
          if (state.targetId === targetId && !state.reason && state.connection === item.workerFingerprintConnection
              && state.startupResumeDeadline > now) {
            timer = setTimeout(expire, Math.ceil(state.startupResumeDeadline - now));
            return;
          }
        }
        expire();
      }, 10000);
      try { await waitForLaunchProbe(ready.promise, signal); }
      finally {
        clearTimeout(timer);
        waiting.delete(targetId);
      }
    },
    ready(targetId) { waiting.get(targetId)?.resolve(); },
    destroyed(targetId) {
      // Target events can precede the CreateTarget response.
      if (destroyed.size >= 256) destroyed.delete(destroyed.values().next().value);
      destroyed.add(targetId);
      waiting.get(targetId)?.reject(notReady());
    },
    disconnect() {
      disconnected = true;
      for (const ready of waiting.values()) ready.reject(notReady());
    },
  };
}

function standardPageEndpoint(tab) {
  try {
    const endpoint = new URL(tab.webSocketDebuggerUrl);
    // Derive new page sockets only for the standard route observed on this browser.
    if ((endpoint.protocol === 'ws:' || endpoint.protocol === 'wss:') && !endpoint.search && !endpoint.hash
      && endpoint.pathname === DEVTOOLS_PAGE_PATH + encodeURIComponent(tab.id)) return endpoint;
  } catch (_) { /* Use the advertised tab listing for other endpoints. */ }
}

async function openVerifiedStartupTabs(engine, item, urls, { signal } = {}) {
  signal?.throwIfAborted();
  const targets = [...new Set(urls.map(startupNavigationUrl).filter(Boolean))];
  if (!targets.length) return;
  // A successful CDP command can still return a network error for the page.
  const warn = error => reportStartupNavigationError(engine, item.profile?.id, error, item.lifecycleGeneration);
  const first = await engine.keepDefaultTab(item.port, targets[0], {
    strict: true, prepareOnly: true, verifiedTargets: item.fpAppliedTargets, signal,
  });
  const connection = item.workerFingerprintConnection;
  const unavailable = () => new Error('启动标签页不可用或指纹校验已失效');
  if (targets.length > 1 && typeof connection?.command !== 'function') throw unavailable();
  const assertActive = () => {
    if (item.stopping || item.cleanedUp || connection?.closed || item.workerFingerprintConnection !== connection) throw unavailable();
  };
  const assertReady = targetId => {
    assertActive();
    if (!targetId || !item.fpAppliedTargets?.has(targetId)) throw unavailable();
  };
  assertReady(first?.id);
  const readiness = targets.length > 1 ? trackStartupTabs(item) : null;
  const endpoint = readiness ? standardPageEndpoint(first) : null;
  if (readiness) item.startupTabReadiness = readiness;
  try {
    await runStartupNavigations(targets, async (url, index, navigationSignal) => {
      let tab = first;
      if (index > 0) {
        assertActive();
        const creating = connection.command('Target.createTarget', { url: 'about:blank' }, { signal: navigationSignal });
        const { targetId } = await waitForLaunchProbe(creating, navigationSignal);
        if (typeof targetId !== 'string' || !targetId) throw new Error('内核未返回启动标签页标识');
        await readiness.wait(targetId, navigationSignal);
        navigationSignal.throwIfAborted();
        tab = endpoint
          ? { id: targetId, webSocketDebuggerUrl: new URL(DEVTOOLS_PAGE_PATH + encodeURIComponent(targetId), endpoint).href }
          : (await cdp.tabs(item.port, { signal: navigationSignal })).find(value => value.id === targetId);
      }
      assertReady(tab?.id);
      await navigateStartupDocument(tab, url, {
        onNavigationError: warn, assertReady: () => assertReady(tab.id), signal: navigationSignal,
      });
    }, signal);
  } finally {
    if (readiness && item.startupTabReadiness === readiness) delete item.startupTabReadiness;
  }
}

module.exports = { sessionUrls, startupNavigationUrl, readDeferredSessionUrls, preserveLegacySession,
  rememberSessionTabs, observeSessionTab, captureDeferredSessionUrls, saveDeferredSession, navigateStartupDocument,
  openVerifiedStartupTabs, reportStartupNavigationError, runStartupNavigations };
