'use strict';

/**
 * P0 gate: session failure and recovery semantics.
 *
 * Scenarios:
 *  1. Deliberate connection replacement and unexpected loss have distinct
 *     outcomes. Only the latter must trigger host cleanup.
 *  2. Target destroyed during injection (close the tab while the engine works) ->
 *     the engine must not treat it as a fatal browser-wide failure; other tabs
 *     keep their persona.
 *  3. Slow navigation plus simultaneous stylesheet body timeouts must leave
 *     the destination document, styles and shared connection usable. A diagnostic
 *     renderer crash must preserve the other tab through a verified reload.
 *  4. Old-task/new-session isolation: after a full stop + relaunch with the SAME
 *     profile id but a DIFFERENT persona, the new persona wins everywhere.
 *
 * Exit codes: 2 = native prerequisite missing, 1 = assertion failure.
 */
const assert = require('node:assert/strict');
const http = require('node:http');
const cdp = require('../../cdp');
const { applyRuntimeSettings } = require('../../engine/runtime-settings');
const { imageFixture } = require('./image-filter-fixture');
const { regionalFormatSource, verifyRegionalFormats } = require('./region-format-probe');
const {
  Unavailable, delay, entrySnapshotSource, chooseChromiumBinary, buildPersona,
  launchPersonaBrowser, openPage, evaluate, verifyIdentity,
} = require('./native-gate-harness');

const PAGE = `<!doctype html><script>globalThis.first={ ...${entrySnapshotSource}, formats: ${regionalFormatSource} };</script>`;
const SNAP = 'globalThis.first';

(async () => {
  const browser = chooseChromiumBinary();

  const images = imageFixture();
  const heldWorkers = new Set();
  const server = http.createServer((request, response) => {
    if (images.respond(request, response)) return;
    if (request.url.startsWith('/held-worker.js?')) {
      heldWorkers.add(response);
      response.once('close', () => heldWorkers.delete(response));
      response.writeHead(200, { 'Content-Type': 'application/javascript', 'Cache-Control': 'no-store' });
      response.write('/* pending */');
      return;
    }
    if (request.url === '/queued-worker.js') {
      // The first multibyte character straddles the 64 KiB read boundary.
      const prefix = 'postMessage("';
      const source = prefix + 'x'.repeat(65535 - prefix.length) + '界😀".slice(-3));';
      response.writeHead(200, { 'Content-Type': 'application/javascript', 'Content-Encoding': 'gzip' });
      response.end(require('node:zlib').gzipSync(source));
      return;
    }
    if (request.url === '/resume-check') {
      response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
      response.end(PAGE + '<script>sessionStorage.loads = Number(sessionStorage.loads || 0) + 1</script>');
      return;
    }
    if (request.url === '/no-commit') {
      response.writeHead(204);
      response.end();
      return;
    }
    if (request.url.startsWith('/stall-')) {
      response.writeHead(200, { 'Content-Type': 'text/css' });
      response.write('body {');
      // Longer than the 8 s body read deadline. The original CSS must still apply.
      const timer = setTimeout(() => response.end('color: rgb(1, 2, 3);}'), 9300);
      response.once('close', () => clearTimeout(timer));
      return;
    }
    response.setHeader('Content-Type', 'text/html');
    if (request.url === '/parser-loads') {
      response.end(PAGE + '<link rel="stylesheet" href="/stall-parser.css"><img src="/test-image/held/parser">');
    } else if (request.url === '/slow') {
      const links = Array.from({ length: 5 }, (_, i) => '<link rel="stylesheet" href="/stall-' + i + '.css">').join('');
      const timer = setTimeout(() => response.end(PAGE + links), 700);
      response.once('close', () => clearTimeout(timer));
    } else response.end(PAGE);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  try { await exercise(browser, origin, images, heldWorkers); }
  finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
})().catch((error) => {
  console.error(error instanceof Unavailable ? 'SKIP ' + error.message : 'FAIL ' + (error.stack || error.message));
  process.exitCode = error instanceof Unavailable ? 2 : 1;
});

async function checkAbandonedStyles(page, origin, item) {
  const { workerFingerprintConnection: transport, cssFontResponseRewriter: writer } = item;
  const pendingBodies = () => [...transport.pending.values()].filter(op => op.method === 'Fetch.getResponseBody').length;
  for (let i = 0; i < 100; i++) {
    if (await evaluate(page, "location.pathname === '/before-slow' && document.readyState === 'complete'")) break;
    await delay(40);
  }
  await evaluate(page, `(() => {
    for (let i = 0; i < 4; i++) {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = '/stall-abandoned-' + i + '.css';
      document.head.appendChild(link);
    }
    return true;
  })()`);
  for (let i = 0; i < 100 && pendingBodies() < 4; i++) await delay(40);
  assert.equal(pendingBodies(), 4, 'four stylesheet body reads must be in progress');
  await page.command('Page.navigate', { url: origin + '/after-styles' });
  // A new response (e.g. the next page's favicon) can pause while the
  // page snapshot is in flight. Require both checks in the same poll.
  const drained = () => !pendingBodies() && !writer.operations.size && !writer.inFlightRequests.size
    && !writer.inFlightBySession.size && !writer.stylesheetLoads.size;
  let first;
  for (let i = 0; i < 100; i++) {
    if (drained()) {
      const snapshot = await evaluate(page, "location.pathname === '/after-styles' && document.readyState === 'complete' && globalThis.first");
      if (snapshot && drained()) {
        first = snapshot;
        break;
      }
    }
    await delay(40);
  }
  assert.ok(first, 'retire abandoned stylesheet reads well before their eight-second deadline');
  verifyIdentity(first, item.fingerprint, 'navigation during stylesheet body reads');
  assert.equal(writer.inFlightRequests.size, 0);
  assert.equal(writer.inFlightBySession.size, 0);
  assert.equal(writer.stylesheetLoads.size, 0);
  assert.ok(!item.fingerprintWarnings?.some(message => message.includes('静态字体')));
  console.log('PASS committed navigation retired four old stylesheet reads without warnings');
}

async function checkRemovedChild(page, origin, item) {
  const { workerFingerprintConnection: transport, cssFontResponseRewriter: writer } = item;
  const listener = transport.onEvent, requests = new Map(), delayed = [];
  const removed = () => requests.get(origin + '/stall-child-first.css');
  const kept = () => requests.get(origin + '/stall-child-second.css');
  const read = request => request && [...writer.operations.values()].find(op => op.networkId === request.requestId);
  const active = request => {
    const op = read(request);
    return op?.bodyReader && op.load?.loaderId;
  };
  // A parent may create resources in multiple about:blank frames. Delay
  // one failure notification so frame removal has to retire its own read.
  transport.onEvent = (event, connection) => {
    const { requestId, request, frameId } = event.params || {};
    if (event.method === 'Network.requestWillBeSent' && request?.url?.startsWith(origin + '/stall-child-')) {
      requests.set(request.url, { requestId, frameId });
    }
    if (event.method === 'Network.loadingFailed' && requestId && requestId === removed()?.requestId) {
      delayed.push(event);
      return;
    }
    return listener(event, connection);
  };
  try {
    await evaluate(page, '(' + (() => {
      for (const name of ['first', 'second']) {
        const frame = document.createElement('iframe');
        frame.id = name;
        document.body.append(frame);
        const child = frame.contentDocument;
        const style = child.createElement('link');
        style.rel = 'stylesheet';
        style.href = '/stall-child-' + name + '.css';
        child.head.append(style);
      }
      return true;
    }).toString() + ')()');
    await waitForCondition(() => active(removed()) && active(kept()),
      'both child styles must own an active read');
    assert.notEqual(removed().frameId, kept().frameId);
    assert.equal(read(removed()).load.frameId, removed().frameId);
    assert.equal(read(kept()).load.frameId, kept().frameId);
    await evaluate(page, "document.getElementById('first').remove(); true");
    await waitForCondition(() => !read(removed()), 'removed frame retained a body read without Network.loadingFailed');
    assert.equal(read(kept())?.bodyReader?.signal.aborted, false, 'the sibling must keep its read');
  } finally {
    transport.onEvent = listener;
    for (const event of delayed) await listener(event, transport);
    await evaluate(page, "for (const id of ['first','second']) document.getElementById(id)?.remove(); true");
  }
  await waitForCondition(() => !read(kept()), 'last frame did not release its read');
  console.log('PASS removing a blank child retires only its own stylesheet before a late network failure');
}

async function checkLateImageHandle(page, images, item) {
  const { workerFingerprintConnection: transport, imageSizeFilter: filter } = item;
  const command = transport.command;
  const release = Promise.withResolvers();
  const slots = filter.readSlots;
  const streams = new Map();
  let reads = 0;
  // Hold the real open replies before the filter receives their handles.
  // The queued image must finish while all these replies are still held.
  transport.command = async function (method, params, options) {
    const reply = await command.call(this, method, params, options);
    if (method === 'Fetch.takeResponseBodyAsStream' && streams.size < slots) {
      const stream = (reply.result || reply).stream;
      assert.ok(stream && !streams.has(stream));
      streams.set(stream, 0);
      await release.promise;
    } else if (streams.has(params?.handle)) {
      if (method === 'IO.close') streams.set(params.handle, streams.get(params.handle) + 1);
      if (method === 'IO.read') reads++;
    }
    return reply;
  };
  try {
    await evaluate(page, `(() => {
      for (let n = 0; n < ${slots}; n++) {
        const image = new Image();
        image.className = 'cancel-before-stream';
        document.body.append(image);
        image.src = '/test-image/held/handoff-' + n;
      }
      return true;
    })()`);
    await waitForCondition(() => streams.size === slots && filter.reading === slots, 'image streams did not open');
    await evaluate(page, `(() => {
      const peer = new Image();
      peer.id = 'queued-image';
      document.body.append(peer);
      peer.src = '/test-image/queued';
      return true;
    })()`);
    await waitForCondition(() => filter.queue.size === 1, 'the new image must wait for a read slot');
    await evaluate(page, "document.querySelectorAll('.cancel-before-stream').forEach(i => i.removeAttribute('src')); true");
    await waitForCondition(() => !filter.operations.size, 'cancelled opens held the live image in the queue');
    const width = await evaluate(page, `(async () => {
      const peer = document.getElementById('queued-image');
      await peer.decode();
      return peer.naturalWidth;
    })()`);
    assert.equal(width, 14);
    release.resolve();
    await waitForCondition(() => !filter.reading, 'the late image streams did not drain');
    assert.equal(reads, 0);
    assert.deepEqual([...streams.values()], Array(slots).fill(1), 'every cancelled image must close its late stream once');
    console.log('PASS queued image decoded ahead of cancelled opens and all late handles closed without reads');
  } finally {
    release.resolve();
    transport.command = command;
    images.releaseHeld();
  }
}

async function checkParserLoads(page, origin, images, item) {
  const { cssFontResponseRewriter: css, imageSizeFilter: filter } = item;
  // Chromium may pause parser-discovered responses before emitting the
  // corresponding Network event. Dynamic DOM loads often arrive in order.
  try {
    const { loaderId } = await page.command('Page.navigate', { url: origin + '/parser-loads' });
    assert.ok(loaderId);
    const owned = op => op.load?.loaderId === loaderId;
    await waitForCondition(() =>
      [...css.operations.values()].some(op => owned(op) && op.bodyReader)
      && [...filter.operations.values()].some(op => owned(op) && op.reader),
    'the parser stylesheet and image must both belong to this loader');
    await page.command('Page.navigate', { url: origin + '/after-parser' });
    await waitForCondition(async () => {
      if (css.operations.size || filter.operations.size || filter.reading) return false;
      return evaluate(page, "location.pathname === '/after-parser' && document.readyState === 'complete'");
    }, 'parser loads must retire before their body deadlines');
    assert.equal(css.stylesheetLoads.size, 0);
    assert.equal(filter.loads.size, 0);
    verifyIdentity(await evaluate(page, SNAP), item.fingerprint, 'navigation during parser loads');
    console.log('PASS navigation retired parser-discovered stylesheet and image reads');
  } finally { images.releaseHeld(); }
}

async function checkCancelledWorkers(session, keeper, origin, held) {
  const { item, port } = session;
  const writer = item.workerScriptPrefixer;
  const tab = await cdp.newTab(port, origin + '/worker-owner');
  const victim = await cdp.connect(tab.webSocketDebuggerUrl);
  let closed = false;
  try {
    await waitForCondition(() => evaluate(victim, `location.pathname === '/worker-owner'
      && document.readyState === 'complete'`, 1500).catch(() => false), 'Worker owner did not load');
    const n = writer.bodies.concurrency;
    await evaluate(victim, `(() => {
      globalThis.heldWorkers = Array.from({ length: ${n} }, (_, i) => new Worker('/held-worker.js?' + i));
    })()`);
    await waitForCondition(() => held.size === n && writer.bodies.active === n, 'Worker reads did not fill all slots');
    await evaluate(keeper, `(() => {
      globalThis.nextWorker = new Promise(resolve => {
        const worker = new Worker('/queued-worker.js');
        worker.onmessage = event => { worker.terminate(); resolve(event.data); };
        worker.onerror = () => { worker.terminate(); resolve('failed'); };
      });
    })()`);
    await waitForCondition(() => writer.bodies.waiting.size === 1, 'healthy Worker did not queue');
    victim.close();
    await cdp.closeTab(port, tab.id);
    closed = true;
    await waitForCondition(() => !held.size && !writer.inFlight.size && !writer.bodies.active
      && !writer.bodies.waiting.size, 'stale Worker downloads still occupy the browser connection');
    assert.equal(await evaluate(keeper, 'globalThis.nextWorker', 5500), '界😀');
    assert.ok(!item.workerFingerprintConnection.closed);
    console.log('PASS closing a tab released dedicated Worker streams and a queued gzip response');
  } finally {
    for (const response of held) response.destroy();
    if (!closed) {
      victim.close();
      await cdp.closeTab(port, tab.id).catch(() => {});
    }
  }
}

async function checkCancelledImages(page, origin, images, item) {
  const { workerFingerprintConnection: transport, imageSizeFilter: filter } = item;
  const readHandles = new Set(), closeHandles = new Set();
  const command = transport.command;
  transport.command = function (method, params, options) {
    if (method === 'IO.read') readHandles.add(params.handle);
    if (method === 'IO.close') closeHandles.add(params.handle);
    return command.call(this, method, params, options);
  };
  try {
    for (let round = 0; round < 3; round++) {
      await evaluate(page, `(() => {
        for (let i = 0; i < 4; i++) {
          const image = new Image();
          image.src = '/test-image/held/${round}/' + i;
          document.body.appendChild(image);
        }
        return true;
      })()`);
      const count = round * 5 + 4;
      for (let i = 0; readHandles.size < count && i < 100; i++) await delay(40);
      assert.equal(readHandles.size, count, 'all four streams must start reading before navigation');
      const width = await evaluate(page, `new Promise(resolve => {
        const image = new Image();
        image.onload = () => resolve(image.naturalWidth);
        image.onerror = () => resolve(0);
        image.src = '/test-image/fixed';
        document.body.appendChild(image);
      })`);
      assert.equal(width, 14, 'a known small image loads while the four slow bodies remain open');
      assert.equal(readHandles.size, count + 1);
      assert.ok(closeHandles.size <= round * 5 + 1, 'small images must finish before a slow read times out');
      const url = origin + '/after-images-' + round;
      await page.command('Page.navigate', { url });
      let first;
      for (let i = 0; i < 100; i++) {
        if (!filter.reading && !filter.operations.size) {
          first = await evaluate(page, `location.href === ${JSON.stringify(url)} && document.readyState === 'complete' && globalThis.first`);
          if (first) break;
        }
        await delay(40);
      }
      assert.ok(first, 'the destination must load and release cancelled reads without waiting for a body timeout');
      verifyIdentity(first, item.fingerprint, 'navigation during image reads');
      assert.deepEqual(closeHandles, readHandles, 'all cancelled streams receive IO.close');
      assert.equal(filter.queue.size, 0);
      assert.equal(filter.smallQueue.size, 0);
      images.releaseHeld();
    }
  } finally {
    transport.command = command;
    images.releaseHeld();
  }
  console.log('PASS three navigations released twelve interrupted image streams');
}

async function waitForCondition(predicate, message, timeout = 5500) {
  const deadline = performance.now() + timeout;
  do {
    if (await predicate()) return;
    await delay(50);
  } while (performance.now() < deadline);
  assert.fail(message);
}

// Hold only the actual successful reply. Chromium must keep running
// the page, and the host must wait for a new acknowledgement.
async function checkLateResumeReply(session, keeper, origin) {
  const { item, port } = session;
  const transport = item.workerFingerprintConnection;
  const send = transport.command, receive = transport.handleMessage;
  let owner, heldId, delayed, tab, client, attempts = 0;
  transport.command = function (method, params, options) {
    const state = item.fingerprintSessionStates.get(options?.sessionId);
    if (method === 'Runtime.runIfWaitingForDebugger' && state?.targetType === 'page' && !state.isInitial) {
      owner ??= state;
      if (owner === state) {
        attempts++;
        if (attempts === 1) heldId = this.nextId;
      }
    }
    return send.call(this, method, params, options);
  };
  transport.handleMessage = function (event) {
    if (heldId && !delayed && typeof event.data === 'string' && event.data.length < 1024) {
      const reply = JSON.parse(event.data);
      if (reply.id === heldId && reply.result) {
        delayed = event;
        return;
      }
    }
    return receive.call(this, event);
  };
  try {
    tab = await cdp.newTab(port);
    client = await cdp.connect(tab.webSocketDebuggerUrl);
    await client.command('Page.navigate', { url: origin + '/resume-check' });
    const launches = () => evaluate(client, "location.pathname === '/resume-check' && sessionStorage.loads");
    await waitForCondition(async () => delayed && await launches() === '1', 'page did not run before the delayed reply');
    assert.equal(owner.targetId, tab.id);
    assert.equal(owner.ready, false);
    assert.equal(item.fpAppliedTargets.has(tab.id), false);
    await waitForCondition(() => owner.ready, 'page did not recover after one late resume reply', 13000);
    receive.call(transport, delayed);
    assert.equal(attempts, 2);
    assert.equal(transport.pending.has(heldId), false);
    assert.ok(item.fpAppliedTargets.has(tab.id));
    assert.equal(await launches(), '1');
    verifyIdentity(await evaluate(client, SNAP), item.fingerprint, 'late resume');
    assert.equal(await evaluate(keeper, 'document.readyState'), 'complete');
    console.log('PASS late resume acknowledgement preserves the running page and its sibling');
  } finally {
    transport.command = send;
    transport.handleMessage = receive;
    client?.close();
    if (tab) await cdp.closeTab(port, tab.id).catch(() => {});
  }
}

async function checkRendererCrash(session, keeper, origin, images) {
  const { item, engine, port, child } = session;
  const { workerFingerprintConnection: transport, cssFontResponseRewriter: writer, imageSizeFilter: filter } = item;
  const tab = await cdp.newTab(port, origin + '/crash-fixture');
  const victim = await cdp.connect(tab.webSocketDebuggerUrl);
  const sweep = async () => applyRuntimeSettings.call(engine, port, item.profile, item.fingerprint, {
    phase: 'watch-ensure', trackOn: item, observedTabs: await cdp.tabs(port),
    appliedTargetIds: item.fpAppliedTargets, appliedFingerprintHash: item.fpAppliedHash,
  });
  const loaded = path => evaluate(victim, `location.pathname === ${JSON.stringify(path)}
    && document.readyState === 'complete' && Boolean(globalThis.first)`, 1500).catch(() => false);
  const checkFirst = async label => {
    const first = await evaluate(victim, SNAP);
    verifyIdentity(first, item.fingerprint, label);
    verifyRegionalFormats(first.formats, item.fingerprint.languages[0], label);
  };
  const originalCommand = transport.command;
  try {
    await waitForCondition(() => loaded('/crash-fixture'), 'fixture did not load');
    await checkFirst('before renderer crash');
    await sweep();
    const owner = [...item.fingerprintSessionStates.values()].find(state => state.targetId === tab.id);
    assert.ok(owner?.ready);
    await evaluate(victim, `(() => {
      const image = new Image();
      image.src = '/test-image/held/crash';
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = '/stall-crash.css';
      document.body.append(image, link);
      return true;
    })()`);
    await waitForCondition(() => filter.reading === 1 && writer.operations.size === 1, 'fixture bodies must be pending');

    // Use Chromium's diagnostic command only on this disposable test tab.
    // The crash notification, not the command reply, confirms the fault.
    void victim.command('Page.crash', {}, { timeout: 3000, trackTimeouts: false }).catch(() => {});
    await waitForCondition(() => owner.renderer.signal.aborted && !writer.operations.size && !filter.reading,
      'crashed renderer did not release outstanding resource reads');
    assert.equal(item.fpAppliedTargets.has(tab.id), false);
    assert.equal(session.events.filter(e => e.type === 'fingerprint-renderer-crashed' && e.targetId === tab.id).length, 1);
    const calls = [];
    let navigateDuringProbe = false;
    transport.command = async function (method, params, options) {
      const watched = options?.sessionId === owner.sessionId;
      if (watched) calls.push(method);
      const result = await originalCommand.call(this, method, params, options);
      if (watched && navigateDuringProbe && method === 'Runtime.evaluate' && params?.awaitPromise) {
        // Hold the real result until the browser commits a different document.
        navigateDuringProbe = false;
        const previous = owner.loaderId;
        await victim.command('Page.navigate', { url: origin + '/during-probe' });
        await waitForCondition(() => owner.loaderId !== previous && loaded('/during-probe'), 'replacement did not commit');
      }
      return result;
    };
    engine.profiles.set(item.profile.id, { ...item.profile, advanced: { ...item.profile.advanced, blockVideo: true } });
    await sweep();
    assert.deepEqual(calls, [], 'the watchdog cannot send commands to a crashed renderer');
    verifyIdentity(await evaluate(keeper, entrySnapshotSource), item.fingerprint, 'healthy tab during sibling crash');
    verifyRegionalFormats(await evaluate(keeper, regionalFormatSource), item.fingerprint.languages[0], 'sibling');
    const declined = await victim.command('Page.navigate', { url: origin + '/no-commit' });
    assert.equal(declined.errorText, 'net::ERR_ABORTED');
    await sweep();
    assert.ok(owner.renderer.signal.aborted, 'a 204 did not replace the crashed document');
    // The network owner must still release the navigation request itself.
    assert.deepEqual(calls.filter(method => method !== 'Fetch.continueRequest'), [],
      'a replacement renderer alone cannot accept policy or verification commands');
    await victim.command('Page.navigate', { url: origin + '/recovered' });
    await waitForCondition(() => loaded('/recovered'), 'crashed page did not reload');
    assert.equal(item.fpAppliedTargets.has(tab.id), false, 'reload alone cannot confirm delivery');
    await checkFirst('first read after renderer replacement');
    calls.length = 0;
    navigateDuringProbe = true;
    await sweep();
    assert.equal(navigateDuringProbe, false);
    assert.ok(owner.verifyAfterCrash && !item.fpAppliedTargets.has(tab.id), 'a stale probe cannot verify a new document');
    assert.equal(item.fpTabFailures?.has(tab.id) || false, false);
    await checkFirst('navigation while verifying recovery');
    await sweep();
    assert.ok(calls.includes('Network.setBlockedURLs'), 'pending policy edit must reach the new renderer');
    assert.ok(calls.filter(method => method === 'Runtime.evaluate').length >= 2, 'each document requires its own probe');
    assert.ok(!calls.includes('Page.addScriptToEvaluateOnNewDocument'), 'the surviving registration must be reused');
    assert.ok(item.fpAppliedTargets.has(tab.id));
    assert.equal(owner.verifyAfterCrash, false);
    assert.equal(transport.closed, false);
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
    assert.equal(session.events.some(e => e.type === 'harness-browser-stop'), false);
    console.log('PASS diagnostic renderer crash isolates pending reads, keeps sibling live and verifies the reloaded page');
  } finally {
    transport.command = originalCommand;
    victim.close();
    images.releaseHeld();
    await cdp.closeTab(port, tab.id).catch(() => {});
  }
}

async function exercise(browser, origin, images, heldWorkers) {
  // ---- 1. Drop the worker CDP connection mid-session, then relaunch injection ----
  {
    const persona = buildPersona('native-fault-a', { os: 'Windows' });
    const fp = persona.fingerprint;
    const session = await launchPersonaBrowser(browser, persona);
    try {
      const page = await openPage(session.port, origin + '/one');
      await waitForCondition(() => evaluate(page, "location.pathname === '/one' && Boolean(globalThis.first)").catch(() => false),
        'first page must load before connection replacement');
      const before = await evaluate(page, SNAP, 10000);
      verifyIdentity(before, fp, 'pre-drop');

      // An intentional owner close suppresses the disconnect handler.
      session.item.workerFingerprintConnection?.close();

      // The browser survives; re-run injection on the SAME item (recovery path).
      await session.engine.startWorkerFingerprintInjection(session.item, fp);
      const page2 = await openPage(session.port, origin + '/two');
      await waitForCondition(() => evaluate(page2, "location.pathname === '/two' && Boolean(globalThis.first)").catch(() => false),
        'the new document must produce its own first read');
      const after = await evaluate(page2, SNAP);
      verifyIdentity(after, fp, 'post-recovery');
      assert.equal(session.events.some(e => e.type === 'harness-browser-stop'), false);
      // Now drop the actual transport without telling the owner. The browser
      // is a disposable test process and the harness records host-initiated stops.
      session.item.workerFingerprintConnection.socket.close();
      await waitForCondition(() => session.events.some(e => e.type === 'harness-browser-stop'),
        'unexpected browser socket loss must reach the host');
      assert.deepEqual(session.events.filter(e => e.type === 'harness-browser-stop').map(e => e.reason),
        ['worker-cdp-disconnect']);
      console.log('PASS intentional CDP replacement and unexpected transport loss have distinct outcomes');
    } finally {
      await session.close().catch(() => {});
    }
  }

  // ---- 2. Target destroyed while other tabs live ----
  {
    const persona = buildPersona('native-fault-b', { os: 'Windows' });
    const fp = persona.fingerprint;
    const session = await launchPersonaBrowser(browser, persona);
    try {
      const doomed = await cdp.newTab(session.port, origin + '/doomed');
      const keeper = await cdp.newTab(session.port, origin + '/keeper');
      await delay(500);
      // Kill the doomed tab out from under the engine.
      await cdp.closeTab(session.port, doomed.id).catch(() => {});
      await delay(800);
      // The keeper must still answer with the persona.
      let kept = null;
      for (let i = 0; i < 60; i += 1) {
        kept = await cdp.call(keeper.webSocketDebuggerUrl, 'Runtime.evaluate', { expression: SNAP, returnByValue: true }).then((r) => r.result?.value || null).catch(() => null);
        if (kept) break;
        await delay(150);
      }
      assert.ok(kept, 'keeper tab lost its first read after sibling destruction');
      verifyIdentity(kept, fp, 'keeper');
      // And no fatal browser-wide event was emitted.
      assert.equal(session.item.fpAppliedTargets.has(keeper.id), true);
      assert.equal(session.events.some(e => e.type === 'harness-browser-stop'), false);
      assert.equal(session.item.workerFingerprintConnection.closed, false);
      console.log('PASS fault target-destroy isolates to the destroyed target');
      await cdp.closeTab(session.port, keeper.id).catch(() => {});
    } finally {
      await session.close().catch(() => {});
    }
  }

  // ---- 3. Slow origin responses are independent of transport health ----
  {
    const persona = buildPersona('native-fault-c', { os: 'Windows', fontListMode: 'noise',
      languages: ['fr-CA', 'de-DE', 'en'], kernelVersion: browser.version });
    persona.profile.advanced.imageMaxBytes = images.limit;
    const session = await launchPersonaBrowser(browser, persona);
    let page;
    try {
      const { workerFingerprintConnection: transport, cssFontResponseRewriter: writer } = session.item;
      const logger = writer.logger;
      let timeouts = 0;
      writer.logger = details => {
        if (details.type === 'skip-body-timeout') timeouts++;
        logger?.(details);
      };
      page = await openPage(session.port, origin + '/before-slow');
      await checkAbandonedStyles(page, origin, session.item);
      await checkParserLoads(page, origin, images, session.item);
      await checkRemovedChild(page, origin, session.item);
      await checkLateImageHandle(page, images, session.item);
      assert.equal(timeouts, 0);
      await page.command('Page.navigate', { url: origin + '/slow' });
      let live;
      for (let i = 0; i < 100; i++) {
        // A snapshot from the previous document must not pass the test.
        live = await evaluate(page, `location.pathname === '/slow' && document.readyState === 'complete'
          && { first: globalThis.first, sheets: [...document.styleSheets].map(s => s.cssRules.length),
            color: getComputedStyle(document.body).color }`, 5000);
        if (live) break;
        await delay(200);
      }
      assert.ok(live, 'slow destination did not finish loading');
      assert.equal(timeouts, 5, 'must exercise real production body timeouts');
      assert.deepEqual(live.sheets, [1, 1, 1, 1, 1]);
      assert.equal(live.color, 'rgb(1, 2, 3)');
      verifyIdentity(live.first, persona.fingerprint, 'slow-nav');
      assert.equal(session.item.fingerprintWarnings.filter(w => w.includes('静态字体')).length, 1);
      await images.check(expression => evaluate(page, expression, 10000), () => session.item.imageSizeFilter.operations.size);
      await checkCancelledImages(page, origin, images, session.item);
      if (session.item.workerScriptPrefixDelivery) await checkCancelledWorkers(session, page, origin, heldWorkers);
      assert.deepEqual(session.events.filter(event => event.type === 'image-size-filter-error'), []);
      // Rapidly removed frames used to send two full data URLs over CDP per
      // bundled font, starving unrelated replies on the browser connection.
      const onEvent = transport.onEvent;
      let fontRequests = 0, frameRequests = 0;
      transport.onEvent = (event, connection) => {
        if (event.method === 'Network.requestWillBeSent') {
          const { type, request } = event.params;
          if (type === 'Font' && request.url.startsWith('data:font/')) fontRequests++;
          if (type === 'Document' && request.url.startsWith(origin + '/frame/')) frameRequests++;
        }
        return onEvent(event, connection);
      };
      try {
        await evaluate(page, `(async () => {
          for (let j = 0; j < 10; j++) {
            const frames = Array.from({ length: 6 }, (_, i) => {
              const frame = document.createElement('iframe');
              frame.src = '/frame/' + j + '/' + i;
              document.body.appendChild(frame);
              return frame;
            });
            await new Promise(resolve => setTimeout(resolve, 75));
            for (const frame of frames) frame.remove();
          }
          return true;
        })()`, 45000);
        await transport.command('Browser.getVersion');
      } finally { transport.onEvent = onEvent; }
      assert.ok(frameRequests > 0, 'frame requests must reach the browser event stream');
      assert.equal(fontRequests, 0, 'bundled fonts do not generate per-frame network events');
      verifyIdentity(await evaluate(page, entrySnapshotSource), persona.fingerprint, 'after frame churn');
      assert.equal(transport.closed, false);
      assert.equal(session.events.some(event => event.type === 'harness-browser-stop'), false);
      assert.equal(writer.operations.size, 0);
      console.log('PASS fault simultaneous slow bodies preserve CSS, destination identity and browser session');
      await checkLateResumeReply(session, page, origin);
      await checkRendererCrash(session, page, origin, images);
    } finally {
      page?.close();
      await session.close().catch(() => {});
    }
  }

  // ---- 4. Old session must not overwrite a new persona ----
  {
    // Distinct OS personas already force distinct UA/platform; the network axis
    // is pinned via privacy.network which persona.js honors field-by-field.
    const personaA = buildPersona('native-fault-d', { os: 'Windows', network: { rtt: 111, downlink: 1.1, effectiveType: '3g' } });
    const sessionA = await launchPersonaBrowser(browser, personaA);
    const pageA = await openPage(sessionA.port, origin + '/old');
    await delay(600);
    const firstA = await evaluate(pageA, SNAP, 10000).catch(() => null);
    // Stop A (old task teardown).
    await sessionA.close();

    const personaB = buildPersona('native-fault-d', { os: 'macOS', network: { rtt: 222, downlink: 2.2, effectiveType: '4g' } });
    const fpB = personaB.fingerprint;
    const sessionB = await launchPersonaBrowser(browser, personaB);
    try {
      const pageB = await openPage(sessionB.port, origin + '/new');
      let firstB = null;
      for (let i = 0; i < 60; i += 1) {
        firstB = await evaluate(pageB, `${SNAP} || null`, 5000).catch(() => null);
        if (firstB) break;
        await delay(150);
      }
      assert.ok(firstB, 'new session produced no first read');
      verifyIdentity(firstB, fpB, 'new-session');
      if (firstA) {
        assert.notEqual(firstA.connection.rtt, firstB.connection.rtt, 'old session network persona leaked into the new session');
      }
      console.log('PASS fault old-session identity does not overwrite new session');
    } finally {
      await sessionB.close().catch(() => {});
    }
  }

  console.log('fingerprint-session-faults-selftest: OK');
}
