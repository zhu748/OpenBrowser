const http = require('http');
const { PersistentConnection } = require('./network/cdp-connection');

function request(url, method = 'GET', options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 5000;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    const finish = (error, body) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(body);
    };
    const req = http.request(url, { method, timeout: timeoutMs, signal: options.signal }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        body += chunk;
        if (body.length > 32 * 1024 * 1024) req.destroy(new Error('CDP HTTP response too large'));
      });
      res.on('end', () => {
        if (res.statusCode >= 400) finish(new Error(`CDP HTTP ${res.statusCode}: ${body.slice(0, 200)}`));
        else finish(null, body);
      });
      res.on('error', (error) => finish(error));
      res.on('close', () => {
        if (!res.complete) finish(new Error('CDP HTTP response aborted'));
      });
    });
    const expire = () => req.destroy(new Error('CDP HTTP timeout'));
    // An inactivity timeout alone is reset by every partial chunk. The absolute
    // deadline also bounds peers that keep dripping bytes without completing.
    timer = setTimeout(expire, timeoutMs);
    req.on('timeout', expire);
    req.on('error', (error) => finish(error));
    req.end();
  });
}

async function json(url, method = 'GET', options = {}) {
  return JSON.parse(await request(url, method, options));
}

function normalizeCommandTimeout(options) {
  const parsed = Number(options?.timeout ?? options);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 6000;
}

// One-shot transport: opens a dedicated socket per command and closes it on settle.
// Kept as the fallback for pool overflow and as a reference for behaviour parity.
function callDedicated(webSocketUrl, method, params = {}, options = 6000, __deadline = null) {
  const signal = options?.signal;
  if (signal?.aborted) return Promise.reject(signal.reason);
  const deadline = __deadline ?? performance.now() + normalizeCommandTimeout(options);
  if (performance.now() >= deadline) return Promise.reject(new Error(`CDP timeout: ${method}`));
  return new Promise((resolve, reject) => {
    if (typeof WebSocket !== 'function') return reject(new Error('WebSocket API is unavailable in this host runtime'));
    const id = Math.floor(Math.random() * 1_000_000_000);
    const socket = new WebSocket(webSocketUrl);
    let settled = false;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      try { socket.close(); } catch (_) {}
      fn(arg);
    };
    const abort = () => finish(reject, signal.reason);
    const timer = setTimeout(() => finish(reject, new Error(`CDP timeout: ${method}`)), Math.max(0, Math.ceil(deadline - performance.now())));
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) { abort(); return; }
    socket.addEventListener('open', () => {
      if (settled) return;
      if (performance.now() >= deadline) return finish(reject, new Error(`CDP timeout: ${method}`));
      try {
        const payload = JSON.stringify({ id, method, params });
        if (settled) return;
        if (performance.now() >= deadline) return finish(reject, new Error(`CDP timeout: ${method}`));
        socket.send(payload);
      }
      catch (error) { finish(reject, error instanceof Error ? error : new Error(`CDP send failed: ${method}`)); }
    });
    socket.addEventListener('message', (event) => {
      let value;
      try { value = JSON.parse(String(event.data)); } catch (_) { return; }
      if (!value || typeof value !== 'object') return;
      if (value.id !== id) return;
      if (performance.now() >= deadline) return finish(reject, new Error(`CDP timeout: ${method}`));
      if (value.error) finish(reject, new Error(value.error.message || `CDP error: ${method}`));
      else finish(resolve, value.result || {});
    });
    socket.addEventListener('error', () => finish(reject, new Error(`CDP socket error: ${method}`)));
    // Without this, a target that closes before replying leaves the caller hanging until
    // the full timeout elapses instead of failing fast.
    socket.addEventListener('close', () => finish(reject, new Error(`CDP socket closed before response: ${method}`)));
  });
}

// --- Command connection pool -------------------------------------------------
// Every cdp.call() used to pay a full WebSocket+TCP handshake per command. RPA human
// typing alone dispatches 2-3 connections per keystroke, and engine injection fans out
// over every open tab. The pool keeps one PersistentConnection per webSocketDebuggerUrl,
// multiplexes concurrent commands over it (id-keyed, see PersistentConnection), evicts on
// disconnect, and reaps idle sockets so tab teardowns do not leak. POOL_MAX is sized for
// live-sync fleets (windows x tabs) plus RPA and engine injection sharing the same pool;
// at the old cap of 16 a 20-tab sync session degenerated every extra target back to the
// per-command handshake the pool exists to remove. Idle reaping (30s) still bounds it.
const POOL_MAX = 64;
let POOL_IDLE_MS = 30_000;
const callPool = new Map(); // webSocketUrl -> entry { conn, openPromise, inFlight, dead, diedAt, lastUsed, idleTimer }

function poolEvict(url, entry) {
  const current = callPool.get(url);
  if (entry && current !== entry) return; // stale entry; someone else owns the slot
  callPool.delete(url);
  if (entry?.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
}

function poolEntryDead(url, entry, error) {
  if (entry.dead) return;
  entry.dead = true;
  entry.error = error;
  poolEvict(url, entry);
}

function armIdleTimer(url, entry) {
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  entry.idleTimer = setTimeout(() => {
    entry.idleTimer = null;
    if (entry.inFlight > 0) {
      armIdleTimer(url, entry); // busy again; re-check later
      return;
    }
    poolEvict(url, entry);
    try { entry.conn?.close(); } catch (_) {}
  }, POOL_IDLE_MS);
  // Never let a reaper hold the host process open (Electron main / plain Node).
  if (typeof entry.idleTimer.unref === 'function') entry.idleTimer.unref();
}

function poolAcquire(webSocketUrl, timeout) {
  const existing = callPool.get(webSocketUrl);
  if (existing && !existing.dead && !existing.conn?.closed) {
    // LRU refresh: Map preserves insertion order, re-insert to become newest.
    callPool.delete(webSocketUrl);
    callPool.set(webSocketUrl, existing);
    return existing;
  }
  // Stale entry (disconnected or externally closed without eviction): drop it.
  if (existing) poolEntryDead(webSocketUrl, existing, existing.error || new Error('CDP pooled connection stale'));

  // Hard cap: drop dead weight, then the oldest idle entry; if everything is busy,
  // signal overflow so the caller falls back to a dedicated one-shot connection
  // (the exact pre-pool cost) instead of blocking or evicting in-flight sockets.
  for (const [url, entry] of [...callPool]) {
    if (entry.dead) poolEvict(url, entry);
  }
  if (callPool.size >= POOL_MAX) {
    let victim = null;
    for (const [url, entry] of callPool) {
      if (entry.inFlight === 0) { victim = [url, entry]; break; }
    }
    if (victim) {
      poolEvict(victim[0], victim[1]);
      try { victim[1].conn?.close(); } catch (_) {}
    } else {
      return null; // overflow: all pooled sockets are in flight
    }
  }

  const entry = {
    conn: null,
    openPromise: null,
    inFlight: 0,
    dead: false,
    lastUsed: Date.now(),
    idleTimer: null,
  };
  const conn = new PersistentConnection(webSocketUrl, {
    onDisconnect: (error) => poolEntryDead(webSocketUrl, entry, error),
  });
  entry.conn = conn;
  // The physical handshake outlives short callers. Their own deadline races
  // the shared promise; a later long waiter must not inherit a 15ms socket.
  entry.openPromise = conn.open(Math.max(6000, Number(timeout) || 6000)).catch((error) => {
    poolEntryDead(webSocketUrl, entry, error);
    throw error;
  });
  callPool.set(webSocketUrl, entry);
  return entry;
}

async function call(webSocketUrl, method, params = {}, options = 6000, __retried = false, __deadline = null) {
  const signal = options?.signal;
  signal?.throwIfAborted();
  if (typeof WebSocket !== 'function') {
    return Promise.reject(new Error('WebSocket API is unavailable in this host runtime'));
  }
  const deadline = __deadline ?? performance.now() + normalizeCommandTimeout(options);
  const remaining = () => Math.ceil(deadline - performance.now());
  const expired = () => new Error(`CDP timeout: ${method}`);
  if (remaining() <= 0) throw expired();
  const entry = poolAcquire(webSocketUrl, remaining());
  if (!entry) return callDedicated(webSocketUrl, method, params, options, deadline);

  // Counts the open phase too: an entry mid-handshake must not look idle to the
  // LRU overflow path below (evicting it would strand the waiter on a 6s timeout).
  entry.inFlight += 1;
  try {
    let conn = entry.conn;
    if (!conn.opened) {
      // Only the handshake needs a separate waiter. Each caller owns its
      // deadline without cutting off any other callers using this connection.
      let timer, abort;
      try {
        conn = await Promise.race([entry.openPromise, new Promise((_resolve, reject) => {
          timer = setTimeout(() => reject(expired()), Math.max(0, remaining()));
          if (signal) {
            abort = () => reject(signal.reason);
            if (signal.aborted) abort();
            else signal.addEventListener('abort', abort, { once: true });
          }
        })]);
      } catch (error) {
        signal?.throwIfAborted();
        // Retry once when setup failed before sending any command.
        if (!__retried && entry.dead && remaining() > 0) {
          return call(webSocketUrl, method, params, options, true, deadline);
        }
        throw error;
      } finally {
        clearTimeout(timer);
        if (abort) signal.removeEventListener('abort', abort);
      }
    }
    signal?.throwIfAborted();
    if (entry.dead && !__retried) {
      poolEvict(webSocketUrl, entry);
      return call(webSocketUrl, method, params, options, true, deadline);
    }
    const commandBudget = remaining();
    if (commandBudget <= 0) throw expired();
    entry.lastUsed = Date.now();
    const result = await conn.command(method, params, { timeout: commandBudget, signal });
    signal?.throwIfAborted();
    if (remaining() <= 0) throw expired();
    return result;
  } finally {
    entry.inFlight -= 1;
    entry.lastUsed = Date.now();
    if (!entry.dead) {
      if (signal?.aborted && !entry.inFlight && !entry.conn.opened) {
        poolEvict(webSocketUrl, entry);
        entry.conn.close();
      } else armIdleTimer(webSocketUrl, entry);
    }
  }
}

async function connect(webSocketUrl, options = {}) {
  const { signal } = options;
  signal?.throwIfAborted();
  const connection = new PersistentConnection(webSocketUrl, options);
  if (!signal) return connection.open(options.timeout);
  const cancel = () => connection.close();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    await connection.open(options.timeout);
    signal.throwIfAborted();
    return connection;
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

// Explicit teardown for hosts that know a browser is going away (Browser.close flows);
// disconnects also self-evict, so this is a courtesy for clean shutdown paths and tests.
// Pool semantics: if commands are still in flight on this socket, defer the close
// until they drain (bounded 200ms re-checks) instead of hard-failing them — a plain
// disconnect would have evicted + retried; the explicit close must not be worse.
function closePooledSocket(webSocketUrl) {
  const entry = callPool.get(webSocketUrl);
  if (!entry) return;
  if (entry.inFlight > 0) {
    if (entry.closePending) return;
    entry.closePending = true;
    const recheck = () => {
      const current = callPool.get(webSocketUrl);
      if (current !== entry) { // evicted/replaced meanwhile; nothing to close
        entry.closePending = false;
        return;
      }
      if (entry.inFlight > 0) {
        const timer = setTimeout(recheck, 200);
        if (typeof timer.unref === 'function') timer.unref();
        return;
      }
      entry.closePending = false;
      poolEvict(webSocketUrl, entry);
      try { entry.conn?.close(); } catch (_) {}
    };
    const first = setTimeout(recheck, 200);
    if (typeof first.unref === 'function') first.unref();
    return;
  }
  poolEvict(webSocketUrl, entry);
  try { entry.conn?.close(); } catch (_) {}
}

function closeAllPooledSockets() {
  for (const [url, entry] of [...callPool]) {
    poolEvict(url, entry);
    try { entry.conn?.close(); } catch (_) {}
  }
}

async function targets(port, options = {}) {
  const values = await json(`http://127.0.0.1:${port}/json/list`, 'GET', options);
  return values.filter((item) => item.webSocketDebuggerUrl).map((item) => ({
    id: item.id,
    type: item.type,
    title: item.title,
    url: item.url,
    webSocketDebuggerUrl: item.webSocketDebuggerUrl
  }));
}

async function tabs(port, options = {}) {
  return (await targets(port, options)).filter((item) => item.type === 'page');
}

async function browserSocket(port, options = {}) {
  const version = await json(`http://127.0.0.1:${port}/json/version`, 'GET', options);
  return version.webSocketDebuggerUrl;
}

// Opening a tab with a URL through /json/new lets Chromium commit the navigation
// before the fingerprint engine's auto-attach pause engages, so the first inline
// script can observe host values (verified on Chrome 157: direct-URL first read is
// raw, blank-then-navigate is persona). Create the target blank — the engine then
// injects while the blank document is paused — and navigate only afterwards.
async function newTab(port, url = 'about:blank') {
  const target = await json(`http://127.0.0.1:${port}/json/new?about:blank`, 'PUT');
  if (!target?.id || !target.webSocketDebuggerUrl) throw new Error('Chromium did not return a new page target');
  if (url && url !== 'about:blank') await navigateTarget(target, url);
  return target;
}

async function closeTab(port, targetId, options = {}) {
  return request(`http://127.0.0.1:${port}/json/close/${encodeURIComponent(targetId)}`, 'GET', options);
}

async function activateTab(port, targetId, options = {}) {
  return request(`http://127.0.0.1:${port}/json/activate/${encodeURIComponent(targetId)}`, 'GET', options);
}

async function firstTab(port) {
  const list = await tabs(port);
  return list.find((item) => !item.url.startsWith('chrome://') && !item.url.startsWith('edge://')) || list[0] || null;
}

// The tab the user is actually looking at, not merely the first non-internal
// one. `firstTab` kept "close others" closing the page the user was viewing
// whenever they were not on the first tab.
async function activeTab(port) {
  const list = await tabs(port);
  const candidates = list.filter((item) => item.webSocketDebuggerUrl
    && !/^(chrome|edge):/i.test(item.url || ''));
  // Short-circuit probe: at most one tab can be visible+focused, and the
  // /json/list order tends to put the most recently used tab first, so the
  // common case resolves on the first probe. The old always-parallel version
  // evaluated the focus expression in EVERY tab on every call — O(tabs) CDP
  // commands per close/navigate, multiplied again by per-environment callers.
  for (const item of candidates) {
    try {
      const result = await call(item.webSocketDebuggerUrl, 'Runtime.evaluate', {
        expression: 'document.visibilityState === "visible" && document.hasFocus()',
        returnByValue: true,
      });
      if (result.result?.value) return item;
    } catch (_) { /* probe failure: try the next candidate */ }
  }
  return candidates[0]
    || list.find((item) => !item.url.startsWith('chrome://') && !item.url.startsWith('edge://'))
    || list[0]
    || null;
}

const focusedEditableExpression = `(() => {
  const deepestActiveElement = () => {
    let value = document.activeElement;
    const seen = new Set();
    while (value && !seen.has(value)) {
      seen.add(value);
      const nested = value.shadowRoot && value.shadowRoot.activeElement;
      if (!nested) break;
      value = nested;
    }
    return value;
  };
  const element = deepestActiveElement();
  const tag = String(element?.tagName || '').toLowerCase();
  const type = String(element?.getAttribute?.('type') || '').toLowerCase();
  const rejectedInputTypes = new Set(['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit']);
  const editable = Boolean(element && !element.disabled && !element.readOnly &&
    ((tag === 'input' && !rejectedInputTypes.has(type)) || tag === 'textarea' || element.isContentEditable));
  let value = '';
  let selectionStart = null;
  let selectionEnd = null;
  if (editable) {
    value = 'value' in element ? String(element.value ?? '') : String(element.textContent ?? '');
    if (typeof element.selectionStart === 'number') selectionStart = element.selectionStart;
    if (typeof element.selectionEnd === 'number') selectionEnd = element.selectionEnd;
  }
  return { visible: document.visibilityState === 'visible', editable, tag, type, value, selectionStart, selectionEnd };
})()`;

function chooseFocusedEditable(inspected) {
  const visible = inspected.filter((item) => item.state.visible);
  if (visible.length) return visible.find((item) => item.state.editable) || null;
  return inspected.find((item) => item.state.editable) || null;
}

async function focusedEditableTab(port) {
  const list = await tabs(port);
  // Probe tabs concurrently (order preserved): a serial loop cost one CDP
  // round trip per tab on every insertText/clearFocused call — 20 tabs meant
  // 20 serial awaits before the first keystroke could land.
  const inspected = (await Promise.all(list.map(async (tab) => {
    try {
      const result = await call(tab.webSocketDebuggerUrl, 'Runtime.evaluate', { expression: focusedEditableExpression, returnByValue: true });
      return { tab, state: result.result?.value || {} };
    } catch (_) { return null; }
  }))).filter(Boolean);
  return chooseFocusedEditable(inspected);
}

function textWasInserted(before, after, text) {
  const inserted = String(text);
  if (before && Number.isInteger(before.selectionStart) && Number.isInteger(before.selectionEnd)) {
    const expected = String(before.value).slice(0, before.selectionStart) + inserted + String(before.value).slice(before.selectionEnd);
    return String(after.value) === expected;
  }
  if (!inserted) return String(after.value) === String(before?.value || '');
  return String(after.value) !== String(before?.value || '') && String(after.value).includes(inserted);
}

async function insertText(port, text) {
  const focused = await focusedEditableTab(port);
  if (!focused) throw new Error('No focused text input was found in the visible tab');
  const value = String(text);
  await call(focused.tab.webSocketDebuggerUrl, 'Input.insertText', { text: value });
  const checked = await call(focused.tab.webSocketDebuggerUrl, 'Runtime.evaluate', { expression: focusedEditableExpression, returnByValue: true });
  const after = checked.result?.value || {};
  if (!after.editable || !textWasInserted(focused.state, after, value)) throw new Error('The focused input did not accept the assigned text');
  return { success: true, targetId: focused.tab.id, title: focused.tab.title, insertedLength: value.length };
}

async function clearFocused(port) {
  const focused = await focusedEditableTab(port);
  if (!focused) throw new Error('No focused text input was found in the visible tab');
  const expression = `(() => { let e=document.activeElement;const seen=new Set();while(e&&!seen.has(e)){seen.add(e);const nested=e.shadowRoot&&e.shadowRoot.activeElement;if(!nested)break;e=nested;}if(!e)return false;if('value' in e){e.value='';e.dispatchEvent(new Event('input',{bubbles:true,composed:true}));e.dispatchEvent(new Event('change',{bubbles:true,composed:true}));return e.value==='';}if(e.isContentEditable){e.textContent='';e.dispatchEvent(new InputEvent('input',{bubbles:true,composed:true,inputType:'deleteContentBackward'}));return e.textContent==='';}return false;})()`;
  const result = await call(focused.tab.webSocketDebuggerUrl, 'Runtime.evaluate', { expression, returnByValue: true });
  if (result.result?.value !== true) throw new Error('The focused input could not be cleared');
  return { success: true, targetId: focused.tab.id, title: focused.tab.title };
}

async function navigateTarget(tab, url) {
  const result = await call(tab.webSocketDebuggerUrl, 'Page.navigate', { url }, 20000);
  if (result?.errorText && !result.isDownload) throw new Error(result.errorText);
  return { targetId: tab.id };
}

async function navigate(port, url) {
  const tab = await firstTab(port) || await newTab(port, 'about:blank');
  return navigateTarget(tab, url);
}

async function reload(port) {
  const tab = await firstTab(port);
  if (!tab) throw new Error('No page tab is available');
  await call(tab.webSocketDebuggerUrl, 'Page.reload', { ignoreCache: false });
  return { targetId: tab.id };
}

async function windowForTarget(port, targetId = null) {
  const tab = targetId
    ? (await tabs(port)).find((item) => String(item.id) === String(targetId))
    : await firstTab(port);
  if (!tab) throw new Error('No page tab is available');
  const socket = await browserSocket(port);
  const result = await call(socket, 'Browser.getWindowForTarget', { targetId: tab.id });
  let bounds = result.bounds || {};
  if ((!bounds || typeof bounds !== 'object' || !Object.keys(bounds).length) && result.windowId !== undefined) {
    // Older Chromium builds omit bounds from getWindowForTarget. A missing or
    // unsupported follow-up must not prevent callers from changing state.
    try { bounds = (await call(socket, 'Browser.getWindowBounds', { windowId: result.windowId })).bounds || {}; } catch (_) {}
  }
  return { socket, tab, windowId: result.windowId, bounds: bounds || {} };
}

async function windowForPort(port, targetId = null) {
  return windowForTarget(port, targetId);
}

async function readWindowBounds(socket, windowId, targetId = null) {
  try {
    const result = await call(socket, 'Browser.getWindowBounds', { windowId });
    if (result?.bounds && typeof result.bounds === 'object') return result.bounds;
  } catch (error) {
    if (!targetId) throw error;
  }
  if (!targetId) return {};
  const result = await call(socket, 'Browser.getWindowForTarget', { targetId });
  return result?.bounds || {};
}

async function waitForWindowState(socket, windowId, expected, options = {}) {
  const attempts = Math.max(1, Math.min(8, Number(options.attempts) || 3));
  const delayMs = Math.max(0, Math.min(500, Number(options.delayMs) || 60));
  let bounds = {};
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    bounds = await readWindowBounds(socket, windowId, options.targetId || null);
    if (String(bounds.windowState || '').toLowerCase() === expected) return { matched: true, bounds };
    if (attempt + 1 < attempts && delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return { matched: false, bounds };
}

async function setWindowState(port, state, options = {}) {
  const normalized = String(state || '').toLowerCase();
  if (!['normal', 'minimized', 'maximized', 'fullscreen'].includes(normalized)) throw new Error(`Invalid browser window state: ${state}`);
  const value = await windowForPort(port, options.targetId || null);
  let primaryError = null;
  try {
    await call(value.socket, 'Browser.setWindowBounds', { windowId: value.windowId, bounds: { windowState: normalized } });
  } catch (error) {
    primaryError = error;
  }
  if (!primaryError && options.verify !== true) return { windowId: value.windowId, state: normalized };

  let verified = null;
  if (!primaryError) {
    verified = await waitForWindowState(value.socket, value.windowId, normalized, { ...options, targetId: value.tab.id }).catch((error) => {
      primaryError = error;
      return null;
    });
    if (verified?.matched) return { windowId: value.windowId, state: normalized, bounds: verified.bounds, degraded: false };
    if (!primaryError && verified && !verified.bounds?.windowState) {
      return { windowId: value.windowId, state: normalized, bounds: verified.bounds, degraded: false, unverified: true };
    }
  }

  const fallback = String(options.fallbackState || '').toLowerCase();
  if (fallback && fallback !== normalized && ['normal', 'minimized', 'maximized'].includes(fallback)) {
    try {
      await call(value.socket, 'Browser.setWindowBounds', { windowId: value.windowId, bounds: { windowState: fallback } });
      const fallbackState = options.verify === true
        ? await waitForWindowState(value.socket, value.windowId, fallback, { ...options, targetId: value.tab.id })
        : { matched: true, bounds: { windowState: fallback } };
      if (fallbackState.matched) {
        return {
          windowId: value.windowId,
          requestedState: normalized,
          state: fallback,
          bounds: fallbackState.bounds,
          degraded: true,
          error: String(primaryError?.message || `Window state ${normalized} was not applied`),
        };
      }
    } catch (error) {
      if (!primaryError) primaryError = error;
    }
  }

  const actual = String(verified?.bounds?.windowState || value.bounds?.windowState || '').toLowerCase();
  const error = primaryError || new Error(`Browser window state did not converge to ${normalized}${actual ? ` (actual: ${actual})` : ''}`);
  error.code = error.code || 'WINDOW_STATE_NOT_APPLIED';
  error.requestedState = normalized;
  error.actualState = actual || null;
  throw error;
}

async function setWindowBounds(port, bounds, options = {}) {
  const value = await windowForPort(port, options.targetId || null);
  const requestedState = String(bounds?.windowState || '').toLowerCase();
  if (requestedState && !['normal', 'minimized', 'maximized', 'fullscreen'].includes(requestedState)) throw new Error(`Invalid browser window state: ${bounds.windowState}`);
  const hasGeometry = ['left', 'top', 'width', 'height'].some((key) => bounds?.[key] !== undefined);
  if (requestedState && requestedState !== 'normal') {
    await call(value.socket, 'Browser.setWindowBounds', { windowId: value.windowId, bounds: { windowState: requestedState } });
    return { windowId: value.windowId, bounds: { windowState: requestedState } };
  }
  if (!hasGeometry) {
    if (requestedState === 'normal') await call(value.socket, 'Browser.setWindowBounds', { windowId: value.windowId, bounds: { windowState: 'normal' } });
    return { windowId: value.windowId, bounds: requestedState ? { windowState: requestedState } : {} };
  }
  const next = {
    left: Math.round(Number(bounds.left) || 0),
    top: Math.round(Number(bounds.top) || 0),
    width: Math.max(320, Math.round(Number(bounds.width) || 800)),
    height: Math.max(240, Math.round(Number(bounds.height) || 600)),
  };
  const forceNormal = options.forceNormal !== false;
  // Explicit layout commands keep the historical behavior. Background live-sync callers
  // can opt out so a geometry refresh never collapses fullscreen/maximized windows or
  // dismisses browser-owned menus merely by re-applying windowState=normal.
  if (forceNormal || requestedState === 'normal') {
    try { await call(value.socket, 'Browser.setWindowBounds', { windowId: value.windowId, bounds: { windowState: 'normal' } }); } catch (_) {}
  }
  await call(value.socket, 'Browser.setWindowBounds', { windowId: value.windowId, bounds: next });
  // Some Chromium builds need a second pass after leaving maximized state. Passive
  // synchronization deliberately avoids the retry: even a redundant resize can close a
  // native menu, picker, or extension popup owned by the browser chrome.
  if (!forceNormal) return { windowId: value.windowId, bounds: next };
  try {
    const current = await call(value.socket, 'Browser.getWindowBounds', { windowId: value.windowId });
    const actual = current?.bounds || {};
    if (actual.windowState === 'maximized' || actual.windowState === 'fullscreen') {
      await call(value.socket, 'Browser.setWindowBounds', { windowId: value.windowId, bounds: next });
    }
  } catch (_) {}
  return { windowId: value.windowId, bounds: next };
}

module.exports = { json, call, connect, PersistentConnection, closePooledSocket, closeAllPooledSockets, targets, tabs, browserSocket, newTab, closeTab, activateTab, firstTab, activeTab, focusedEditableTab, insertText, clearFocused, navigate, reload, windowForPort, setWindowState, setWindowBounds, __test: { focusedEditableExpression, callDedicated, pool: { callPool, POOL_MAX, setIdleMs: (ms) => { POOL_IDLE_MS = Number(ms) || 30_000; }, get idleMs() { return POOL_IDLE_MS; } } } };
