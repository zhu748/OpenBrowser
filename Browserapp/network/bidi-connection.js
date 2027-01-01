'use strict';

// Firefox's Remote Agent exposes WebDriver BiDi directly on /session.
// https://developer.mozilla.org/en-US/docs/Web/WebDriver/How_to/Create_BiDi_connection
function localBidiEndpoint(value) {
  const url = new URL(value);
  if (url.protocol !== 'ws:' || !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
      || url.username || url.password || !url.port) throw new Error('Firefox BiDi endpoint must use loopback');
  url.pathname = '/session';
  url.search = '';
  url.hash = '';
  return url.href;
}

const MAX_MESSAGE_LENGTH = 16 * 1024 * 1024;

function commandTimeout(method) {
  return Object.assign(new Error(`BiDi timeout: ${method}`), { code: 'BIDI_COMMAND_TIMEOUT', method });
}

// Read only Firefox's leading response fields. An event may also contain a
// command id in its payload. Losing such an event could strand a paused request.
function oversizedReplyId(text) {
  const head = text.slice(0, 192);
  const match = /^\s*\{\s*"type"\s*:\s*"(?:success|error)"\s*,\s*"id"\s*:\s*([1-9]\d{0,15})\s*,/.exec(head)
    || /^\s*\{\s*"id"\s*:\s*([1-9]\d{0,15})\s*,\s*"type"\s*:\s*"(?:success|error)"\s*,/.exec(head);
  return match && Number(match[1]);
}

class BidiConnection {
  constructor(endpoint, options = {}) {
    this.endpoint = localBidiEndpoint(endpoint);
    this.socketFactory = options.socketFactory || ((url) => new WebSocket(url));
    this.onEvent = options.onEvent;
    this.onDisconnect = options.onDisconnect;
    this.pending = new Map();
    this.listeners = new Set();
    this.nextId = 1;
    this.successfulReplies = 0;
    this.closed = false;
    this.intentionalClose = false;
  }

  open(timeout = 8000) {
    if (this.closed) return Promise.reject(new Error('BiDi connection is closed'));
    if (this.openPromise) return this.openPromise;
    this.openPromise = this._open(timeout);
    return this.openPromise;
  }

  async _open(timeout) {
    const parsed = Number(timeout);
    const budget = Number.isFinite(parsed) && parsed > 0 ? parsed : 8000;
    const deadline = performance.now() + budget;
    try { this.socket = this.socketFactory(this.endpoint); }
    catch (error) { this.terminate(error); throw error; }
    this.socket.addEventListener('message', (event) => {
      if (this.closed) return;
      let message;
      const text = String(event.data);
      if (text.length > MAX_MESSAGE_LENGTH) {
        const id = oversizedReplyId(text);
        const error = new Error('Firefox BiDi response exceeded its size limit');
        if (!Number.isSafeInteger(id) || id >= this.nextId) this.terminate(error);
        else {
          const pending = this.takePending(id);
          if (pending) pending.reject(Object.assign(error, { code: 'BIDI_RESPONSE_TOO_LARGE', method: pending.method }));
        }
        return;
      }
      try { message = JSON.parse(text); } catch (_) { return; }
      if (!message || typeof message !== 'object' || Array.isArray(message)) return;
      if (message.id !== undefined) {
        const pending = this.takePending(message.id);
        if (!pending) return;
        if (message.type === 'error' || message.error) {
          const error = new Error(message.message || message.error || 'BiDi command failed');
          error.code = message.error;
          error.method = pending.method;
          pending.reject(error);
        } else {
          if (message.type === 'success' && message.result && typeof message.result === 'object' && !Array.isArray(message.result)) {
            this.successfulReplies++;
          }
          if (pending.method === 'session.new') this.sessionInfo = message.result;
          pending.resolve(message.result || {});
        }
      } else if (message.type === 'event') {
        Promise.resolve().then(() => { if (!this.closed) return this.onEvent?.(message, this); }).catch((error) => this.terminate(error));
        for (const listener of this.listeners) {
          // Observers do not own the connection. Deliver synchronously in wire
          // order, but also consume rejections from asynchronous observers.
          try {
            const result = listener(message);
            if (result) Promise.resolve(result).catch(() => {});
          } catch (_) {}
        }
      }
    });
    this.socket.addEventListener('close', () => this.terminate(new Error('Firefox BiDi connection closed')));
    this.socket.addEventListener('error', () => this.terminate(new Error('Firefox BiDi socket error')));
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.terminate(new Error('Firefox BiDi connection timeout')); }, Math.max(0, Math.ceil(deadline - performance.now())));
      this.opening = { resolve: () => { clearTimeout(timer); this.opening = null; resolve(); }, reject: (error) => { clearTimeout(timer); this.opening = null; reject(error); } };
      this.socket.addEventListener('open', () => {
        if (performance.now() >= deadline) this.terminate(new Error('Firefox BiDi connection timeout'));
        else this.opening?.resolve();
      }, { once: true });
    });
    return this;
  }

  command(method, params = {}, options = 8000) {
    const { timeout, signal } = typeof options === 'object' && options !== null ? options : { timeout: options };
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.closed || !this.socket || this.socket.readyState !== 1) return Promise.reject(new Error('BiDi connection is not open'));
    if (this.pending.size >= 256) return Promise.reject(new Error('Too many pending BiDi commands'));
    const id = this.nextId++;
    const parsed = Number(timeout);
    const budget = Number.isFinite(parsed) && parsed > 0 ? parsed : 8000;
    const deadline = performance.now() + budget;
    let payload;
    try { payload = JSON.stringify({ id, method, params }); }
    catch (error) { return Promise.reject(error); }
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (performance.now() >= deadline) return Promise.reject(commandTimeout(method));
    return new Promise((resolve, reject) => {
      // BiDi has no wire cancellation. Drop only this wait and ignore a
      // racing reply by its command id. Other tabs share the same socket.
      const abort = signal && (() => this.removePending(id)?.reject(signal.reason));
      signal?.addEventListener('abort', abort, { once: true });
      const timer = setTimeout(() => this.expireCommand(id), Math.max(0, Math.ceil(deadline - performance.now())));
      this.pending.set(id, { resolve, reject, timer, method, deadline, signal, abort });
      try { this.socket.send(payload); }
      catch (error) { this.terminate(error); }
    });
  }

  removePending(id) {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    pending.signal?.removeEventListener('abort', pending.abort);
    return pending;
  }

  takePending(id) {
    const pending = this.removePending(id);
    if (!pending || performance.now() < pending.deadline) return pending;
    pending.reject(commandTimeout(pending.method));
  }

  expireCommand(id) {
    const pending = this.removePending(id);
    if (pending) pending.reject(commandTimeout(pending.method));
  }

  observe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  terminate(error) {
    if (this.closed) return;
    this.closed = true;
    this.opening?.reject(error);
    for (const id of this.pending.keys()) this.removePending(id).reject(error);
    this.listeners.clear();
    try { this.socket?.close(); } catch (_) {}
    if (!this.intentionalClose) {
      try { Promise.resolve(this.onDisconnect?.(error)).catch(() => {}); } catch (_) {}
    }
  }

  close() {
    this.intentionalClose = true;
    this.terminate(new Error('Firefox BiDi connection closed by host'));
  }
}

function deserializeRemoteValue(value, depth = 0, references = new Map()) {
  if (!value || depth > 16) return undefined;
  if (value.internalId !== undefined && references.has(value.internalId)) return references.get(value.internalId);
  if (value.type === 'null') return null;
  if (value.type === 'undefined') return undefined;
  if (value.type === 'array') {
    const out = [];
    if (value.internalId !== undefined) references.set(value.internalId, out);
    for (const entry of value.value || []) out.push(deserializeRemoteValue(entry, depth + 1, references));
    return out;
  }
  if (value.type === 'object') {
    const out = {};
    if (value.internalId !== undefined) references.set(value.internalId, out);
    for (const [key, entry] of value.value || []) {
      Object.defineProperty(out, typeof key === 'string' ? key : String(deserializeRemoteValue(key, depth + 1, references)), {
        enumerable: true, configurable: true, writable: true, value: deserializeRemoteValue(entry, depth + 1, references),
      });
    }
    return out;
  }
  return value.value;
}

async function evaluateBidi(connection, target, expression, options) {
  const result = await connection.command('script.evaluate', {
    expression, target, awaitPromise: true, resultOwnership: 'none',
    serializationOptions: { maxObjectDepth: 6 },
  }, options);
  if (result.type === 'exception') throw new Error(result.exceptionDetails?.text || 'Firefox fingerprint script failed');
  if (result.type !== 'success') throw new Error('Firefox returned an invalid script result');
  return deserializeRemoteValue(result.result);
}

function waitForFirefoxEndpoint(child, timeout = 12000, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let output = child._startupDiagnostic?.stderr || '';
    const finish = (error, endpoint) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stderr?.removeListener('data', read);
      child.removeListener('exit', exited);
      child.removeListener('error', failed);
      signal?.removeEventListener('abort', cancelled);
      if (error) reject(error); else resolve(endpoint);
    };
    const read = (chunk = '') => {
      output = (output + chunk).slice(-32768);
      const match = output.match(/WebDriver BiDi listening on (ws:\/\/[^\s]+)(?=\s)/i);
      if (match) {
        try { finish(null, localBidiEndpoint(match[1])); } catch (error) { finish(error); }
      }
    };
    const exited = () => finish(new Error('Firefox exited before BiDi became ready'));
    const failed = (error) => finish(error);
    const cancelled = () => finish(signal.reason);
    const timer = setTimeout(() => finish(new Error('Firefox BiDi startup timeout')), timeout);
    child.stderr?.on('data', read);
    child.once('exit', exited);
    child.once('error', failed);
    signal?.addEventListener('abort', cancelled, { once: true });
    if (signal?.aborted) cancelled();
    else if (child.exitCode != null || child.signalCode) exited();
    else read();
  });
}

module.exports = { BidiConnection, localBidiEndpoint, deserializeRemoteValue, evaluateBidi, waitForFirefoxEndpoint };
