'use strict';

const { runCancellable } = require('../network/cdp-operation');
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const ENDED_INTERCEPTION = /^(?:Invalid InterceptionId|Target closed|Session closed|Session with given id not found|No session with given id)\.?$/i;

class ImageSizeFilter {
  constructor({ limit = 0, onError } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 0 || limit > MAX_IMAGE_BYTES) throw RangeError('Image threshold must be 0–8 MiB');
    this.limit = limit;
    this.enabled = limit > 0;
    this.onError = onError;
    this.operations = new Map();
    this.running = false;
    this.destroyed = false;
  }

  matches(event) {
    return this.enabled && event?.method === 'Fetch.requestPaused'
      && event.params?.resourceType === 'Image' && event.params.responseStatusCode !== undefined;
  }

  handlePaused(event, connection) {
    if (this.destroyed) return Promise.resolve();
    const key = JSON.stringify([event.sessionId || '', event.params.requestId]);
    if (this.operations.has(key)) return this.operations.get(key).promise;
    if (this.operations.size >= 512) return Promise.reject(Error('Image policy queue exceeds 512 requests'));
    const state = { ...Promise.withResolvers(), event, connection, controller: new AbortController() };
    this.operations.set(key, state);
    if (!this.running) {
      this.running = true;
      queueMicrotask(() => this.drain());
    }
    return state.promise;
  }

  // Keep just one image body in memory. Map insertion order gives us a FIFO
  // whose queued entries can be removed immediately on detach.
  async drain() {
    while (this.operations.size) {
      const [key, state] = this.operations.entries().next().value;
      try {
        await this.filter(state.event, state.connection, state.controller.signal);
        state.resolve();
      } catch (error) {
        state.reject(error);
      } finally {
        if (this.operations.get(key) === state) this.operations.delete(key);
      }
    }
    this.running = false;
  }

  async filter({ sessionId, params }, connection, signal) {
    const { requestId, responseStatusCode: status, responseHeaders: headers = [] } = params;
    const command = (method, values) => runCancellable(signal, () =>
      connection.command(method, values, { sessionId, timeout: 6000, signal }));
    const block = () => command('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
    let stream;
    try {
      if (status < 200 || status >= 300 || [204, 205].includes(status)) {
        await command('Fetch.continueRequest', { requestId });
        return;
      }
      const length = headers.find(header => header.name.toLowerCase() === 'content-length')?.value;
      if (length && /^\d+$/.test(length) && Number(length) > this.limit) {
        await block();
        return;
      }
      const opened = await command('Fetch.takeResponseBodyAsStream', { requestId });
      stream = (opened.result || opened).stream;
      if (!stream) throw Error('Image response stream missing');
      let size = 0, empty = 0;
      const chunks = [], deadline = performance.now() + 30000;
      for (;;) {
        if (performance.now() > deadline) throw Error('Image response exceeds 30 second read budget');
        const response = await command('IO.read', { handle: stream, size: Math.min(65536, this.limit - size + 1) });
        const data = response.result || response;
        const chunk = Buffer.from(data.data || '', data.base64Encoded ? 'base64' : 'utf8');
        size += chunk.length;
        if (size > this.limit) {
          await block();
          return;
        }
        if (chunk.length) { chunks.push(chunk); empty = 0; }
        else if (!data.eof && ++empty >= 3) throw Error('Image response stream did not advance');
        if (data.eof) break;
      }
      const responseHeaders = headers.filter(header =>
        !['content-encoding', 'content-length', 'transfer-encoding'].includes(header.name.toLowerCase()));
      responseHeaders.push({ name: 'Content-Length', value: String(size) });
      await command('Fetch.fulfillRequest', {
        requestId, responseCode: status, responseHeaders, body: Buffer.concat(chunks, size).toString('base64'),
      });
    } catch (error) {
      // Navigation can end a pause while the response stream is still readable.
      if (signal.aborted || ENDED_INTERCEPTION.test(error?.message)) return;
      try { await block(); error.released = true; }
      catch (release) {
        if (signal.aborted || ENDED_INTERCEPTION.test(release?.message)) return;
        throw new AggregateError([error, release], 'Image filter failed and could not release request');
      }
      throw error;
    } finally {
      if (stream && !signal.aborted) {
        try { await command('IO.close', { handle: stream }); }
        catch (error) { if (!signal.aborted) this.onError?.(error); }
      }
    }
  }

  cancelWhere(matches) {
    for (const [key, state] of this.operations) {
      if (!matches(state.event)) continue;
      this.operations.delete(key);
      state.controller.abort();
      state.resolve();
    }
  }

  cleanupSession(sessionId) { this.cancelWhere(event => event.sessionId === sessionId); }

  destroy() {
    this.destroyed = true;
    this.cancelWhere(() => true);
  }
}

module.exports = { ImageSizeFilter, MAX_IMAGE_BYTES };
