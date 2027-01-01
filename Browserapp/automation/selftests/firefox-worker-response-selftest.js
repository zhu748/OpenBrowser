'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const zlib = require('node:zlib');
const { FirefoxWorkerMitmProxy } = require('../firefox-worker-mitm-proxy');
const { injectWorkerSource } = require('../worker-source');

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { installFirefoxWorkerFilter } = require('../firefox-local-workers');
const { open } = require('../zip-reader');
const { FirefoxResponseChunks } = require('../firefox-response-chunks');

function checkFragmentedResponses() {
  const chunks = new FirefoxResponseChunks();
  for (let i = 0; i < 65537; i++) chunks.push(Uint8Array.of(i).buffer);
  const parts = chunks.take();
  assert.ok(parts.length <= 17, 'fragment counts must not grow with one-byte deliveries');
  assert.deepEqual(Buffer.concat(parts.map(data => Buffer.from(data))),
    Buffer.from(Array.from({ length: 65537 }, (_, i) => i & 255)));
  const expected = [];
  for (const n of [0, 1, 4095, 4095, 4095, 31, 18, 4096, 8192, 5, 2]) {
    const data = new Uint8Array(n).fill(n % 251);
    expected.push(data);
    chunks.push(data.buffer);
  }
  const mixed = chunks.take();
  assert.ok(mixed.every(part => part.byteLength > 0));
  assert.deepEqual(Buffer.concat(mixed.map(data => Buffer.from(data))), Buffer.concat(expected));
  assert.deepEqual(chunks.take(), []);
}

// Exercise the actual serialized extension, including the queue class. A
// blocking onHeadersReceived promise would prevent Gecko draining streams.
async function checkStreamQueue() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ob-worker-streams-'));
  let archive;
  try {
    const target = { async command(method, { extensionData }) {
      assert.equal(method, 'webExtension.install');
      archive = open(await fs.readFile(extensionData.path));
      return { extension: 'local-workers@openbrowser.local' };
    } };
    const documentSource = 'window.example = true;';
    const local = await installFirefoxWorkerFilter(target, root, 'self.installed = true;', { documentSource });
    assert.equal(local.documentStart, false);
    assert.equal(JSON.parse(archive.readText('manifest.json')).content_scripts, undefined);
    const installed = await installFirefoxWorkerFilter(target, root, 'self.installed = true;', { allHttpOrigins: true, documentSource });
    assert.equal(installed.documentStart, true);
    const manifest = JSON.parse(archive.readText('manifest.json'));
    assert.deepEqual(manifest.content_scripts, [{
      matches: ['http://*/*', 'https://*/*'], js: ['document.js'], world: 'MAIN', run_at: 'document_start',
      all_frames: true, match_about_blank: true, match_origin_as_fallback: true,
    }]);
    assert.equal(archive.readText('document.js'), documentSource);
    assert.ok(!manifest.background.scripts.includes('document.js'));
    assert.ok(!manifest.permissions.includes('file:///*'));
  } finally { await fs.rm(root, { recursive: true, force: true }); }

  const callbacks = {}, streams = new Map(), timers = new Set();
  const webRequest = { filterResponseData(id) {
    if (id === 'unavailable') throw new Error('channel closed');
    const stream = {
      suspend() { this.suspended = true; },
      resume() { this.suspended = false; },
      close() { this.closed = true; },
      write(data) { this.text = new TextDecoder().decode(data); },
    };
    streams.set(id, stream);
    return stream;
  } };
  for (const event of ['onBeforeSendHeaders', 'onHeadersReceived', 'onCompleted', 'onErrorOccurred', 'onBeforeRedirect']) {
    webRequest[event] = { addListener(fn) { callbacks[event] = fn; } };
  }
  const env = vm.createContext({
    browser: { webRequest }, AbortController, TextDecoder, TextEncoder, performance,
    setTimeout(fn, ms) { const timer = { fn, ms }; timers.add(timer); return timer; },
    clearTimeout(timer) { timers.delete(timer); },
  });
  for (const file of ['acorn.js', 'worker-filter.js']) vm.runInContext(archive.readText(file), env);
  const start = requestId => {
    callbacks.onBeforeSendHeaders({ requestId, method: 'GET',
      requestHeaders: [{ name: 'Sec-Fetch-Dest', value: 'worker' }] });
    const response = callbacks.onHeadersReceived({ requestId, statusCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'application/javascript' }] });
    assert.equal(response.then, undefined, 'must not block headers while waiting for capacity');
    if (response.cancel) return null;
    const stream = streams.get(requestId);
    stream.onstart?.();
    return stream;
  };
  const turn = () => new Promise(resolve => setImmediate(resolve));
  const active = Array.from({ length: 64 }, (_, i) => start(i));
  assert.ok(active.every(stream => !stream.suspended));
  assert.equal(start('unavailable'), null);
  const cancelled = start('cancel'), handoff = start('handoff'), queued = start('waiting');
  assert.ok(cancelled.suspended && handoff.suspended && queued.suspended);
  cancelled.onerror();
  active[0].onerror();
  handoff.onerror(); // after grant and before the waiting promise resumes
  await turn();
  assert.equal(queued.suspended, false);
  assert.equal(handoff.suspended, true);
  queued.ondata({ data: new TextEncoder().encode('postMessage(1);').buffer });
  queued.onstop();
  assert.match(queued.text, /self\.installed = true;[\s\S]*postMessage/);
  assert.ok(queued.closed);
  const fragmented = start('split-utf8');
  // Split a three-byte UTF-8 code point across two compacted parts.
  const script = '/*' + 'x'.repeat(4093) + '界*/postMessage("数据");';
  for (const byte of new TextEncoder().encode(script)) fragmented.ondata({ data: Uint8Array.of(byte).buffer });
  fragmented.onstop();
  assert.ok(fragmented.closed && fragmented.text.endsWith(script));
  const remaining = start('active');
  const expired = start('expired');
  const timer = [...timers].find(t => t.ms === 8000);
  timer.fn();
  await turn();
  assert.ok(expired.closed && !expired.text);
  for (const stream of [...active, remaining]) stream.onerror();
  assert.equal(timers.size, 0, 'no stream or queue timers retained');

  // Gecko may deliver only the terminal network event for a closing tab.
  const networkError = requestId => callbacks.onErrorOccurred({ requestId, error: 'NS_BINDING_ABORTED' });
  const live = Array.from({ length: 64 }, (_, i) => start(i));
  const dropped = start('dropped'), granted = start('granted'), next = start('next');
  assert.ok(dropped.suspended && granted.suspended && next.suspended);
  live[0].ondata({ data: Uint8Array.of(1).buffer });
  networkError('dropped');
  networkError(0);
  networkError('granted'); // after transfer of capacity, before its promise callback
  await turn();
  assert.equal(next.suspended, false, 'a network failure must release the slot without a stream event');
  for (const retired of [dropped, live[0], granted]) {
    retired.ondata({ data: Uint8Array.of(2).buffer });
    retired.onstop();
    retired.onerror();
    assert.ok(!retired.text);
  }
  callbacks.onCompleted({ requestId: 'next' });
  next.ondata({ data: new TextEncoder().encode('postMessage(2);').buffer });
  next.onstop();
  assert.ok(next.text.endsWith('postMessage(2);'));
  for (let i = 0; i < live.length; i++) networkError(i);
  await turn();
  assert.equal(timers.size, 0, 'network termination must clear every timer exactly once');
}

async function main() {
  checkFragmentedResponses();
  await checkStreamQueue();
  const script = 'postMessage("compressed worker");';
  const codecs = { gzip: zlib.gzipSync, deflate: zlib.deflateSync, br: zlib.brotliCompressSync };
  let releaseStream;
  const origin = http.createServer((request, response) => {
    if (request.url === '/upload') {
      const chunks = [];
      request.on('data', (chunk) => chunks.push(chunk));
      request.on('end', () => response.end(Buffer.concat(chunks)));
      return;
    }
    response.setHeader('Content-Type', request.url.startsWith('/html') ? 'text/html' : 'application/javascript');
    response.setHeader('ETag', '"original"');
    if (request.url === '/zero') { response.setHeader('Content-Length', '0'); response.end(); return; }
    if (request.url === '/head') { response.setHeader('Content-Length', '123'); response.end(); return; }
    if (request.url === '/no-content') { response.writeHead(204); response.end(); return; }
    if (request.url === '/not-modified') { response.writeHead(304); response.end(); return; }
    if (request.url === '/conditional') { response.end(JSON.stringify(request.headers)); return; }
    if (request.url === '/created') { response.statusCode = 201; response.end(script); return; }
    if (request.url === '/partial') { response.statusCode = 206; response.end(script); return; }
    if (request.url === '/stream') {
      response.setHeader('Content-Type', 'text/plain');
      response.write('first'); releaseStream = () => response.end('last'); return;
    }
    if (request.url === '/oversize') {
      response.setHeader('Content-Encoding', 'gzip');
      response.end(zlib.gzipSync(Buffer.alloc(17 * 1024 * 1024, 65))); return;
    }
    const encoding = request.url.split('/').pop();
    response.setHeader('Content-Encoding', encoding === 'bad' ? 'gzip' : encoding);
    response.end(encoding === 'bad' ? Buffer.from('not gzip') : codecs[encoding](script));
  });
  const raw = net.createServer((socket) => socket.once('data', (data) => {
    if (data.toString().includes('/truncated')) {
      socket.end('HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nshort'); return;
    }
    if (data.toString().includes('/chunks')) {
      const body = '/* embedded terminator\r\n0\r\n\r\n*/postMessage(1)';
      socket.write('HTTP/1.1 200 OK\r\nContent-Type: application/javascript\r\nTransfer-Encoding: chunked\r\nTrailer: X-End\r\n\r\n');
      socket.end(body.length.toString(16) + '\r\n' + body + '\r\n0\r\nX-End: yes\r\n\r\n'); return;
    }
    socket.end('HTTP/1.1 200 OK\r\nContent-Type: application/javascript\r\nConnection: close\r\n\r\n' + script);
  }));
  origin.on('upgrade', (request, socket, head) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: test-echo\r\n\r\n');
    if (head.length) socket.write(head);
    socket.pipe(socket);
  });
  const proxy = new FirefoxWorkerMitmProxy({ ca: {}, workerSource: '/* persona */', allowedUpstreamHosts: ['127.0.0.1'] });
  await new Promise((resolve) => origin.listen(0, '127.0.0.1', resolve));
  await new Promise((resolve) => raw.listen(0, '127.0.0.1', resolve));
  await proxy.start();
  const fetch = (path, { worker = true, port = origin.address().port, method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port: proxy.port, method,
      path: `http://127.0.0.1:${port}${path}`, headers: { ...headers, 'sec-fetch-dest': worker ? 'worker' : 'document' },
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
    });
    request.on('error', reject);
    request.setTimeout(3000, () => request.destroy(new Error('Response timed out')));
    if (body) for (const part of body) request.write(part);
    request.end();
  });
  try {
    for (const encoding of Object.keys(codecs)) {
      const worker = await fetch('/' + encoding);
      assert.equal(worker.status, 200);
      assert.equal(worker.body.toString(), injectWorkerSource(script, '/* persona */').toString());
      assert.equal(worker.headers['content-encoding'], undefined);
      assert.equal(worker.headers.etag, undefined);
      assert.equal(worker.headers['cache-control'], 'no-store');
      assert.equal(Number(worker.headers['content-length']), worker.body.length);
      const html = await fetch('/html/' + encoding, { worker: false });
      assert.equal(html.headers['content-encoding'], encoding);
      assert.deepEqual(html.body, codecs[encoding](script));
    }
    assert.equal((await fetch('/close', { port: raw.address().port })).body.toString(), injectWorkerSource(script, '/* persona */').toString());
    assert.match((await fetch('/chunks', { port: raw.address().port })).body.toString(), /postMessage\(1\)$/);
    assert.equal((await fetch('/zero')).body.toString(), injectWorkerSource('', '/* persona */').toString());
    assert.equal((await fetch('/head', { method: 'HEAD' })).body.length, 0);
    assert.equal((await fetch('/no-content')).status, 204);
    assert.equal((await fetch('/not-modified')).status, 304);
    assert.equal((await fetch('/bad')).status, 502);
    assert.ok((await fetch('/created')).body.toString().includes('/* persona */'));
    assert.equal((await fetch('/partial')).status, 502);
    assert.equal((await fetch('/partial', { worker: false })).status, 206);
    assert.equal((await fetch('/oversize')).status, 502);
    const conditional = await fetch('/conditional', { headers: { 'if-none-match': '"old"', range: 'bytes=1-4' } });
    const sent = JSON.parse(conditional.body.toString().replace(injectWorkerSource('', '/* persona */').toString(), ''));
    assert.equal(sent['if-none-match'], undefined); assert.equal(sent.range, undefined);
    const upload = await fetch('/upload', { method: 'POST', worker: false, body: ['chunk one', 'chunk two'] });
    assert.equal(upload.body.toString(), 'chunk onechunk two');
    await assert.rejects(fetch('/truncated', { port: raw.address().port, worker: false }));
    await new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port: proxy.port,
        path: `http://127.0.0.1:${origin.address().port}/stream` }, (res) => {
        res.once('data', (chunk) => { assert.equal(chunk.toString(), 'first'); releaseStream(); });
        res.on('error', reject); res.on('end', resolve);
      });
      req.on('error', reject); req.setTimeout(3000, () => req.destroy(new Error('Stream was buffered')));
    });
    await new Promise((resolve, reject) => {
      const request = http.request({ host: '127.0.0.1', port: proxy.port,
        path: `http://127.0.0.1:${origin.address().port}/upgrade`, headers: { connection: 'Upgrade', upgrade: 'test-echo' } });
      request.on('error', reject);
      request.setTimeout(3000, () => request.destroy(new Error('Upgrade timed out')));
      request.once('upgrade', (response, socket) => {
        assert.equal(response.statusCode, 101);
        socket.write('echo payload');
        socket.once('data', (chunk) => { assert.equal(chunk.toString(), 'echo payload'); socket.destroy(); resolve(); });
        socket.on('error', reject);
      });
      request.end();
    });
    const upstreamRequests = [];
    const bridge = http.createServer((request, response) => {
      upstreamRequests.push(request.url);
      response.setHeader('Content-Type', 'application/javascript'); response.end(script);
    });
    await new Promise((resolve) => bridge.listen(0, '127.0.0.1', resolve));
    const chained = new FirefoxWorkerMitmProxy({ ca: {}, workerSource: '/* chained */',
      upstreamProxy: { host: '127.0.0.1', port: bridge.address().port } });
    try {
      await chained.start();
      const value = await new Promise((resolve, reject) => {
        const request = http.get({ host: '127.0.0.1', port: chained.port,
          path: 'http://only-upstream.invalid/worker.js', headers: { 'sec-fetch-dest': 'worker' } }, (response) => {
          let body = ''; response.on('data', (chunk) => { body += chunk; }); response.on('end', () => resolve(body));
        });
        request.on('error', reject); request.setTimeout(3000, () => request.destroy(new Error('Upstream was bypassed')));
      });
      assert.equal(value, injectWorkerSource(script, '/* chained */').toString());
      assert.deepEqual(upstreamRequests, ['http://only-upstream.invalid/worker.js']);
    } finally { await chained.close(); await new Promise((resolve) => bridge.close(resolve)); }
    console.log('PASS Firefox response framing, gzip/deflate/br, native pass-through, bounded rewriting, uploads and streaming');
  } finally {
    releaseStream?.();
    await proxy.close(); await proxy.close();
    assert.equal(proxy.sockets.size, 0);
    await Promise.all([origin, raw].map((server) => new Promise((resolve) => server.close(resolve))));
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
