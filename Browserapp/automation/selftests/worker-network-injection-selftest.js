'use strict';
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { injectWorkerSource, isJavaScriptMime, MAX_WORKER_BYTES } = require('../worker-source');
const { WorkerScriptPrefixer } = require('../worker-script-prefixer');

async function main() {
  for (const mime of ['text/javascript', 'text/javascript1.5', 'text/jscript', 'application/x-ecmascript; charset=utf-8']) assert.ok(isJavaScriptMime(mime));
  for (const mime of ['text/plain', 'application/json', 'text/javascript-invalid']) assert.equal(isJavaScriptMime(mime), false);
  const read = 'globalThis.first=globalThis.installed;globalThis.strict=(function(){return this})()===undefined;';
  for (const source of [read, '"use strict";' + read, '#!worker\r\n"use strict"\n' + read,
    ...['\r', '\n', '\u2028', '\u2029'].map(line => '#!worker' + line + '"use strict";' + read),
    '/* comment */ "first";\n"use strict";\n' + read, '"use strict"\n+1;\n' + read,
    '"use strict"; ;"second";' + read, '"first"\n"use strict"\n' + read]) {
    const native = {}, patched = {};
    vm.runInNewContext(source, native);
    vm.runInNewContext(injectWorkerSource(source, 'globalThis.installed=true;').toString(), patched);
    assert.equal(patched.strict, native.strict, 'original directive semantics');
    assert.equal(patched.installed, true);
    assert.equal(patched.first, true, 'installation precedes the first user instruction');
  }
  for (const source of ['"use strict"; with({}){}', '"use strict" missingSeparator()', '"unterminated', 'let = ;']) {
    assert.throws(() => new vm.Script(source));
    assert.throws(() => new vm.Script(injectWorkerSource(source, 'globalThis.installed=true;').toString()), 'do not repair malformed programs');
  }
  const original = '"use strict";globalThis.first=globalThis.installed;';
  const event = (id, extra = {}) => ({ sessionId: 's', params: { requestId: id, resourceType: 'Other',
    request: { url: 'https://example.invalid/worker.js' }, responseStatusCode: 200,
    responseHeaders: [{ name: 'Content-Type', value: 'text/javascript' },
      { name: 'Content-Security-Policy', value: "connect-src 'none'" },
      { name: 'Access-Control-Allow-Origin', value: '*' }, { name: 'ETag', value: 'old' }], ...extra } });
  {
    const writer = new WorkerScriptPrefixer({ source: 'void 0;' });
    const gate = Promise.withResolvers(), calls = [];
    const connection = { command(method, { requestId }) {
      calls.push([requestId, method]);
      if (method === 'Fetch.getResponseBody') return { body: original };
      if (method === 'Fetch.fulfillRequest') return gate.promise;
      return {};
    } };
    const start = id => {
      const request = { ...event(id, { networkId: id }), sessionId: id };
      writer.track(request);
      return writer.handlePaused(request, connection);
    };
    const active = Array.from({ length: writer.bodies.concurrency }, (_, i) => start('body-' + i));
    const detached = start('detached'), failed = start('failed'), next = start('next');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(writer.bodies.waiting.size, 3, 'holds memory through the delivery acknowledgement');
    assert.equal(calls.filter(([, method]) => method === 'Fetch.fulfillRequest').length, active.length);
    writer.bodies.maxQueued = 3;
    await assert.rejects(start('overflow'), { code: 'WORK_QUEUE_FULL' });
    assert.deepEqual(calls.at(-1), ['overflow', 'Fetch.failRequest']);
    writer.cleanupSession('detached');
    writer.cleanupFailedRequest({ sessionId: 'failed', params: { requestId: 'failed' } });
    await Promise.all([detached, failed]);
    assert.equal(writer.bodies.waiting.size, 1);
    assert.ok(calls.every(([id]) => !['detached', 'failed', 'next'].includes(id)));
    gate.resolve({});
    await Promise.all([...active, next]);
    assert.deepEqual(calls.slice(-2), [['next', 'Fetch.getResponseBody'], ['next', 'Fetch.fulfillRequest']]);
    assert.equal(writer.bodies.active + writer.bodies.waiting.size + writer.inFlight.size, 0);
  }
  {
    const writer = new WorkerScriptPrefixer({ source: 'void 0;' });
    const imageAccept = 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8';
    const speculative = (id, headers) => ({ params: { requestId: id, resourceType: 'Other',
      request: { url: 'https://example.invalid/favicon.ico', headers } } });
    const worker = speculative('worker', { Accept: '*/*' });
    writer.track(worker);
    for (let i = 0; i < 1000; i++) writer.track(speculative('icon' + i, { Accept: imageAccept }));
    writer.track(speculative('image', { 'sec-fetch-dest': 'image' }));
    assert.equal(writer.requestStage.size, 1, 'closed tabs cannot flood Worker tracking with icon requests');
    assert.equal(writer.hasTracked(worker), true, 'the URL alone never classifies a Worker');
    writer.track(speculative('explicit', { 'Sec-Fetch-Dest': 'worker', Accept: imageAccept }));
    writer.track(speculative('unspecified', {}));
    assert.equal(writer.requestStage.size, 3);
    writer.destroy();
  }
  {
    const writer = new WorkerScriptPrefixer({ source: 'void 0;' });
    const calls = [], reads = new Map(), opening = Promise.withResolvers();
    const pendingFailure = Promise.withResolvers();
    const connection = { async command(method, params, options) {
      const id = params.requestId || params.handle;
      calls.push([id, method]);
      if (method === 'Fetch.takeResponseBodyAsStream') {
        if (id === 'opening') return opening.promise;
        if (id === 'network') return pendingFailure.promise;
        return { stream: id };
      }
      if (method === 'IO.read') {
        assert.equal(options.trackTimeouts, false);
        if (id === 'empty') return { data: '', eof: false };
        if (id === 'invalid') return { eof: true };
        reads.set(id, options.signal);
        return new Promise(() => {});
      }
      if (method === 'Fetch.getResponseBody') return { body: original };
      return {};
    } };
    const pause = (id, type = 'worker', frameId = 'page-' + id) => {
      const params = event(id, { networkId: 'target-' + id, frameId }).params;
      writer.targetCreated({ type, targetId: params.networkId });
      writer.track({ params });
      return writer.handlePaused({ params }, connection);
    };
    const turn = () => new Promise(resolve => setImmediate(resolve));
    const sent = id => calls.filter(([key]) => key === id).map(([, method]) => method);
    const pending = ['a', 'b', 'c', 'd', 'e', 'f'].map(id => pause(id));
    await turn();
    assert.equal(writer.bodies.waiting.size, 2);
    writer.targetDestroyed('unrelated');
    writer.targetDestroyed('target-e');
    writer.targetDestroyed('page-a');
    writer.targetDestroyed('target-a');
    await turn();
    assert.equal(reads.get('a').aborted, true);
    assert.equal(reads.get('b').aborted, false);
    assert.equal(reads.get('f').aborted, false, 'a healthy queued Worker takes the released slot');
    assert.deepEqual(sent('e'), ['Fetch.failRequest']);
    assert.deepEqual(sent('a'), ['Fetch.takeResponseBodyAsStream', 'IO.read', 'IO.close', 'Fetch.failRequest']);
    for (const id of ['b', 'c', 'd', 'f']) writer.targetDestroyed('target-' + id);
    await Promise.all(pending);
    assert.equal(writer.bodies.active, 0);
    assert.equal(writer.bodies.waiting.size, 0);
    const racing = pause('opening');
    await turn();
    writer.targetDestroyed('target-opening');
    opening.resolve({ stream: 'opening' });
    await racing;
    assert.deepEqual(sent('opening'), ['Fetch.takeResponseBodyAsStream', 'IO.close', 'Fetch.failRequest']);
    const failed = pause('network');
    await turn();
    writer.cleanupFailedRequest({ params: { requestId: 'target-network' } });
    pendingFailure.resolve({ stream: 'network' });
    await failed;
    assert.deepEqual(sent('network'), ['Fetch.takeResponseBodyAsStream', 'IO.close'],
      'a late handle is still closed on the live browser connection');
    const reading = pause('reading');
    await turn();
    writer.cleanupFailedRequest({ params: { requestId: 'target-reading' } });
    await reading;
    assert.deepEqual(sent('reading'), ['Fetch.takeResponseBodyAsStream', 'IO.read', 'IO.close']);
    await assert.rejects(pause('empty'), /did not advance/);
    assert.deepEqual(sent('empty'), ['Fetch.takeResponseBodyAsStream', 'IO.read', 'IO.read', 'IO.read', 'IO.close', 'Fetch.failRequest']);
    await assert.rejects(pause('invalid'), /Missing response stream data/);
    assert.deepEqual(sent('invalid'), ['Fetch.takeResponseBodyAsStream', 'IO.read', 'IO.close', 'Fetch.failRequest']);
    writer.targetCreated({ type: 'worker', targetId: 'no-response' });
    const lost = { params: event('lost', { networkId: 'no-response' }).params };
    writer.track(lost);
    writer.targetDestroyed('no-response');
    assert.equal(writer.hasTracked(lost), false);
    for (const type of ['shared_worker', 'service_worker']) {
      const live = pause(type, type, 'former-tab');
      writer.targetDestroyed('former-tab');
      await live;
      assert.deepEqual(sent(type), ['Fetch.getResponseBody', 'Fetch.fulfillRequest']);
    }
    assert.equal(writer.inFlight.size, 0);
    assert.equal(writer.requestStage.size, 0);
    for (let i = 0; i < 1024; i++) writer.targetCreated({ type: 'worker', targetId: 'worker-' + i });
    assert.equal(writer.dedicated.size, 512);
    writer.destroy();
    assert.equal(writer.dedicated.size, 0);
  }
  const prefixer = new WorkerScriptPrefixer({ source: 'globalThis.installed=true;' });
  const calls = [];
  let release;
  const connection = { command: async (method, params, options) => {
    assert.equal(options.trackTimeouts, method !== 'Fetch.getResponseBody');
    if (method === 'Fetch.getResponseBody') assert.equal(options.maxBodyBytes, MAX_WORKER_BYTES);
    calls.push({ method, params });
    if (method === 'Fetch.getResponseBody') return new Promise((resolve) => { release = () => resolve({ body: original }); });
    return {};
  } };
  const first = event('first'); prefixer.track(first);
  const a = prefixer.handlePaused(first, connection), b = prefixer.handlePaused(first, connection);
  assert.equal(a, b, 'duplicate response shares its operation');
  await Promise.resolve(); release(); await a;
  assert.equal(calls.filter((c) => c.method === 'Fetch.getResponseBody').length, 1);
  const fulfilled = calls.find((c) => c.method === 'Fetch.fulfillRequest').params;
  assert.equal(fulfilled.responseHeaders.find((h) => h.name === 'Content-Security-Policy').value, "connect-src 'none'");
  assert.equal(fulfilled.responseHeaders.find((h) => h.name === 'Access-Control-Allow-Origin').value, '*');
  assert.equal(fulfilled.responseHeaders.some((h) => h.name === 'ETag'), false);
  const context = {};
  vm.runInNewContext(Buffer.from(fulfilled.body, 'base64').toString(), context);
  assert.equal(context.first, true);
  assert.deepEqual(Object.keys(context).filter((key) => key.startsWith('__ob')), []);

  for (const extra of [{ resourceType: 'Script' }, { responseStatusCode: 302 }, { responseStatusCode: 404 },
    { responseHeaders: [{ name: 'Content-Type', value: 'image/png' }] },
    { responseStatusCode: undefined, responseErrorReason: 'Failed' }]) {
    const request = event('pass-' + calls.length, extra); prefixer.track(request);
    const before = calls.length; await prefixer.handlePaused(request, connection);
    assert.deepEqual(calls.slice(before).map((c) => c.method), ['Fetch.continueRequest'], 'release non-worker and failed responses');
  }
  const late = event('late'); prefixer.track(late);
  const before = calls.length, pending = prefixer.handlePaused(late, connection);
  await Promise.resolve(); prefixer.cleanupSession('s'); release(); await pending;
  assert.deepEqual(calls.slice(before).map((c) => c.method), ['Fetch.getResponseBody'], 'detached session cannot fulfill late');
  const hanging = event('hanging', { networkId: 'lost' });
  prefixer.track(hanging);
  let activeSignal;
  const interrupted = prefixer.handlePaused(hanging, { command(method, params, options) {
    activeSignal = options.signal;
    return new Promise(() => {});
  } });
  await Promise.resolve();
  prefixer.cleanupFailedRequest({ sessionId: 's', params: { requestId: 'lost' } });
  assert.ok(activeSignal.aborted);
  assert.equal(await interrupted, true);
  assert.equal(prefixer.inFlight.size, 0);
  for (const base64Encoded of [false, true]) {
    const huge = event('huge');
    prefixer.track(huge);
    const methods = [];
    const body = base64Encoded ? 'AAAA'.repeat(Math.ceil(MAX_WORKER_BYTES / 3)) : '界'.repeat(Math.ceil(MAX_WORKER_BYTES / 3));
    await assert.rejects(prefixer.handlePaused(huge, { command(method) {
      methods.push(method);
      return { body, base64Encoded };
    } }), /exceeds byte limit/);
    assert.deepEqual(methods, ['Fetch.getResponseBody', 'Fetch.failRequest']);
  }
  const broken = event('broken'); prefixer.track(broken);
  const failed = [];
  await assert.rejects(prefixer.handlePaused(broken, { command: async (method) => {
    failed.push(method);
    if (method === 'Fetch.getResponseBody') throw new Error('Can only get response body after response stage');
    return {};
  } }));
  assert.deepEqual(failed, ['Fetch.getResponseBody', 'Fetch.failRequest']);
  const created = event('created', { responseStatusCode: 201 }); prefixer.track(created);
  const createdCalls = [];
  await prefixer.handlePaused(created, { command: async (method, params) => {
    createdCalls.push({ method, params }); return { body: original };
  } });
  assert.equal(createdCalls.at(-1).method, 'Fetch.fulfillRequest');
  assert.equal(createdCalls.at(-1).params.responseCode, 201);
  const partial = event('partial', { responseStatusCode: 206 }); prefixer.track(partial);
  const partialCalls = [];
  await assert.rejects(prefixer.handlePaused(partial, { command: async (method) => { partialCalls.push(method); return {}; } }), /Partial worker/);
  assert.deepEqual(partialCalls, ['Fetch.failRequest']);
  const rejected = event('network-error', { networkId: 'network-1' }); prefixer.track(rejected);
  prefixer.cleanupFailedRequest({ sessionId: 's', params: { requestId: 'network-1' } });
  assert.equal(prefixer.hasTracked(rejected), false, 'network failure releases speculative request tracking');
  prefixer.destroy();
  assert.equal(prefixer.requestStage.size + prefixer.inFlight.size + prefixer.bodies.waiting.size + prefixer.bodies.active, 0);
  console.log('PASS network worker directives, native syntax errors, security headers, duplicate events, detach and failure cleanup');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
