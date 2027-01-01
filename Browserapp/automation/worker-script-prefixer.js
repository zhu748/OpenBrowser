'use strict';

// Chromium Worker responses through page and browser Fetch sessions. Request
// headers have a separate owner; every response tracked here is released once.
const { BoundedWorkQueue } = require('../network/bounded-work-queue');
const { runCancellable, readBoundedStream, abortObsoleteResponse } = require('../network/cdp-operation');
const { injectWorkerSource, rewrittenScriptHeaders, isJavaScriptMime, MAX_WORKER_BYTES } = require('./worker-source');
const WORKER_SCRIPT_PATTERN = /\.(?:js|mjs)(?:[?#]|$)/i;
const TRANSIENT_ERRORS = /No resource with given identifier|Session (?:closed|with given id not found)|Target closed|Invalid InterceptionId/i;

// Browser-scoped dedicated Worker loads can keep downloading after both
// the tab and Worker disappear. A stream can be closed while IO.read is
// waiting. Do not race Fetch.getResponseBody with another Fetch command.
async function readDedicatedWorker(send, requestId, signal, budget, disposal) {
  const deadline = performance.now() + budget;
  // Keep open and close tied to the browser connection. Losing the
  // request or Worker while a handle is in transit must still close it.
  const opened = await send('Fetch.takeResponseBodyAsStream', { requestId }, { signal: disposal, trackTimeouts: false });
  const handle = opened?.stream;
  if (!handle) throw Error('Worker response stream missing');
  try {
    const body = await readBoundedStream({
      signal, limit: MAX_WORKER_BYTES, deadline,
      read: (size, timeout) => send('IO.read', { handle, size }, { signal, timeout, trackTimeouts: false }),
    });
    if (!body) throw Error('Worker response exceeds byte limit');
    return body;
  } finally {
    await send('IO.close', { handle }, { signal: disposal, timeout: 2000, trackTimeouts: false });
  }
}

async function readWorkerBody(send, requestId) {
  const result = await send('Fetch.getResponseBody', { requestId });
  if (!result || typeof result.body !== 'string') throw Error('Worker response body is unavailable');
  const bytes = Buffer.byteLength(result.body, result.base64Encoded ? 'base64' : 'utf8');
  if (bytes > MAX_WORKER_BYTES) throw Error('Worker response exceeds byte limit');
  return result.base64Encoded ? Buffer.from(result.body, 'base64') : result.body;
}

class WorkerScriptPrefixer {
  constructor(options = {}) {
    this.source = options.source || '';
    this.commandTimeout = Math.max(2000, Math.min(15000, Number(options.commandTimeout) || 8000));
    this.disposal = new AbortController();
    this.dedicated = new Set();
    this.requestStage = new Map();
    this.inFlight = new Map();
    this.bodies = new BoundedWorkQueue({ concurrency: 4, maxQueued: 256, waitMs: this.commandTimeout });
    this.destroyed = false;
    this.logger = typeof options.logger === 'function' ? options.logger : null;
  }

  setSource(source) {
    this.source = source || '';
  }

  matches(url) {
    return !this.destroyed && Boolean(this.source) && /^https?:/i.test(String(url || ''))
      && WORKER_SCRIPT_PATTERN.test(String(url).split('?')[0].split('#')[0]);
  }

  isExtensionlessWorkerResponse(event) {
    const params = event?.params || {};
    return !this.destroyed && Boolean(this.source) && /^https?:/i.test(String(params.request?.url || ''))
      && params.resourceType === 'Other' && isJavaScriptMime(this.header(params, 'content-type'));
  }

  key(event) { return JSON.stringify([event.sessionId || '', event.params?.requestId]); }
  header(params, name) {
    return params.responseHeaders?.find((h) => String(h.name).toLowerCase() === name)?.value;
  }

  targetCreated(info) {
    if (this.destroyed || info?.type !== 'worker' || !info.targetId || this.dedicated.has(info.targetId)) return;
    // Dropping an old hint retains the ordinary response path. It never
    // cancels work based on a URL or on a tab's lifetime alone.
    if (this.dedicated.size >= 512) this.dedicated.delete(this.dedicated.values().next().value);
    this.dedicated.add(info.targetId);
  }

  targetDestroyed(id) {
    if (!id) return;
    this.dedicated.delete(id);
    const owned = state => state.dedicated && (state.networkId === id || state.frameId === id);
    for (const [key, state] of this.requestStage) if (owned(state)) this.requestStage.delete(key);
    for (const state of this.inFlight.values()) if (owned(state)) state.reader.abort();
  }

  track(event) {
    if (this.destroyed || !this.source || !event.params?.requestId) return;
    // Chromium marks favicons as browser-level Other requests. A tab
    // closing before their response often produces no matching failure
    // or response pause. Don't let speculative image entries evict live
    // Workers. Use the browser's destination/Accept, never the URL suffix.
    if (!event.sessionId && event.params.resourceType === 'Other') {
      const headers = event.params.request?.headers;
      const dest = headers?.['Sec-Fetch-Dest'] ?? headers?.['sec-fetch-dest'];
      const accept = headers?.Accept ?? headers?.accept;
      if (dest === 'image' || (!dest && /^\s*image\//i.test(accept) && /(?:^|,)\s*image\/\*(?:[;,]|$)/i.test(accept))) return;
    }
    const key = this.key(event);
    if (!this.requestStage.has(key) && !this.inFlight.has(key)) {
      // Browser-level pauses carry an empty sessionId whose cleanup never runs;
      // requests that never reach a response-stage pause (cache hits on some
      // versions) would accumulate forever. Cap and drop the oldest quarter.
      if (this.requestStage.size >= 512) {
        let drop = 128;
        for (const staleKey of this.requestStage.keys()) {
          this.requestStage.delete(staleKey);
          if ((drop -= 1) <= 0) break;
        }
      }
      const { networkId, frameId } = event.params;
      // Chromium 156/159 use a dedicated Worker's target id as its
      // browser-level network id. Shared and service workers can outlive a tab.
      const dedicated = !event.sessionId && this.dedicated.has(networkId);
      this.requestStage.set(key, { sessionId: event.sessionId, networkId, frameId, dedicated, source: this.source });
    }
  }

  hasTracked(event) {
    return !this.destroyed && (this.requestStage.has(this.key(event)) || this.inFlight.has(this.key(event)));
  }

  cleanupSession(sessionId) {
    this.cancelWhere((state) => state.sessionId === sessionId);
  }

  cleanupFailedRequest(event) {
    const networkId = event.params?.requestId;
    if (networkId) this.cancelWhere((state) => state.sessionId === event.sessionId && state.networkId === networkId);
  }

  cancelWhere(matches) {
    for (const map of [this.requestStage, this.inFlight]) {
      for (const [key, state] of map) if (matches(state)) {
        map.delete(key);
        state.controller?.abort();
      }
    }
  }

  destroy() {
    this.destroyed = true;
    this.disposal.abort();
    this.dedicated.clear();
    this.cancelWhere(() => true);
  }

  handlePaused(event, connection) {
    const params = event.params || {};
    if (!params.requestId || params.responseStatusCode == null && params.responseErrorReason == null) return Promise.resolve(false);
    const key = this.key(event);
    const existing = this.inFlight.get(key);
    if (existing) return existing.operation;
    const state = this.requestStage.get(key);
    if (!state || this.destroyed) return Promise.resolve(false);
    this.requestStage.delete(key);
    state.controller = new AbortController();
    if (state.dedicated) state.reader = new AbortController();
    this.inFlight.set(key, state);
    state.operation = Promise.resolve().then(() => this.rewrite(event, connection, state)).finally(() => {
      if (this.inFlight.get(key) === state) this.inFlight.delete(key);
    });
    return state.operation;
  }

  async rewrite(event, connection, state) {
    const params = event.params;
    const requestId = params.requestId;
    const url = params.request?.url || '';
    const { signal } = state.controller;
    const reading = state.reader ? AbortSignal.any([signal, state.reader.signal]) : signal;
    const send = async (method, values, options = {}) => {
      const lifetime = options.signal || signal;
      if (lifetime.aborted || this.destroyed) return null;
      return runCancellable(lifetime, () => connection.command(method, values, {
        sessionId: event.sessionId, signal: lifetime, timeout: this.commandTimeout,
        trackTimeouts: method !== 'Fetch.getResponseBody',
        maxBodyBytes: method === 'Fetch.getResponseBody' ? MAX_WORKER_BYTES : undefined,
        ...options,
      }));
    };
    // Page scripts, redirects, failed responses, partial bodies and non-JS
    // extensionless resources must keep their original headers and native errors.
    try {
      const workerScript = params.resourceType === 'Other' && isJavaScriptMime(this.header(params, 'content-type'));
      if (workerScript && (params.responseStatusCode === 206 || this.header(params, 'content-range'))) {
        throw new Error('Partial worker scripts cannot be initialized safely');
      }
      if (params.resourceType !== 'Other' || params.request?.method === 'HEAD'
        || !(params.responseStatusCode >= 200 && params.responseStatusCode < 300)
        || params.responseStatusCode === 204 || params.responseStatusCode === 205
        || !isJavaScriptMime(this.header(params, 'content-type'))) {
        await send('Fetch.continueRequest', { requestId });
        return true;
      }
      if (Number(this.header(params, 'content-length')) > MAX_WORKER_BYTES) throw new Error('Worker response exceeds byte limit');
      // Bound decoded bodies and their base64 copies through the final ACK.
      // If capacity runs out, the normal Worker failure path aborts the load.
      await this.bodies.run(reading, async () => {
        const original = state.dedicated
          ? await readDedicatedWorker(send, requestId, reading, this.commandTimeout, this.disposal.signal)
          : await readWorkerBody(send, requestId);
        reading.throwIfAborted();
        const body = injectWorkerSource(original, state.source);
        await send('Fetch.fulfillRequest', { requestId, responseCode: params.responseStatusCode,
          responseHeaders: rewrittenScriptHeaders(params.responseHeaders, body.length), body: body.toString('base64') });
      });
      if (reading.aborted || this.destroyed) return true;
      try { this.logger?.({ type: 'worker-script-prefixed', url }); } catch (_) {}
      return true;
    } catch (error) {
      if (signal.aborted || this.destroyed || TRANSIENT_ERRORS.test(String(error.message))) return true;
      if (state.reader?.signal.aborted) {
        await abortObsoleteResponse(signal, () => send('Fetch.failRequest', { requestId, errorReason: 'Aborted' },
          { timeout: 2000, trackTimeouts: false }));
        return true;
      }
      try { await send('Fetch.failRequest', { requestId, errorReason: 'Aborted' }); }
      catch (failure) {
        if (signal.aborted || this.destroyed) return true;
        if (!TRANSIENT_ERRORS.test(String(failure.message))) error.fatal = true;
      }
      throw error;
    }
  }
}

module.exports = { WorkerScriptPrefixer, TRANSIENT_ERRORS  };
