'use strict';
const fs=require('node:fs/promises'),path=require('node:path'),http=require('node:http'),crypto=require('node:crypto');
const {buildZip}=require('./zip-writer');
const { FirefoxResponseChunks } = require('./firefox-response-chunks');
const { runCancellable } = require('../network/cdp-operation');
const EXTENSION_ID='image-policy@openbrowser.local',MAX_IMAGE_BYTES=8*1024*1024;
function backgroundSource({limit,reportUrl}){
 return `'use strict';
const ResponseChunks = ${FirefoxResponseChunks};
const limit=${limit},reportUrl=${JSON.stringify(reportUrl)},maximumBuffered=64*1024*1024,maximumActive=512;
const operations = new Map();
const requestFilter = { urls: ['http://*/*', 'https://*/*'], types: ['image'] };
const missingRequests = new Map();
const instance = crypto.randomUUID();
let buffered = 0, allowed = 0, blocked = 0, failures = 0, sequence = 0;
// A full buffer can reject hundreds of images at once. Keep only the
// distinct internal error codes and one outstanding ordinary report.
// Counters always include every outcome, even when reports are combined.
const reasons = new Set();
let timer, dirty = false, sending = false, fatalPending = false;
async function report(type, reason) {
  if (reason) console.error('OpenBrowser image policy: ' + reason);
  const body = JSON.stringify({ type, reason, instance, sequence: ++sequence, active: operations.size, pendingErrors: missingRequests.size,
    buffered, allowed, blocked, failures, limit });
  try {
    const response = await fetch(reportUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body, signal: AbortSignal.timeout(3000) });
    if (!response.ok) throw Error('Native image policy report rejected');
  } catch (error) {
    // An unsuccessful ready report leaves the host's startup barrier closed.
    console.error('OpenBrowser image policy report failed', error);
  }
}
async function flush() {
  timer = null;
  sending = true;
  dirty = false;
  const reason = reasons.values().next().value;
  reasons.delete(reason);
  try { await report(reason ? 'error' : 'stats', reason); }
  finally {
    sending = false;
    if (dirty || reasons.size) publish();
  }
}
function publish() {
  dirty = true;
  if (!sending && !timer) timer = setTimeout(flush, 25);
}
function failed(reason) {
  failures++;
  if (reason === 'response-filter-close') {
    // Never defer the host's stop decision behind an ordinary report.
    if (!fatalPending) {
      fatalPending = true;
      void report('error', reason).finally(() => { fatalPending = false; });
    }
    return;
  }
  reasons.add(reason);
  publish();
}
function clear(state) {
  clearTimeout(state.timer);
  buffered -= state.bytes;
  state.chunks = null;
  state.bytes = 0;
  if (operations.get(state.id) === state) operations.delete(state.id);
  publish();
}
function end(state, pass, reason) {
  if (state.closed) return;
  state.closed = true;
  let failedTransfer = false;
  try {
    if (pass) {
      for (const chunk of state.chunks.take()) state.filter.write(chunk);
    }
  } catch (_) { failedTransfer = true; }
  // Even if writing to a closing tab failed, retire the native channel.
  try { state.filter.close(); }
  catch (_) { failedTransfer = true; }
  clear(state);
  if (!pass) blocked++;
  else if (!failedTransfer) allowed++;
  if (failedTransfer) failed('response-filter-close');
  if (reason) failed(reason);
}
// A tab can close between headers and stream startup. Firefox may
// report only a network abort, or fail the stream first with an invalid
// id. Retire the payload immediately in either order. In the latter
// case keep only a bounded set of ids while waiting for confirmation.
function deferMissingRequestFailure(id) {
  if (missingRequests.size >= maximumActive || missingRequests.has(id)) {
    failed('response-filter-network-error');
    return;
  }
  missingRequests.set(id, setTimeout(() => {
    missingRequests.delete(id);
    failed('response-filter-network-error');
  }, 1500));
}
browser.webRequest.onErrorOccurred.addListener(({ requestId, error }) => {
  const state = operations.get(requestId);
  if (state && !state.closed) {
    state.closed = true;
    clear(state);
    // The transport has already failed. A stream that never started
    // cannot be closed, and a partially read one must not write back.
    try {
      if (state.filter.status !== 'uninitialized') state.filter.close();
    } catch (_) { /* native channel already gone */ }
  } else if (missingRequests.has(requestId)) {
    clearTimeout(missingRequests.get(requestId));
    missingRequests.delete(requestId);
    publish();
  } else return;
  if (!['NS_BINDING_ABORTED', 'NS_BINDING_REDIRECTED', 'NS_ERROR_ABORT'].includes(error)) {
    failed('response-filter-network-error');
  }
}, requestFilter);
browser.webRequest.onHeadersReceived.addListener(details => {
  if (details.statusCode < 200 || details.statusCode >= 300 || [204, 205].includes(details.statusCode)) return;
  if (operations.size >= maximumActive) { blocked++; failed('active-image-limit'); return { cancel: true }; }
  let filter;
  try { filter = browser.webRequest.filterResponseData(details.requestId); }
  catch (_) { blocked++; failed('response-filter-create'); return { cancel: true }; }
  const state = { id: details.requestId, filter, chunks: new ResponseChunks(), bytes: 0, closed: false };
  operations.set(state.id, state);
  publish();
  state.timer = setTimeout(() => end(state, false, 'image-read-timeout'), 30000);
  filter.ondata = event => {
    if (state.closed) return;
    const bytes = event.data.byteLength;
    if (state.bytes + bytes > limit) { end(state, false); return; }
    if (buffered + bytes > maximumBuffered) { end(state, false, 'buffered-image-limit'); return; }
    state.chunks.push(event.data);
    state.bytes += bytes;
    buffered += bytes;
    publish();
  };
  filter.onstop = () => end(state, true);
  filter.onerror = () => {
    if (state.closed) return;
    state.closed = true;
    clear(state);
    const error = String(filter.error || '');
    if (error === 'Invalid request ID') deferMissingRequestFailure(state.id);
    else if (!/aborted|cancel|redirect|NS_BINDING_ABORTED/i.test(error)) failed('response-filter-network-error');
  };
}, requestFilter, ['blocking']);
// The native host accepts this only after the listener is installed.
void report('ready');`;
}
class FirefoxImageFilter {
  constructor({ limit, onError } = {}) {
    if (!Number.isSafeInteger(limit) || limit <= 0 || limit > MAX_IMAGE_BYTES) {
      throw RangeError('Firefox image threshold must be 1–8 MiB');
    }
    this.limit = limit;
    this.onError = onError;
    this.nonce = crypto.randomBytes(32).toString('hex');
    this.stats = { active: 0, pendingErrors: 0, buffered: 0, allowed: 0, blocked: 0, failures: 0 };
    this.reportInstance = null;
    this.reportSequence = 0;
    this.sockets = new Set();
    this.closed = false;
    this.installed = false;
    this.controller = new AbortController();
    this.ready = new Promise((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    this.ready.catch(() => {});
  }

  notifyError(error) {
    if (this.closed) return;
    // A diagnostic callback must not throw back into an HTTP error handler
    // or leave a rejected promise after the response has already been sent.
    try { Promise.resolve(this.onError?.(error)).catch(() => {}); }
    catch (_) {}
  }

  install(connection, root) {
    if (this.closed) return Promise.reject(this.controller.signal.reason);
    if (!this.installing) {
      this.installing = this.start(connection, root).catch(async error => {
        await this.close();
        throw error;
      });
    }
    return this.installing;
  }

  async start(connection, root) {
    const { signal } = this.controller;
    this.server = http.createServer({ maxHeaderSize: 8192 }, (req, res) => {
      this.handle(req, res).catch(error => {
        this.notifyError(error);
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
    this.server.requestTimeout = 4000;
    this.server.headersTimeout = 4000;
    this.server.on('connection', socket => {
      if (this.closed) { socket.destroy(); return; }
      this.sockets.add(socket);
      socket.once('close', () => this.sockets.delete(socket));
      socket.setTimeout(4000, () => socket.destroy());
    });
    this.listening = new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        this.server.removeListener('error', reject);
        this.server.on('error', error => this.notifyError(error));
        resolve();
      });
    });
    await this.listening;
    signal.throwIfAborted();
    this.port = this.server.address().port;
    const origin = 'http://127.0.0.1:' + this.port;
    const reportUrl = origin + '/report/' + this.nonce;
    const manifest = {
      manifest_version: 2, name: 'OpenBrowser image size policy', version: '1.0',
      browser_specific_settings: { gecko: { id: EXTENSION_ID } },
      permissions: ['webRequest', 'webRequestBlocking', 'http://*/*', 'https://*/*'],
      background: { scripts: ['background.js'] },
      content_security_policy: "script-src 'self'; object-src 'none'; connect-src " + origin,
    };
    const file = path.join(root, 'OpenBrowserImagePolicy.xpi');
    const temporary = file + '.' + crypto.randomUUID() + '.tmp';
    try {
      await fs.writeFile(temporary, buildZip([
        { name: 'manifest.json', data: JSON.stringify(manifest) },
        { name: 'background.js', data: backgroundSource({ limit: this.limit, reportUrl }) },
      ]), { mode: 0o600, signal });
      signal.throwIfAborted();
      await fs.rename(temporary, file);
    } catch (error) {
      await fs.rm(temporary, { force: true });
      throw signal.aborted ? signal.reason : error;
    }
    // A ready report can arrive before the install reply. Require both, and
    // stop dispatching commands as soon as teardown owns this installation.
    const command = (method, params) => runCancellable(signal, () => connection.command(method, params));
    const timer = setTimeout(() => this.controller.abort(Error('Firefox 图片过滤器未就绪')), 10000);
    try {
      await command('network.setCacheBehavior', { cacheBehavior: 'bypass' });
      const result = await command('webExtension.install', { extensionData: { type: 'path', path: file } });
      if (result.extension !== EXTENSION_ID) throw Error('Firefox 图片过滤器身份不匹配');
      await runCancellable(signal, () => this.ready);
      signal.throwIfAborted();
      this.installed = true;
      return this;
    } finally { clearTimeout(timer); }
  }

  async handle(req, res) {
    const finish = status => { res.writeHead(status); res.end(); };
    if (this.closed || req.method !== 'POST' || req.url !== '/report/' + this.nonce
        || req.headers.host !== '127.0.0.1:' + this.port) return finish(404);
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return finish(415);

    const chunks = [];
    let bytes = 0;
    for await (const chunk of req) {
      bytes += chunk.length;
      if (bytes > 1024) { finish(413); req.destroy(); return; }
      chunks.push(chunk);
    }
    let value;
    try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { return finish(400); }
    const keys = ['active', 'pendingErrors', 'buffered', 'allowed', 'blocked', 'failures'];
    if (this.closed || !value || !['ready', 'stats', 'error'].includes(value.type) || value.limit !== this.limit
        || typeof value.instance !== 'string' || !/^[0-9a-f-]{36}$/i.test(value.instance)
        || !Number.isSafeInteger(value.sequence) || value.sequence < 1
        || keys.some(key => !Number.isSafeInteger(value[key]) || value[key] < 0)
        || value.active > 512 || value.pendingErrors > 512 || value.buffered > 64 * 1024 * 1024) return finish(400);

    // Firefox can restart an extension without reopening the host or
    // changing its report URL. Only a new listener can reset the sequence.
    if (!this.reportInstance || (value.type === 'ready' && this.reportInstance !== value.instance)) {
      this.reportInstance = value.instance;
      this.reportSequence = 0;
    }
    if (this.reportInstance !== value.instance) return finish(204);
    // A fatal notification can overtake a regular sample. Preserve its
    // action but never let a late report resurrect already drained work.
    if (value.sequence > this.reportSequence) {
      this.reportSequence = value.sequence;
      this.stats = Object.fromEntries(keys.map(key => [key, value[key]]));
    }
    finish(204);
    if (value.type === 'ready') this.resolveReady();
    if (value.type === 'error') {
      const error = Error('Firefox 图片过滤失败：' + String(value.reason || 'unknown').slice(0, 80));
      this.notifyError(Object.assign(error, { code: 'IMAGE_SIZE_FILTER_ERROR', fatal: value.reason === 'response-filter-close' }));
    }
  }

  close() {
    if (this.closing) return this.closing;
    this.closed = true;
    this.installed = false;
    this.controller.abort(Error('Firefox 图片过滤器已停止'));
    this.rejectReady(this.controller.signal.reason);
    this.stats = { ...this.stats, active: 0, pendingErrors: 0, buffered: 0 };
    this.closing = (async () => {
      // listen() may still be binding when cancellation arrives. A single
      // check of server.listening here would miss that future listener.
      await this.listening?.catch(() => {});
      for (const socket of this.sockets) socket.destroy();
      this.sockets.clear();
      if (this.server?.listening) {
        await new Promise((resolve, reject) => this.server.close(error => error ? reject(error) : resolve()));
      }
    })();
    return this.closing;
  }
}
module.exports = {FirefoxImageFilter,MAX_IMAGE_BYTES };
