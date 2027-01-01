'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { writeRawAtomically } = require('../engine/state-storage');
const { BoundedWorkQueue } = require('../network/bounded-work-queue');
const { buildZip } = require('./zip-writer');
const { FirefoxResponseChunks } = require('./firefox-response-chunks');
const { isJavaScriptMime, JAVASCRIPT_MIMES, MAX_WORKER_BYTES } = require('./worker-source');
const { workerInjectionPosition } = require('./worker-source-position');

const EXTENSION_ID = 'local-workers@openbrowser.local';
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '::1'];
const LOOPBACK_URLS = LOOPBACK_HOSTS.flatMap(host => ['http', 'https'].map(scheme =>
  scheme + '://' + (host.includes(':') ? '[' + host + ']' : host) + '/*'));

// Serialized into the extension background page. Gecko's StreamFilter supplies
// decoded bytes, even when the HTTP response uses gzip or Brotli.
function workerResponseListener(webRequest, urls, source, syntax, insertAt, isJavaScript, maxWorkerBytes, WorkQueue, ResponseChunks) {
  const workerRequests = new Set();
  const streams = new Map();
  const workerDestinations = new Set(['worker', 'sharedworker', 'serviceworker']);
  const staleHeaders = new Set(['cache-control', 'content-length', 'content-md5', 'etag', 'digest', 'content-digest', 'repr-digest']);
  const requestFilter = { urls, types: ['script'] };
  // Holding an onHeadersReceived promise can prevent unrelated filters from
  // draining. Suspend only the individual response stream while queued.
  const filters = new WorkQueue({ concurrency: 64, maxQueued: 256, waitMs: 8000 });
  const maxBuffered = 2 * maxWorkerBytes;
  let buffered = 0;

  const header = (headers = [], name) => headers.find(entry => entry.name.toLowerCase() === name)?.value;
  const forget = ({ requestId }) => { workerRequests.delete(requestId); };
  webRequest.onCompleted.addListener(forget, requestFilter);
  // A tab can close before Gecko starts the stream. The network
  // error may be its only terminal event, including for queued work.
  webRequest.onErrorOccurred.addListener(details => {
    forget(details);
    streams.get(details.requestId)?.();
  }, requestFilter);
  webRequest.onBeforeRedirect.addListener(forget, requestFilter);
  webRequest.onBeforeSendHeaders.addListener(({ requestId, method, requestHeaders }) => {
    if (method !== 'HEAD' && workerDestinations.has(header(requestHeaders, 'sec-fetch-dest'))) {
      workerRequests.add(requestId);
    }
  }, requestFilter, ['requestHeaders']);

  webRequest.onHeadersReceived.addListener(details => {
    const { requestId, statusCode, responseHeaders } = details;
    if (!workerRequests.has(requestId) || statusCode < 200 || statusCode >= 300
      || statusCode === 204 || statusCode === 205 || !isJavaScript(header(responseHeaders, 'content-type'))) return;
    const contentLength = Number(header(responseHeaders, 'content-length'));
    if (statusCode === 206 || header(responseHeaders, 'content-range')
      || contentLength > maxWorkerBytes) return { cancel: true };
    workerRequests.delete(requestId);
    const owner = new AbortController();
    let waiting, filter;
    try { waiting = filters.acquire(owner.signal); }
    catch (_) { return { cancel: true }; }
    try { filter = webRequest.filterResponseData(requestId); }
    catch (_) {
      if (!waiting) filters.release();
      else { owner.abort(); waiting.catch(() => {}); }
      return { cancel: true };
    }
    let hasSlot = !waiting, suspended = false, ended = false;
    let bytes = 0;
    let closed = false;
    let chunks = new ResponseChunks();
    function finish(close) {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      if (streams.get(requestId) === cancel) streams.delete(requestId);
      buffered -= bytes;
      chunks = null;
      if (hasSlot) filters.release();
      else owner.abort();
      if (close) {
        try { filter.close(); } catch (_) { /* channel already gone */ }
      }
    }
    const cancel = () => finish(true);
    streams.set(requestId, cancel);
    const timer = setTimeout(cancel, 30000);
    if (waiting) {
      // A request can finish, fail, or be granted the slot before its
      // stream starts. Release exactly once on either side of that handoff.
      filter.onstart = () => {
        if (closed || hasSlot) return;
        try { filter.suspend(); suspended = true; }
        catch (_) { finish(true); }
      };
      waiting.then(() => {
        if (closed) { filters.release(); return; }
        hasSlot = true;
        if (ended) writeResponse();
        else if (suspended) filter.resume();
      }).catch(() => finish(true));
    }
    filter.ondata = ({ data }) => {
      if (closed) return;
      if (bytes + data.byteLength > maxWorkerBytes || buffered + data.byteLength > maxBuffered) {
        finish(true);
        return;
      }
      bytes += data.byteLength;
      buffered += data.byteLength;
      chunks.push(data);
    };
    function writeResponse() {
      if (closed) return;
      if (!hasSlot) { ended = true; return; }
      try {
        const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
        const text = chunks.take().map(chunk => decoder.decode(chunk, { stream: true })).join('') + decoder.decode();
        const bom = text.charCodeAt(0) === 0xfeff ? 1 : 0;
        const position = bom + insertAt(text.slice(bom), syntax);
        filter.write(new TextEncoder().encode(text.slice(0, position) + '\n;' + source + '\n;' + text.slice(position)));
      } finally { finish(true); }
    }
    filter.onstop = writeResponse;
    filter.onerror = () => finish(false);

    return { responseHeaders: [
      ...responseHeaders.filter(entry => !staleHeaders.has(entry.name.toLowerCase())),
      { name: 'Cache-Control', value: 'no-store' },
    ] };
  }, requestFilter, ['blocking', 'responseHeaders']);
}

async function installFirefoxWorkerFilter(connection, root, workerSource, { allHttpOrigins = false, documentSource } = {}) {
  const urls = allHttpOrigins ? ['http://*/*', 'https://*/*'] : LOOPBACK_URLS;
  const acorn = await fs.readFile(path.join(__dirname, 'vendor', 'acorn-runtime.js'), 'utf8');
  const filter = `'use strict';
const JAVASCRIPT_MIMES = new Set(${JSON.stringify([...JAVASCRIPT_MIMES])});
(${workerResponseListener})(browser.webRequest, ${JSON.stringify(urls)}, ${JSON.stringify(workerSource)},
  globalThis.acorn, ${workerInjectionPosition}, ${isJavaScriptMime}, ${MAX_WORKER_BYTES}, ${BoundedWorkQueue}, ${FirefoxResponseChunks});
`;
  const manifest = {
    manifest_version: 2,
    name: 'OpenBrowser Worker delivery',
    version: '1.0',
    browser_specific_settings: { gecko: { id: EXTENSION_ID } },
    permissions: ['webRequest', 'webRequestBlocking', 'webRequestFilterResponse',
      'webRequestFilterResponse.serviceWorkerScript', ...urls],
    background: { scripts: ['acorn.js', 'worker-filter.js'] },
  };
  // Keep the document script in the temporary extension already installed
  // for this profile. It runs in the page, without extension privileges.
  // A loopback-only Worker fixture must never become a global document hook.
  const documentStart = allHttpOrigins && typeof documentSource === 'string' && documentSource.length > 0;
  if (documentStart) {
    manifest.content_scripts = [{
      matches: urls, js: ['document.js'], world: 'MAIN', run_at: 'document_start',
      all_frames: true, match_about_blank: true, match_origin_as_fallback: true,
    }];
  }
  const extensionPath = path.join(root, 'OpenBrowserLocalWorkers.xpi');
  await writeRawAtomically(extensionPath, buildZip([
    { name: 'manifest.json', data: JSON.stringify(manifest) },
    { name: 'acorn.js', data: acorn },
    { name: 'worker-filter.js', data: filter },
    ...(documentStart ? [{ name: 'document.js', data: documentSource }] : []),
  ]));
  const result = await connection.command('webExtension.install', { extensionData: { type: 'path', path: extensionPath } });
  if (result.extension !== EXTENSION_ID) throw Error('Firefox Worker 过滤器身份不匹配');
  return { documentStart };
}

module.exports = { installFirefoxWorkerFilter, LOOPBACK_HOSTS };
