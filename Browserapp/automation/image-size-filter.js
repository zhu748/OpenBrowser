'use strict';

const {
  readBoundedStream, READ_CHUNK_BYTES, runCancellable, matchesFailedLoad, FrameLoads, requestKey, abortObsoleteResponse, ENDED_INTERCEPTION,
} = require('../network/cdp-operation');
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_PENDING_READS = 512;

// Content-Length describes the encoded body. Only a single, unencoded
// length can guide admission. All accepted images still undergo byte checks.
function decodedLength(headers) {
  let length;
  for (const header of headers) {
    const name = header.name.toLowerCase();
    if (name === 'transfer-encoding') return;
    if (name === 'content-encoding' && String(header.value).trim().toLowerCase() !== 'identity') return;
    if (name === 'content-length') {
      const raw = String(header.value ?? '').trim();
      if (length !== undefined || !/^\d+$/.test(raw)) return;
      length = Number(raw);
    }
  }
  return length;
}
const FRAME_ENDED = Symbol('image document replaced');

class ImageSizeFilter {
  constructor({ limit = 0, onError } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 0 || limit > MAX_IMAGE_BYTES) throw RangeError('Image threshold must be 0–8 MiB');
    this.limit = limit;
    this.enabled = limit > 0;
    this.onError = onError;
    this.operations = new Map();
    this.loads = new FrameLoads('Image');
    this.queue = new Set();
    this.smallQueue = new Set();
    // Reserve the full decoded limit for each read, even for compressed images.
    // Fast images can finish independently while queued payloads stay bounded.
    const budget = limit ? Math.floor(MAX_IMAGE_BYTES / limit) : 0;
    this.readSlots = Math.min(4, budget);
    // When all normal reads stall, let two single-chunk images use any
    // remaining budget. Reserve the same full limit even for a short header.
    this.totalSlots = Math.min(6, budget);
    this.activeReads = new Set();
    this.scheduled = false;
    this.destroyed = false;
  }

  get reading() { return this.activeReads.size; }

  matches(event) {
    return this.enabled && event?.method === 'Fetch.requestPaused'
      && event.params?.resourceType === 'Image' && event.params.responseStatusCode !== undefined;
  }

  observe(event) {
    if (this.destroyed) return;
    this.loads.observe(event, this.operations, (key, state) => {
      this.smallQueue.delete(key);
      if (this.queue.delete(key)) this.run(key, state, state.event, state.connection, 'abort');
      else if (state.reader) state.reader.abort(FRAME_ENDED);
      else this.scheduleReads();
    });
  }

  handlePaused(event, connection) {
    if (this.destroyed) return Promise.resolve();
    const key = requestKey(event.sessionId, event.params.requestId);
    if (this.operations.has(key)) return this.operations.get(key).promise;
    const state = {
      ...Promise.withResolvers(), sessionId: event.sessionId, networkId: event.params.networkId,
      controller: new AbortController(),
    };
    state.load = this.loads.take(event, key);
    this.operations.set(key, state);
    const { requestId, responseStatusCode: status, responseHeaders = [], request, responseErrorReason } = event.params;
    const bodyless = responseErrorReason != null || request?.method === 'HEAD' || status < 200
      || status >= 300 || status === 204 || status === 205;
    const length = decodedLength(responseHeaders);
    const tooLarge = length > this.limit;
    if (state.load?.ended || !this.enabled || bodyless || tooLarge || this.queue.size + this.reading >= MAX_PENDING_READS) {
      // These decisions need no body or read slot. In particular a redirect
      // must never sit behind a stalled stream, even when the queue is full.
      const action = state.load?.ended ? 'abort' : !this.enabled || bodyless ? 'continue' : 'block';
      this.run(key, state, { sessionId: event.sessionId, params: { requestId } }, connection, action);
    } else {
      // Queued images need no initiator, request headers or full request URL.
      state.event = { sessionId: event.sessionId, params: { requestId, responseStatusCode: status, responseHeaders } };
      state.connection = connection;
      this.queue.add(key);
      if (length <= READ_CHUNK_BYTES) this.smallQueue.add(key);
      this.scheduleReads();
    }
    return state.promise;
  }

  availableQueue() {
    if (this.destroyed || !this.queue.size) return;
    let used = this.reading;
    if (used >= this.readSlots) {
      // An abandoned open will only close its handle. It cannot allocate
      // a decoded body. Allow at most one extra batch of these handoffs.
      // A stream that started reading keeps its reservation through close.
      let abandoned = 0;
      for (const state of this.activeReads) {
        if (!state.reader && (state.controller.signal.aborted || state.load?.ended)) abandoned++;
      }
      used -= Math.min(abandoned, this.totalSlots);
    }
    if (used < this.readSlots) return this.queue;
    if (used < this.totalSlots) return this.smallQueue;
  }

  scheduleReads() {
    if (this.scheduled || !this.availableQueue()?.size) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      while (this.queue.size) {
        const available = this.availableQueue();
        if (!available?.size) break;
        const key = available.values().next().value;
        this.queue.delete(key);
        this.smallQueue.delete(key);
        const state = this.operations.get(key);
        // A network failure forgets its Fetch pause before the awaiting
        // reader gets to its finally block. Keep a separate session lifetime
        // from admission through IO.close, including that handoff.
        state.disposal = new AbortController();
        this.activeReads.add(state);
        this.run(key, state, state.event, state.connection, 'read');
      }
    });
  }

  async run(key, state, event, connection, action) {
    try {
      await this.filter(event, connection, state, action);
      state.resolve();
    } catch (error) {
      state.reject(error);
    } finally {
      this.loads.release(state.load);
      if (this.operations.get(key) === state) this.operations.delete(key);
    }
  }

  async filter({ sessionId, params }, connection, state, action) {
    const { signal } = state.controller;
    const { requestId, responseStatusCode: status, responseHeaders: headers = [] } = params;
    const command = (method, values, timeout = 6000, lifetime = signal, trackTimeouts = !method.startsWith('IO.')) =>
      runCancellable(lifetime, active => connection.command(method, values, { sessionId, timeout, signal: active, trackTimeouts }),
        timeout + 1000, 'Image response command timed out: ' + method);
    const block = () => command('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
    const cancelObsolete = () => abortObsoleteResponse(signal, () =>
      command('Fetch.failRequest', { requestId, errorReason: 'Aborted' }, 2000, signal, false))
      .catch(error => this.onError?.(error));
    let stream, obsolete = false;
    try {
      if (action === 'abort') { await cancelObsolete(); return; }
      if (action === 'continue') {
        await command('Fetch.continueRequest', { requestId });
        return;
      }
      if (action === 'block') {
        await block();
        return;
      }
      // Chromium can allocate the handle before Network.loadingFailed
      // reaches us. Keep the handoff alive until the session ends, even
      // after cancelling the request. A late handle only needs IO.close.
      const opened = await command('Fetch.takeResponseBodyAsStream', { requestId }, 6000, state.disposal.signal, false);
      stream = (opened.result || opened).stream;
      if (signal.aborted) return;
      if (!stream) throw Error('Image response stream missing');
      if (state.load?.ended) throw FRAME_ENDED;
      state.reader = new AbortController();
      const reading = AbortSignal.any([signal, state.reader.signal]);
      const body = await readBoundedStream({
        signal: reading, limit: this.limit, deadline: performance.now() + 30000,
        read: (size, remaining) => command('IO.read', { handle: stream, size }, Math.min(6000, remaining), reading),
      });
      reading.throwIfAborted();
      if (!body) { await block(); return; }
      const responseHeaders = headers.filter(header =>
        !['content-encoding', 'content-length', 'transfer-encoding'].includes(header.name.toLowerCase()));
      responseHeaders.push({ name: 'Content-Length', value: String(body.length) });
      await command('Fetch.fulfillRequest', {
        requestId, responseCode: status, responseHeaders, body: body.toString('base64'),
      });
    } catch (error) {
      // Navigation can end a pause while the response stream is still readable.
      if (signal.aborted || ENDED_INTERCEPTION.test(error?.message)) return;
      // A frame can disappear while the open, fulfillment or final block
      // is pending. Only an unreleased live pause warrants a browser stop.
      if (error === FRAME_ENDED || state.load?.ended) { obsolete = true; return; }
      try {
        await block();
        if (signal.aborted || state.load?.ended) return;
        error.released = true;
      } catch (release) {
        if (signal.aborted || ENDED_INTERCEPTION.test(release?.message)) return;
        if (state.load?.ended) { obsolete = true; return; }
        throw new AggregateError([error, release], 'Image filter failed and could not release request');
      }
      throw error;
    } finally {
      if (action === 'read') {
        // The stream owns the byte reservation until IO.close finishes.
        // An outstanding abort reply still belongs to the pause, but
        // waiting for it need not delay the next tab's reads.
        if (obsolete) await Promise.all([cancelObsolete(), this.finishRead(state, stream, command)]);
        else await this.finishRead(state, stream, command);
      } else if (obsolete) await cancelObsolete();
    }
  }

  async finishRead(state, stream, command) {
    const { signal } = state.disposal;
    try {
      if (stream && !signal.aborted) await command('IO.close', { handle: stream }, 6000, signal);
    } catch (error) {
      if (!signal.aborted && !state.controller.signal.aborted && !ENDED_INTERCEPTION.test(error?.message)) this.onError?.(error);
    } finally {
      this.activeReads.delete(state);
      this.scheduleReads();
    }
  }

  cancelWhere(matches) {
    for (const [key, state] of this.operations) {
      if (!matches(state)) continue;
      this.queue.delete(key);
      this.smallQueue.delete(key);
      this.operations.delete(key);
      state.controller.abort();
      state.resolve();
    }
    this.scheduleReads();
  }

  cleanupFailedRequest(event) {
    this.loads.forget(event.sessionId, event.params?.requestId);
    this.cancelWhere(state => matchesFailedLoad(state, event));
  }

  cleanupSession(sessionId, { stillAttached = false } = {}) {
    this.loads.cleanupSession(sessionId);
    if (!stillAttached) {
      for (const state of this.activeReads) {
        if (state.sessionId === sessionId) state.disposal.abort();
      }
    }
    this.cancelWhere(state => state.sessionId === sessionId);
  }

  destroy() {
    this.destroyed = true;
    this.loads.clear();
    for (const state of this.activeReads) state.disposal.abort();
    this.cancelWhere(() => true);
  }
}

module.exports = { ImageSizeFilter, MAX_IMAGE_BYTES };
