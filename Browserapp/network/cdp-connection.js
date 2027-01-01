'use strict';

const MAX_EXPIRED_STREAMS = 64;
const LATE_STREAM_WINDOW_MS = 30_000;

function commandTimeout(method) {
  return Object.assign(new Error(`CDP timeout: ${method}`), { code: 'CDP_COMMAND_TIMEOUT', method });
}

// Dedicated transports and older integrations may provide only the message.
function isCommandTimeout(error, method) {
  if (error?.code) return error.code === 'CDP_COMMAND_TIMEOUT' && error.method === method;
  return error?.message === 'CDP timeout: ' + method;
}

// A burst of new tabs sends the same multi-megabyte source in distinct
// envelopes. Reuse only the JSON-quoted string. Keep command IDs, sessions,
// and all other fields on the ordinary serialization path.
function serializeCommand(message, cache) {
  if (!cache || message.method !== 'Page.addScriptToEvaluateOnNewDocument' || typeof JSON.rawJSON !== 'function') {
    return JSON.stringify(message);
  }
  return JSON.stringify(message, function (key, value) {
    if (this !== message.params || key !== 'source' || typeof value !== 'string'
        || value.length < 256 * 1024 || value.length > 4 * 1024 * 1024) return value;
    if (!cache.has(value)) {
      const encoded = JSON.stringify(value);
      if (encoded.length > 4 * 1024 * 1024) return value;
      cache.clear();
      cache.set(value, JSON.rawJSON(encoded));
    }
    return cache.get(value);
  });
}

/** A multiplexed CDP transport. Pooling and browser discovery live in cdp.js. */
class PersistentConnection {
  constructor(webSocketUrl, options = {}) {
    this.webSocketUrl = webSocketUrl;
    this.onEvent = typeof options.onEvent === 'function' ? options.onEvent : null;
    this.onDisconnect = typeof options.onDisconnect === 'function' ? options.onDisconnect : null;
    this.nextId = 1;
    this.successfulReplies = 0;
    this.pending = new Map();
    this.expiredStreams = new Map();
    this.streamTimer = null;
    this.socket = options.socket || null;
    this.closed = false;
    this.opened = false;
    this.disconnectNotified = false;
    this.openPromise = null;
    this.opening = null;
  }

  open(timeout = 6000) {
    if (this.closed) return Promise.reject(new Error('CDP persistent connection is closed'));
    if (this.openPromise) return this.openPromise;
    if (typeof WebSocket !== 'function') return Promise.reject(new Error('WebSocket API is unavailable in this host runtime'));
    const parsed = Number(timeout);
    const budget = Number.isFinite(parsed) && parsed > 0 ? parsed : 6000;
    const deadline = performance.now() + budget;
    this.openPromise = new Promise((resolve, reject) => {
      const opening = { resolve, reject, timer: null };
      this.opening = opening;
      let socket;
      try { socket = new WebSocket(this.webSocketUrl); }
      catch (error) { this.terminate(error); return; }
      this.socket = socket;
      const isCurrent = () => !this.closed && this.socket === socket;
      opening.timer = setTimeout(() => this.terminate(new Error('CDP connection timeout')), Math.max(0, Math.ceil(deadline - performance.now())));
      socket.addEventListener('open', () => {
        if (!isCurrent() || this.opening !== opening) return;
        if (performance.now() >= deadline) { this.terminate(new Error('CDP connection timeout')); return; }
        clearTimeout(opening.timer);
        this.opening = null;
        this.opened = true;
        resolve(this);
      });
      socket.addEventListener('message', (event) => { if (isCurrent()) this.handleMessage(event); });
      socket.addEventListener('error', () => {
        if (isCurrent()) this.terminate(new Error('CDP persistent socket error'), true);
      });
      socket.addEventListener('close', () => {
        if (isCurrent()) this.terminate(new Error('CDP persistent socket closed'), true);
      });
    });
    return this.openPromise;
  }

  // WebSocket has already received the text. Avoid allocating a second,
  // decoded JSON string for a cancelled or provably oversized Fetch body.
  // Only recognize Chromium's compact, unescaped reply shape. Other field
  // orders and escaping still go through the caller's decoded byte check.
  discardLargeBody(text) {
    const prefix = /^\{"id":([1-9]\d{0,15}),"result":\{"body":"/.exec(text.slice(0, 80));
    if (!prefix) return false;
    const id = Number(prefix[1]);
    const pending = this.pending.get(id);
    if (!pending) return true;
    const { method, maxBodyBytes } = pending;
    if (method !== 'Fetch.getResponseBody' || !maxBodyBytes || text.length <= maxBodyBytes) return false;
    const suffix = /","base64Encoded":(true|false)\}(?:,"sessionId":"[\w-]+")?\}$/.exec(text.slice(-160));
    if (!suffix) return false;
    const end = text.length - suffix[0].length;
    const limit = suffix[1] === 'true' ? 4 * Math.ceil(maxBodyBytes / 3) : maxBodyBytes;
    if (end - prefix[0].length <= limit || text.indexOf('"', prefix[0].length) !== end || text.includes('\\')) return false;
    if (performance.now() >= pending.deadline) this.expireCommand(id);
    else this.takePending(id).reject(Object.assign(new Error('CDP response body exceeds byte limit'), {
      code: 'CDP_BODY_TOO_LARGE', method,
    }));
    return true;
  }

  handleMessage(event) {
    if (this.closed) return;
    let value;
    try {
      const text = String(event.data);
      if (text.length >= 65536 && this.discardLargeBody(text)) return;
      value = JSON.parse(text);
    } catch (_) { return; }
    if (!value || typeof value !== 'object') return;
    if (value.id != null) {
      const pending = this.pending.get(value.id);
      if (!pending || performance.now() >= pending.deadline) {
        if (pending) this.expireCommand(value.id);
        if (this.expiredStreams.size) this.closeLateStream(value);
        return;
      }
      this.takePending(value.id);
      if (value.error) pending.reject(new Error(value.error.message || 'CDP command failed'));
      else {
        if (pending.method !== 'IO.close' && value.result && typeof value.result === 'object' && !Array.isArray(value.result)) {
          this.successfulReplies++;
        }
        pending.resolve(value.result || {});
      }
      return;
    }
    if (this.expiredStreams.size && value.method === 'Target.detachedFromTarget' && value.params?.sessionId) {
      for (const [id, entry] of this.expiredStreams) {
        if (entry.sessionId === value.params.sessionId) this.expiredStreams.delete(id);
      }
      if (!this.expiredStreams.size) this.sweepExpiredStreams();
    }
    if (value.method && this.onEvent) {
      try { Promise.resolve(this.onEvent(value, this)).catch(() => {}); } catch (_) {}
    }
  }

  command(method, params = {}, options = {}) {
    const { signal, trackTimeouts = true } = options;
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.closed || !this.socket) return Promise.reject(new Error('CDP persistent connection is closed'));
    const id = this.nextId++;
    const parsed = Number(options.timeout);
    const timeout = Number.isFinite(parsed) && parsed > 0 ? parsed : 6000;
    const deadline = performance.now() + timeout;
    const message = { id, method, params };
    if (options.sessionId) message.sessionId = options.sessionId;
    let payload;
    try { payload = serializeCommand(message, options.preloadCache); }
    catch (error) { return Promise.reject(error); }
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (performance.now() >= deadline) return Promise.reject(commandTimeout(method));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.expireCommand(id), Math.max(0, Math.ceil(deadline - performance.now())));
      const abort = () => this.takePending(id)?.reject(signal.reason);
      this.pending.set(id, {
        resolve: (value) => { if (trackTimeouts) this.consecutiveTimeouts = 0; resolve(value); },
        reject, timer, method, deadline, signal, abort, trackTimeouts,
        sessionId: message.sessionId, maxBodyBytes: options.maxBodyBytes,
      });
      signal?.addEventListener('abort', abort, { once: true });
      try { this.socket.send(payload); }
      catch (error) { this.terminate(error, true); }
    });
  }

  takePending(id) {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    pending.signal?.removeEventListener('abort', pending.abort);
    return pending;
  }

  expireCommand(id) {
    const pending = this.takePending(id);
    if (!pending) return;
    // A timed-out stream open can still allocate a browser handle. Keep
    // only its command ID, owning session and cleanup deadline. The caller
    // must receive the timeout immediately and release the read slot.
    if (pending.method === 'Fetch.takeResponseBodyAsStream') {
      if (this.expiredStreams.size >= MAX_EXPIRED_STREAMS) this.expiredStreams.delete(this.expiredStreams.keys().next().value);
      this.expiredStreams.set(id, { sessionId: pending.sessionId, until: performance.now() + LATE_STREAM_WINDOW_MS });
      if (!this.streamTimer) this.sweepExpiredStreams();
    }
    const error = commandTimeout(pending.method);
    pending.reject(error);
    // Timer and late-response expiry share the same retirement policy.
    if (!pending.trackTimeouts) return; // Liveness callers handle their own timeout policy.
    this.consecutiveTimeouts = (this.consecutiveTimeouts || 0) + 1;
    if (this.consecutiveTimeouts >= 3) this.terminate(error, true);
  }

  sweepExpiredStreams(now = performance.now()) {
    clearTimeout(this.streamTimer);
    this.streamTimer = null;
    // Entries are inserted in expiration order and never renewed.
    for (const [id, entry] of this.expiredStreams) {
      if (entry.until <= now) this.expiredStreams.delete(id);
      else {
        this.streamTimer = setTimeout(() => this.sweepExpiredStreams(), Math.ceil(entry.until - now));
        this.streamTimer.unref?.();
        break;
      }
    }
  }

  closeLateStream({ id, sessionId, result, error }) {
    const entry = this.expiredStreams.get(id);
    if (!entry || entry.sessionId !== sessionId) return;
    this.expiredStreams.delete(id);
    if (!this.expiredStreams.size) this.sweepExpiredStreams();
    if (error || performance.now() >= entry.until || typeof result?.stream !== 'string' || !result.stream) return;
    // Best effort on this connection only. A late cleanup reply is not
    // evidence for or against the health of a live page.
    this.command('IO.close', { handle: result.stream }, { sessionId, timeout: 2000, trackTimeouts: false }).catch(() => {});
  }

  failAll(error) {
    for (const id of this.pending.keys()) this.takePending(id).reject(error);
  }

  /** Settle both handshake and commands before closing the physical socket. */
  terminate(error, unexpected = false) {
    if (this.closed) return;
    const notify = unexpected && this.opened && !this.disconnectNotified;
    this.closed = true;
    this.opened = false;
    const socket = this.socket;
    this.socket = null;
    if (this.opening) {
      clearTimeout(this.opening.timer);
      this.opening.reject(error);
      this.opening = null;
    }
    this.expiredStreams.clear();
    this.sweepExpiredStreams();
    this.failAll(error);
    if (notify) {
      this.disconnectNotified = true;
      try { Promise.resolve(this.onDisconnect?.(error, this)).catch(() => {}); } catch (_) {}
    }
    try { socket?.close(); } catch (_) {}
  }

  close() { this.terminate(new Error('CDP persistent connection closed')); }
}

module.exports = { PersistentConnection, isCommandTimeout };
