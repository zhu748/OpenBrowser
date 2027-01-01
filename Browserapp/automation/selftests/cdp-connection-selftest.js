'use strict';

const assert = require('assert');
const http = require('node:http');
const { getEventListeners } = require('node:events');
const { BoundedWorkQueue } = require('../../network/bounded-work-queue');
const { PersistentConnection, connect, newTab, closeAllPooledSockets } = require('../../cdp');
const { PersistentCdp } = require('../../live-sync-v4');

class FakeWebSocket {
  static instances = [];

  constructor(url) {
    this.url = url;
    this.readyState = FakeWebSocket.CONNECTING;
    this.listeners = new Map();
    this.sent = [];
    this.closeCount = 0;
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  emit(type, event = {}) {
    for (const listener of this.listeners.get(type) || []) listener(event);
  }

  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.emit('open');
  }

  send(raw) {
    if (this.readyState !== FakeWebSocket.OPEN) throw new Error('fake socket is not open');
    this.sent.push(JSON.parse(raw));
  }

  close() {
    this.closeCount += 1;
    this.readyState = FakeWebSocket.CLOSED;
    this.emit('close');
  }
}

FakeWebSocket.CONNECTING = 0;
FakeWebSocket.OPEN = 1;
FakeWebSocket.CLOSED = 3;

function latestSocket() {
  const socket = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
  assert.ok(socket, 'expected a fake WebSocket instance');
  return socket;
}

async function rejectsFast(promise, pattern, label, maxMilliseconds = 150) {
  const started = Date.now();
  await assert.rejects(promise, (error) => {
    assert.match(error.message, pattern, label);
    return true;
  });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < maxMilliseconds, `${label} took ${elapsed}ms`);
  return elapsed;
}

async function testOpenFailure(kind, expectedPattern) {
  const connection = new PersistentConnection('ws://fake.test/devtools');
  const opening = connection.open(500);
  const socket = latestSocket();
  socket.emit(kind);

  const elapsed = await rejectsFast(opening, expectedPattern, `open ${kind}`);
  assert.strictEqual(connection.closed, true);
  assert.strictEqual(connection.socket, null);
  assert.strictEqual(connection.pending.size, 0);
  await rejectsFast(connection.command('Runtime.evaluate'), /connection is closed/, `command after open ${kind}`);
  return elapsed;
}

async function testTimeout() {
  const connection = new PersistentConnection('ws://fake.test/timeout');
  const started = Date.now();
  const opening = connection.open(25);
  const socket = latestSocket();
  const elapsed = await rejectsFast(opening, /connection timeout/, 'open timeout', 180);
  assert.ok(Date.now() - started < 180, 'timeout rejection was not prompt');
  assert.strictEqual(socket.closeCount, 1);
  assert.strictEqual(connection.closed, true);
  assert.strictEqual(connection.socket, null);
  await rejectsFast(connection.command('Runtime.evaluate'), /connection is closed/, 'command after timeout');
  return elapsed;
}

async function testCancellableConnect() {
  const cancelled = new AbortController();
  const reason = new Error('cancel handshake');
  const pending = connect('ws://fake.test/cancelled', { signal: cancelled.signal });
  const socket = latestSocket();
  cancelled.abort(reason);
  await assert.rejects(pending, error => error === reason);
  assert.equal(socket.closeCount, 1);
  await assert.rejects(connect('ws://fake.test/not-opened', { signal: cancelled.signal }), error => error === reason);
  assert.equal(latestSocket(), socket);

  const ready = new AbortController();
  const opening = connect('ws://fake.test/ready', { signal: ready.signal });
  latestSocket().open();
  const connection = await opening;
  ready.abort(reason);
  assert.equal(connection.closed, false, 'the handshake signal does not own an established connection');
  connection.close();
}

async function testDisconnectRejectsPending() {
  const connection = new PersistentConnection('ws://fake.test/disconnect');
  const opening = connection.open(500);
  const socket = latestSocket();
  socket.open();
  await opening;

  const first = connection.command('Runtime.evaluate', { expression: '1' }, { timeout: 1000 });
  const second = connection.command('Runtime.enable', {}, { timeout: 1000 });
  assert.strictEqual(connection.pending.size, 2);
  assert.deepStrictEqual(socket.sent.map((message) => message.method), ['Runtime.evaluate', 'Runtime.enable']);

  const started = Date.now();
  socket.emit('close');
  await assert.rejects(first, /persistent socket closed/);
  await assert.rejects(second, /persistent socket closed/);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 150, `pending commands took ${elapsed}ms to reject after disconnect`);
  assert.strictEqual(connection.pending.size, 0);
  assert.strictEqual(connection.closed, true);
  assert.strictEqual(connection.socket, null);
  await rejectsFast(connection.command('Runtime.evaluate'), /connection is closed/, 'command after disconnect');
  return elapsed;
}

async function testDisconnectCallback() {
  let disconnected = 0;
  const connection = new PersistentConnection('ws://fake.test/disconnect-callback', {
    onDisconnect: (error) => {
      disconnected += 1;
      assert.match(error.message, /persistent socket closed/);
    },
  });
  const opening = connection.open(500);
  const socket = latestSocket();
  socket.open();
  await opening;
  socket.emit('close');
  assert.strictEqual(disconnected, 1, 'unexpected disconnect must notify lifecycle owner');
  socket.emit('close');
  assert.strictEqual(disconnected, 1, 'disconnect callback must fire once');
}

async function testExplicitCloseRejectsPending() {
  const connection = new PersistentConnection('ws://fake.test/explicit-close');
  const opening = connection.open(500);
  const socket = latestSocket();
  socket.open();
  await opening;

  const pending = connection.command('Page.enable', {}, { timeout: 1000 });
  const started = Date.now();
  connection.close();
  await assert.rejects(pending, /persistent connection closed/);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 150, `pending command took ${elapsed}ms to reject after close()`);
  assert.strictEqual(socket.closeCount, 1);
  assert.strictEqual(connection.pending.size, 0);
  await rejectsFast(connection.command('Page.enable'), /connection is closed/, 'command after close()');
  return elapsed;
}

async function testPostOpenErrorRejectsPending() {
  const connection = new PersistentConnection('ws://fake.test/error');
  const opening = connection.open(500);
  const socket = latestSocket();
  socket.open();
  await opening;

  const pending = connection.command('Target.getTargets', {}, { timeout: 1000 });
  socket.emit('error');
  await assert.rejects(pending, /persistent socket error/);
  assert.strictEqual(connection.closed, true);
  assert.strictEqual(connection.socket, null);
  await rejectsFast(connection.command('Target.getTargets'), /connection is closed/, 'command after socket error');
}

async function testCloseDuringHandshake() {
  let disconnected = 0;
  const connection = new PersistentConnection('ws://fake.test/handshake', {
    onDisconnect: () => { disconnected += 1; },
  });
  const opening = connection.open(60);
  const socket = latestSocket();
  const outcome = opening.then(() => 'opened', () => 'closed');
  connection.close();
  assert.strictEqual(await Promise.race([outcome, new Promise((resolve) => setImmediate(() => resolve('waiting')))]), 'closed',
    'close must settle the handshake immediately, without waiting for its timeout');
  socket.open(); // a late transport event must not resurrect the connection
  assert.strictEqual(connection.opened, false);
  assert.strictEqual(connection.closed, true);
  assert.strictEqual(disconnected, 0, 'explicit shutdown is not an unexpected disconnect');
}

async function testSharedHandshake() {
  const connection = new PersistentConnection('ws://fake.test/shared-handshake');
  const before = FakeWebSocket.instances.length;
  const first = connection.open(100);
  const second = connection.open(100);
  // Handle all results even if an assertion fails.
  const results = Promise.allSettled([first, second]);
  try {
    assert.strictEqual(FakeWebSocket.instances.length - before, 1, 'concurrent open calls must share a socket');
    latestSocket().open();
    assert.deepStrictEqual((await results).map((result) => result.status), ['fulfilled', 'fulfilled']);
    assert.strictEqual(await connection.open(), connection, 'opening an established connection is idempotent');
    assert.strictEqual(FakeWebSocket.instances.length - before, 1);
  } finally { connection.close(); await results; }
}

async function testSendFailureClosesTransport() {
  let disconnected = 0;
  const connection = new PersistentConnection('ws://fake.test/send-error', { onDisconnect: () => { disconnected += 1; } });
  const opening = connection.open(100);
  const socket = latestSocket(); socket.open(); await opening;
  const pending = connection.command('Page.enable');
  const rejection = assert.rejects(pending, /send failed/);
  socket.send = () => { throw new Error('send failed'); };
  await assert.rejects(connection.command('Page.navigate'), /send failed/);
  await rejection;
  assert.strictEqual(socket.closeCount, 1, 'a failed send must close the physical socket');
  assert.strictEqual(disconnected, 1);
  let events = 0; connection.onEvent = () => { events += 1; };
  socket.emit('message', { data: JSON.stringify({ method: 'Page.loadEventFired' }) });
  assert.strictEqual(events, 0, 'late events from a closed connection are ignored');
}

async function testLivenessReadsDoNotChangeCommandTimeouts() {
  const connection = new PersistentConnection('ws://fake.test/liveness');
  const opening = connection.open(100);
  const socket = latestSocket();
  socket.open();
  await opening;
  const expire = async (method, options) => {
    const failed = assert.rejects(connection.command(method, {}, options), {
      code: 'CDP_COMMAND_TIMEOUT', method, message: 'CDP timeout: ' + method,
    });
    connection.expireCommand(socket.sent.at(-1).id);
    await failed;
  };
  try {
    await expire('Page.enable');
    socket.emit('message', { data: JSON.stringify({ id: socket.sent.at(-1).id, result: {} }) });
    socket.emit('message', { data: JSON.stringify({ method: 'Page.loadEventFired' }) });
    const error = assert.rejects(connection.command('Page.enable'), /not available/);
    socket.emit('message', { data: JSON.stringify({ id: socket.sent.at(-1).id, error: { message: 'not available' } }) });
    await error;
    assert.equal(connection.successfulReplies, 0, 'late replies, events and errors do not prove progress');
    const read = connection.command('Target.getTargets', {}, { trackTimeouts: false });
    socket.emit('message', { data: JSON.stringify({ id: socket.sent.at(-1).id, result: { targetInfos: [] } }) });
    await read;
    assert.equal(connection.successfulReplies, 1);
    assert.equal(connection.consecutiveTimeouts, 1, 'a liveness reply does not reset command timeouts');
    await expire('Page.enable');
    for (let attempt = 0; attempt < 3; attempt++) await expire('Target.getTargets', { trackTimeouts: false });
    assert.equal(connection.closed, false, 'periodic checks do not close the connection');
    assert.equal(connection.consecutiveTimeouts, 2);
    await expire('Page.enable');
    assert.equal(connection.closed, true, 'the regular threshold still closes the connection');
  } finally { connection.close(); }
}

async function testExpiredStreamHandles() {
  const connection = new PersistentConnection('ws://fake.test/streams');
  const opening = connection.open(100);
  const socket = latestSocket();
  socket.open();
  await opening;
  const receive = message => socket.emit('message', { data: JSON.stringify(message) });
  const open = 'Fetch.takeResponseBodyAsStream';
  const expire = async (sessionId, method = open) => {
    const failed = assert.rejects(connection.command(method, {}, { sessionId, trackTimeouts: false }),
      { code: 'CDP_COMMAND_TIMEOUT', method });
    const id = socket.sent.at(-1).id;
    connection.expireCommand(id);
    await failed;
    return id;
  };
  const close = (sessionId, handle) => {
    const sent = socket.sent.at(-1);
    assert.equal(sent.method, 'IO.close');
    assert.equal(sent.sessionId, sessionId);
    assert.deepStrictEqual(sent.params, { handle });
    assert.equal(connection.pending.get(sent.id).trackTimeouts, false);
    receive({ id: sent.id, sessionId, result: {} });
  };
  try {
    const id = await expire('page');
    const late = { id, sessionId: 'page', result: { stream: 'old' } };
    receive({ ...late, sessionId: 'peer' });
    assert.equal(socket.sent.length, 1, 'a sibling cannot claim a retired command');
    receive(late);
    close('page', 'old');
    receive(late);
    assert.equal(socket.sent.length, 2, 'duplicate reply must not close the stream again');

    const failed = assert.rejects(connection.command(open, {}, { trackTimeouts: false }), /CDP timeout/);
    const browserId = socket.sent.at(-1).id;
    connection.pending.get(browserId).deadline = 0;
    receive({ id: browserId, result: { stream: 'browser' } });
    await failed;
    close(undefined, 'browser');
    assert.equal(connection.pending.size, 0);

    const detached = await expire('page');
    const peer = await expire('peer');
    receive({ method: 'Target.detachedFromTarget', params: { sessionId: 'page' } });
    const other = await expire('page', 'Runtime.evaluate');
    const before = socket.sent.length;
    receive({ ...late, id: detached });
    receive({ ...late, id: other });
    assert.equal(socket.sent.length, before, 'detached sessions and other methods cannot initiate a close');
    receive({ ...late, id: peer, sessionId: 'peer' });
    close('peer', 'old');
    assert.equal(connection.successfulReplies, 0, 'late streams and their cleanup are not live page activity');
    assert.equal(connection.expiredStreams.size, 0);
    assert.equal(connection.streamTimer, null);

    const first = await expire('page');
    for (let n = 0; n < 70; n++) await expire('page');
    const last = socket.sent.at(-1).id;
    assert.equal(connection.expiredStreams.size, 64, 'bound late handle tracking');
    assert.equal(connection.streamTimer.hasRef(), false);
    receive({ ...late, id: first });
    connection.sweepExpiredStreams(performance.now() + 60000);
    receive({ ...late, id: last });
    assert.equal(socket.sent.at(-1).id, last, 'expired and evicted entries are forgotten');
    assert.equal(connection.expiredStreams.size, 0);
    assert.equal(connection.streamTimer, null);
    await expire('page');
  } finally { connection.close(); }
  assert.equal(connection.expiredStreams.size, 0);
  assert.equal(connection.streamTimer, null);
}

async function testSyncTransportCompatibility() {
  const events = [];
  const connection = new PersistentCdp('ws://fake.test/sync', (event) => events.push(event));
  await assert.rejects(connection.command('Page.enable'), /CDP is not connected/);
  const opening = connection.open(100);
  const socket = latestSocket(); socket.open(); await opening;
  const command = connection.command('Runtime.enable', {}, { sessionId: 'session' });
  for (const data of ['null', 'true', '42', '"text"', '{']) socket.emit('message', { data });
  assert.strictEqual(connection.pending.size, 1, 'malformed messages do not crash or settle a pending command');
  assert.strictEqual(socket.sent[0].sessionId, 'session');
  socket.emit('message', { data: JSON.stringify({ id: socket.sent[0].id, result: { enabled: true } }) });
  assert.deepStrictEqual(await command, { enabled: true });
  socket.emit('message', { data: JSON.stringify({ method: 'Runtime.bindingCalled', params: {} }) });
  assert.strictEqual(events.length, 1);
  connection.close();
  assert.strictEqual(connection.url, 'ws://fake.test/sync');

  const cancelled = new PersistentCdp('ws://fake.test/sync-cancel', () => {});
  const result = cancelled.open(100);
  cancelled.close();
  await rejectsFast(result, /connection closed/, 'sync handshake cancellation');
}

async function testPreloadSerialization() {
  const connection = new PersistentConnection('ws://fake.test/preloads');
  const opening = connection.open(500);
  const socket = latestSocket();
  socket.open();
  await opening;
  const cache = new Map();
  const method = 'Page.addScriptToEvaluateOnNewDocument';
  const source = 'x'.repeat(288 * 1024) + '"}, "id":99,\n\\\0中文\ud800';
  const invoke = async (sessionId, value, extra, name = method) => {
    const params = { source: value, ...extra };
    const pending = connection.command(name, params, { sessionId, preloadCache: cache });
    const last = socket.sent.at(-1);
    assert.deepEqual(last, { id: socket.sent.length, method: name, params, sessionId });
    socket.emit('message', { data: JSON.stringify({ id: last.id, result: {} }) });
    await pending;
  };
  try {
    await invoke('first', source);
    const first = cache.get(source);
    if (typeof JSON.rawJSON === 'function') assert.ok(first);
    await invoke('second', source, { runImmediately: true });
    assert.equal(cache.get(source), first);
    await invoke('short', 'ok');
    await invoke('other', source + 'x', {}, 'Runtime.evaluate');
    await invoke('huge', 'h'.repeat(4 * 1024 * 1024 + 1));
    assert.equal(cache.get(source), first);
    await invoke('third', source + '!');
    assert.ok(cache.size <= 1);
    assert.equal(cache.has(source), false);
    assert.equal(connection.pending.size, 0);
  } finally { connection.close(); }
}

async function testNewTabNavigation() {
  const requests = [];
  let navigationResult = {};
  let navigationError;
  const sockets = [];
  const original = global.WebSocket;
  global.WebSocket = class extends FakeWebSocket {
    constructor(url) {
      super(url);
      sockets.push(url);
      queueMicrotask(() => this.open());
    }

    send(raw) {
      super.send(raw);
      const { id } = JSON.parse(raw);
      const response = navigationError ? { error: { message: navigationError } } : { result: navigationResult };
      queueMicrotask(() => this.emit('message', { data: JSON.stringify({ id, ...response }) }));
    }
  };
  const server = http.createServer((request, response) => {
    requests.push(request.url);
    response.setHeader('Content-Type', 'application/json');
    const tab = request.url.startsWith('/json/new') ? 'created' : 'existing';
    const target = { id: tab, type: 'page', url: 'about:blank', webSocketDebuggerUrl: `ws://fake.test/devtools/page/${tab}` };
    response.end(JSON.stringify(tab === 'created' ? target : [target]));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    navigationError = 'created target closed';
    await assert.rejects(newTab(port, 'https://example.test/'), /created target closed/);
    assert.deepStrictEqual(requests, ['/json/new?about:blank']);
    assert.deepStrictEqual(sockets, ['ws://fake.test/devtools/page/created']);

    navigationError = undefined;
    navigationResult = { errorText: 'net::ERR_NAME_NOT_RESOLVED' };
    await assert.rejects(newTab(port, 'https://example.test/'), /net::ERR_NAME_NOT_RESOLVED/);
    navigationResult = { errorText: 'net::ERR_ABORTED', isDownload: true };
    assert.strictEqual((await newTab(port, 'https://example.test/download')).id, 'created');
    assert.ok(requests.every(url => url.startsWith('/json/new?')));
    assert.ok(sockets.every(url => url.endsWith('/created')));
  } finally {
    closeAllPooledSockets();
    global.WebSocket = original;
    await new Promise(resolve => server.close(resolve));
  }
}

async function testOversizedResponseBodies() {
  let observed;
  const connection = new PersistentConnection('ws://fake.test/body', {
    socket: { send() {}, close() {} }, onEvent: event => { observed = event.method; },
  });
  const bytes = 65536;
  const options = { trackTimeouts: false, maxBodyBytes: bytes };
  const command = (extra = {}) => connection.command('Fetch.getResponseBody', {}, { ...options, ...extra });
  const reply = (id, body, base64Encoded, other = {}) => connection.handleMessage({
    data: JSON.stringify({ id, result: { body, base64Encoded, ...other }, sessionId: 'same' }),
  });
  try {
    const controller = new AbortController();
    const tooLarge = command({ signal: controller.signal });
    const own = connection.command('Runtime.evaluate', {}, { maxBodyBytes: 32 });
    const huge = Buffer.alloc(bytes + 8).toString('base64');
    reply(1, huge, true);
    await assert.rejects(tooLarge, { code: 'CDP_BODY_TOO_LARGE', method: 'Fetch.getResponseBody' });
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    assert.equal(connection.pending.size, 1);
    reply(2, huge, true);
    assert.equal((await own).body, huge, 'other methods keep normal reply handling');
    const exact = command();
    reply(3, Buffer.alloc(bytes).toString('base64'), true);
    assert.equal(Buffer.from((await exact).body, 'base64').length, bytes);
    const text = command();
    reply(4, 'x'.repeat(bytes + 1), false);
    await assert.rejects(text, { code: 'CDP_BODY_TOO_LARGE' });
    const escaped = command();
    reply(5, '"'.repeat(bytes), false);
    assert.equal((await escaped).body.length, bytes, 'JSON escaping does not count against body size');
    const metadata = command();
    reply(6, 'ok', false, { note: huge });
    assert.equal((await metadata).body, 'ok', 'unexpected response shapes still use normal parsing');
    const plain = connection.command('Fetch.getResponseBody');
    reply(7, huge, true);
    assert.equal((await plain).body, huge, 'the byte limit is opt-in');
    connection.handleMessage({ data: JSON.stringify({ method: 'Fetch.requestPaused', params: { id: 1, result: { body: huge } } }) });
    assert.equal(observed, 'Fetch.requestPaused');
    assert.equal(connection.pending.size, 0);
    assert.equal(connection.closed, false);
    assert.equal(connection.consecutiveTimeouts, 0);
  } finally { connection.close(); }
}

async function testBoundedWorkQueue() {
  const queue = new BoundedWorkQueue({ concurrency: 1, maxQueued: 2, waitMs: 3000 });
  const active = new AbortController(), cancelled = new AbortController();
  const block = Promise.withResolvers(), calls = [];
  const first = queue.run(active.signal, () => block.promise);
  const pending = queue.run(cancelled.signal, () => calls.push('cancelled'));
  const second = queue.run(active.signal, () => { calls.push('second'); throw Error('task failed'); });
  await assert.rejects(queue.run(active.signal, () => {}), { code: 'WORK_QUEUE_FULL' });
  cancelled.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(getEventListeners(cancelled.signal, 'abort').length, 0);
  const third = queue.run(active.signal, () => calls.push('third'));
  block.resolve();
  await first;
  await assert.rejects(second, /task failed/);
  await third;
  assert.deepEqual(calls, ['second', 'third']);
  assert.equal(queue.active, 0);
  assert.equal(queue.waiting.size, 0);
  assert.equal(getEventListeners(active.signal, 'abort').length, 0);

  const short = new BoundedWorkQueue({ concurrency: 1, maxQueued: 1, waitMs: 10 });
  const gate = Promise.withResolvers();
  const running = short.run(active.signal, () => gate.promise);
  await assert.rejects(short.run(active.signal, () => assert.fail('late task')), { code: 'WORK_QUEUE_TIMEOUT' });
  assert.equal(short.waiting.size, 0);
  assert.equal(getEventListeners(active.signal, 'abort').length, 0);
  gate.resolve();
  await running;
  assert.equal(short.active, 0);
}

async function main() {
  const originalWebSocket = global.WebSocket;
  global.WebSocket = FakeWebSocket;
  FakeWebSocket.instances.length = 0;
  try {
    const errorElapsed = await testOpenFailure('error', /persistent socket error/);
    const closeElapsed = await testOpenFailure('close', /persistent socket closed/);
    const timeoutElapsed = await testTimeout();
    const disconnectElapsed = await testDisconnectRejectsPending();
    await testDisconnectCallback();
    const explicitCloseElapsed = await testExplicitCloseRejectsPending();
    await testPostOpenErrorRejectsPending();
    await testCloseDuringHandshake();
    await testCancellableConnect();
    await testSharedHandshake();
    await testSendFailureClosesTransport();
    await testLivenessReadsDoNotChangeCommandTimeouts();
    await testExpiredStreamHandles();
    await testSyncTransportCompatibility();
    await testPreloadSerialization();
    await testNewTabNavigation();
    await testOversizedResponseBodies();
    await testBoundedWorkQueue();
    process.stdout.write([
      'CDP_CONNECTION_SELFTEST_OK',
      `preopen_error_ms=${errorElapsed}`,
      `preopen_close_ms=${closeElapsed}`,
      `timeout_ms=${timeoutElapsed}`,
      `disconnect_pending_ms=${disconnectElapsed}`,
      `explicit_close_ms=${explicitCloseElapsed}`,
      `sockets=${FakeWebSocket.instances.length}`,
    ].join(' ') + '\n');
  } finally {
    global.WebSocket = originalWebSocket;
  }
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exitCode = 1;
});
