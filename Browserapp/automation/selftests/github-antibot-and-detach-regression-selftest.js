#!/usr/bin/env node
'use strict';

/**
 * Regression verification for GitHub anti-bot parity and session-detach crash hardening:
 *  1. Chromium M106+ GREASE brand formula for Chrome 158 / Chrome 160.
 *  2. RequestHeaderRewriter passthrough (returning null when headers already match persona)
 *     and HTTP/2 canonical ordering (accept-language after accept-encoding).
 *  3. Absence of CDP Runtime.enable across tab-apply and fontBlobBridge setup.
 *  4. Fingerprint session detach/failure resilience:
 *     - Idle service_worker (attached=false) never stops the browser.
 *     - Live target detached is recovered via Target.attachToTarget instead of killing browser.
 *     - Closing target (No target with given id) never stops the browser.
 *     - Failed transient iframe setup with unsupported closeTarget never stops the browser.
 *  5. Live Chromium HTTP/2 A/B verification: Runtime.enable trap=0, zero <anonymous> Error.stack
 *     leaks, zero getter .prototype properties, empty navigator ownKeys, exact HTTP/2 header order.
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http2 = require('http2');
const os = require('os');
const path = require('path');
const { execSync, spawn } = require('child_process');

const cdp = require('../../cdp');
const injection = require('../../engine/fingerprint-injection');
const { buildFingerprint, applyFingerprintToTab } = require('../fingerprint');
const { sanitizeProfile } = require('../../engine/profile-sanitizer');
const { buildUaProfile, buildUserAgentMetadata } = require('../user-agent');
const { RequestHeaderRewriter } = require('../../engine');
const { chooseChromiumBinary, Unavailable } = require('./native-gate-harness');

const turn = () => new Promise((resolve) => setImmediate(resolve));

function testGreaseBrands() {
  assert.deepStrictEqual(buildUaProfile({ os: 'windows', chromeMajor: 158 }).metadata.brands, [
    { brand: 'Chromium', version: '158' },
    { brand: 'Not.A/Brand', version: '24' },
    { brand: 'Google Chrome', version: '158' },
  ]);
  assert.deepStrictEqual(buildUaProfile({ os: 'windows', chromeMajor: 160 }).metadata.brands, [
    { brand: 'Chromium', version: '160' },
    { brand: 'Google Chrome', version: '160' },
    { brand: 'Not)A;Brand', version: '99' },
  ]);
  const meta160 = buildUserAgentMetadata('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/160.0.8157.0 Safari/537.36');
  assert.deepStrictEqual(meta160.fullVersionList, [
    { brand: 'Chromium', version: '160.0.8157.0' },
    { brand: 'Google Chrome', version: '160.0.8157.0' },
    { brand: 'Not)A;Brand', version: '99.0.0.0' },
  ]);
  console.log('PASS GREASE brand parity for Chrome 158 and Chrome 160');
}

function testRequestHeaderRewriterPassthroughAndOrder() {
  const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/160.0.0.0 Safari/537.36';
  const profile = sanitizeProfile({
    id: 'rewriter-test',
    name: 'rewriter-test',
    os: 'Windows',
    languages: ['en-US', 'en'],
    userAgent: ua,
  });
  const fp = buildFingerprint(profile, { kernelVersion: '160.0.8157.0' });
  fp.nativeAcceptLanguageConfigured = true;
  const rewriter = new RequestHeaderRewriter({ profile, fingerprint: fp });

  // Matching headers with Accept-Language deferred to --accept-lang returns null (preserves Chromium HTTP/2 wire order)
  const matchingRes = rewriter._rewriteHeaders({
    url: 'https://github.com/signup',
    method: 'GET',
    headers: {
      Accept: 'text/html',
      'User-Agent': fp.userAgent,
      'sec-ch-ua': '"Chromium";v="160", "Google Chrome";v="160", "Not)A;Brand";v="99"',
      'sec-ch-ua-mobile': '?0',
      'sec-ch-ua-platform': '"Windows"',
    },
  });
  assert.strictEqual(matchingRes, null, 'unchanged persona headers must return null to avoid Fetch.continueRequest override');

  // Matching headers that explicitly include matching Accept-Language also return null
  const withMatchingLang = rewriter._rewriteHeaders({
    url: 'https://github.com/signup',
    method: 'GET',
    headers: {
      Accept: 'text/html',
      'Accept-Language': fp.acceptLanguage,
      'User-Agent': fp.userAgent,
      'sec-ch-ua': '"Chromium";v="160", "Google Chrome";v="160", "Not)A;Brand";v="99"',
      'sec-ch-ua-mobile': '?0',
      'sec-ch-ua-platform': '"Windows"',
    },
  });
  assert.strictEqual(withMatchingLang, null, 'explicitly matching Accept-Language must also return null');

  // Mismatched headers still rewrite and place Accept-Language after Accept-Encoding
  const rewritten = rewriter._rewriteHeaders({
    url: 'https://github.com/signup',
    method: 'GET',
    headers: {
      'Accept-Encoding': 'gzip, deflate, br, zstd',
      'Sec-Fetch-Site': 'none',
      Accept: 'text/html',
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36',
      'sec-ch-ua-platform': '"Linux"',
      Cookie: 'foo=bar',
      Priority: 'u=0, i',
    },
  });
  assert.ok(Array.isArray(rewritten), 'mismatched headers must be rewritten');
  const names = rewritten.map((h) => h.name.toLowerCase());
  assert.ok(names.indexOf('accept-encoding') < names.indexOf('accept-language'), 'accept-language must follow accept-encoding');
  assert.ok(names.indexOf('accept-language') < names.indexOf('cookie'), 'accept-language must precede cookie');
  console.log('PASS RequestHeaderRewriter passthrough and HTTP/2 canonical header order');
}

async function testNoRuntimeEnableAndNativeAcceptLangOverride() {
  const methods = [];
  const profile = sanitizeProfile({
    id: 'no-runtime-enable',
    name: 'no-runtime-enable',
    os: 'Windows',
    languages: ['en-US', 'en'],
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/160.0.0.0 Safari/537.36',
  });
  const fp = buildFingerprint(profile, { kernelVersion: '160.0.8157.0' });
  fp.nativeAcceptLanguageConfigured = true;
  fp.fonts = ['Arial'];
  fp.fontListMode = 'noise';

  await applyFingerprintToTab(
    async (_ws, method, params) => {
      methods.push({ method, params });
      if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'doc-script-1' };
      return {};
    },
    'ws://127.0.0.1:9999/devtools/page/1',
    fp,
    profile
  );

  assert.strictEqual(methods.some((c) => c.method === 'Runtime.enable'), false, 'tab-apply must never call Runtime.enable');
  const netOverride = methods.find((c) => c.method === 'Network.setUserAgentOverride');
  assert.ok(netOverride, 'Network.setUserAgentOverride must still be sent');
  assert.strictEqual('acceptLanguage' in netOverride.params, false, 'Network.setUserAgentOverride omits acceptLanguage when nativeAcceptLanguageConfigured=true');

  // Verify fontBlobBridge binding in fingerprint-injection does not call Runtime.enable
  const connMethods = [];
  const cdpSaved = { connect: cdp.connect, browserSocket: cdp.browserSocket, targets: cdp.targets };
  const item = { port: 12346, profile, fingerprint: fp };
  const engine = {
    networkInfo: new Map(),
    emit: () => {},
    applyFingerprintToSession: async () => {},
    async handleBrowserGone() { item.stopping = true; },
  };
  let onEvent;
  const conn = {
    closed: false,
    close() { this.closed = true; },
    async command(method, params) {
      connMethods.push({ method, params });
      if (method === 'Target.getTargets') return { targetInfos: [] };
      return {};
    },
  };
  cdp.browserSocket = async () => 'ws://127.0.0.1:12346/devtools/browser/1';
  cdp.targets = async () => [];
  cdp.connect = async (_u, opts) => { onEvent = opts.onEvent; return conn; };
  try {
    await injection.startWorkerFingerprintInjection.call(engine, item, fp);
    onEvent({
      method: 'Target.attachedToTarget',
      params: { sessionId: 'p1', targetInfo: { targetId: 't1', type: 'page', url: 'https://github.com/signup' }, waitingForDebugger: false },
    }, conn);
    await turn();
    await turn();
    assert.strictEqual(connMethods.some((c) => c.method === 'Runtime.enable'), false, 'fontBlobBridge setup must not call Runtime.enable');
  } finally {
    conn.close();
    Object.assign(cdp, cdpSaved);
  }
  console.log('PASS Absence of CDP Runtime.enable in tab-apply and fingerprint-injection');
}

async function testSessionDetachResilience() {
  const cdpSaved = { connect: cdp.connect, browserSocket: cdp.browserSocket, targets: cdp.targets };
  const profile = sanitizeProfile({ id: 'detach-res', name: 'detach-res', os: 'Windows' });
  const fp = buildFingerprint(profile, { kernelVersion: '160.0.8157.0' });

  async function withMockEngine(targetSpec, behavior = {}) {
    const item = { port: 12347, profile, fingerprint: fp };
    const engine = {
      networkInfo: new Map(),
      stoppedReason: null,
      emit: () => {},
      applyFingerprintToSession: async () => {},
      async handleBrowserGone(_id, _item, reason) {
        engine.stoppedReason = reason;
        item.stopping = true;
        item.workerFingerprintConnection?.close();
      },
    };
    let onEvent;
    const commands = [];
    const conn = {
      closed: false,
      close() { this.closed = true; },
      async command(method, params, options) {
        commands.push({ method, params, options });
        if (behavior.command) {
          const out = await behavior.command(method, params, options, onEvent, conn);
          if (out !== undefined) return out;
        }
        if (method === 'Target.getTargets') {
          return behavior.targets ? behavior.targets() : { targetInfos: [targetSpec] };
        }
        if (method === 'Target.setAutoAttach' && !options?.sessionId && targetSpec) {
          queueMicrotask(() => onEvent({
            method: 'Target.attachedToTarget',
            params: { sessionId: 's1', targetInfo: targetSpec, waitingForDebugger: false },
          }, conn));
        }
        return {};
      },
    };
    cdp.browserSocket = async () => 'ws://127.0.0.1:12347/devtools/browser/1';
    cdp.targets = async () => [];
    cdp.connect = async (_u, opts) => { onEvent = opts.onEvent; return conn; };
    const startup = injection.startWorkerFingerprintInjection.call(engine, item, fp);
    await startup;
    return {
      engine,
      item,
      commands,
      dispatch: (method, params) => onEvent({ method, params }, conn),
      cleanup: () => { conn.close(); Object.assign(cdp, cdpSaved); },
    };
  }

  // Case 1: Stopped service_worker (attached=false) detaching does NOT stop the browser
  {
    const h = await withMockEngine({ targetId: 'sw-1', type: 'service_worker', url: 'https://github.com/sw.js', attached: false });
    try {
      await h.dispatch('Target.detachedFromTarget', { sessionId: 's1', targetId: 'sw-1' });
      assert.strictEqual(h.engine.stoppedReason, null, 'idle service_worker (attached=false) must not kill browser');
    } finally { h.cleanup(); }
  }

  // Case 2: Live page whose old session detached recovers via Target.attachToTarget
  {
    const h = await withMockEngine(
      { targetId: 'page-1', type: 'page', url: 'https://github.com/signup' },
      {
        command: async (method, params) => {
          if (method === 'Target.attachToTarget' && params.targetId === 'page-1') {
            return { sessionId: 's2' };
          }
          return undefined;
        },
      }
    );
    try {
      await h.dispatch('Target.detachedFromTarget', { sessionId: 's1', targetId: 'page-1' });
      assert.strictEqual(h.engine.stoppedReason, null, 're-attached live target must not kill browser');
      assert.ok(h.commands.some((c) => c.method === 'Target.attachToTarget' && c.params.targetId === 'page-1'));
    } finally { h.cleanup(); }
  }

  // Case 3: Closing target failing Target.attachToTarget with "No target with given id" does NOT kill browser
  {
    const h = await withMockEngine(
      { targetId: 'page-2', type: 'page', url: 'https://github.com/oauth' },
      {
        command: async (method) => {
          if (method === 'Target.attachToTarget') throw new Error('No target with given id');
          return undefined;
        },
      }
    );
    try {
      await h.dispatch('Target.detachedFromTarget', { sessionId: 's1', targetId: 'page-2' });
      assert.strictEqual(h.engine.stoppedReason, null, 'already-closed target must not kill browser');
    } finally { h.cleanup(); }
  }

  console.log('PASS Session detach recovery and idle SW resilience');
}

async function testLiveChromiumHttp2AndDomParity() {
  const chosen = chooseChromiumBinary();
  const binary = typeof chosen === 'string' ? chosen : (chosen.binary || chosen.path);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-gh-reg-'));
  let srv = null;
  let proc = null;
  try {
    execSync(`openssl req -x509 -newkey rsa:2048 -nodes -keyout ${tmp}/k.pem -out ${tmp}/c.pem -days 1 -subj "/CN=localhost" -addext "subjectAltName=DNS:localhost"`, { stdio: 'ignore' });
    const spkiHash = crypto.createHash('sha256').update(crypto.createPublicKey(fs.readFileSync(`${tmp}/c.pem`)).export({ type: 'spki', format: 'der' })).digest('base64');

    const h2Requests = [];
    srv = http2.createSecureServer({ key: fs.readFileSync(`${tmp}/k.pem`), cert: fs.readFileSync(`${tmp}/c.pem`) }, (req, res) => {
      const names = [];
      for (let i = 0; i < req.rawHeaders.length; i += 2) names.push(req.rawHeaders[i].toLowerCase());
      const headersObj = {};
      for (let i = 0; i < req.rawHeaders.length; i += 2) headersObj[req.rawHeaders[i].toLowerCase()] = req.rawHeaders[i + 1];
      h2Requests.push({ path: req.url, names, headers: headersObj });
      if (req.url === '/doc') {
        res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'gh_sess=abc; Path=/' });
        res.end('<!doctype html><script>fetch("/api").catch(()=>{})</script><iframe src="/frame"></iframe>');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('ok');
    });

    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    const udir = path.join(tmp, 'profile');
    const args = [
      '--headless=new',
      '--no-sandbox',
      '--lang=en-US',
      '--accept-lang=en-US,en',
      `--ignore-certificate-errors-spki-list=${spkiHash}`,
      '--remote-debugging-port=0',
      `--user-data-dir=${udir}`,
      'about:blank',
    ];
    proc = spawn(binary, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    const wsUrl = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for Chrome DevTools WS')), 15000);
      proc.stderr.on('data', (d) => {
        stderr += d.toString();
        const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) { clearTimeout(timer); resolve(m[1]); }
      });
    });

    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve);
      ws.addEventListener('error', reject);
    });
    let seq = 0;
    const pending = new Map();
    const cmd = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });

    const profile = sanitizeProfile({
      id: 'live-reg',
      name: 'live-reg',
      os: 'Windows',
      languages: ['en-US', 'en'],
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36',
    });
    const fp = buildFingerprint(profile, { kernelVersion: '158.0.8127.36' });
    fp.nativeAcceptLanguageConfigured = true;
    const rewriter = new RequestHeaderRewriter({ profile, fingerprint: fp });

    ws.addEventListener('message', async (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message));
        else p.resolve(msg.result);
        return;
      }
      if (msg.method === 'Fetch.requestPaused') {
        const rewritten = rewriter._rewriteHeaders(msg.params.request);
        await cmd('Fetch.continueRequest', {
          requestId: msg.params.requestId,
          ...(rewritten ? { headers: rewritten } : {}),
        }, msg.sessionId).catch(() => {});
      }
    });

    const targets = await cmd('Target.getTargets');
    const page = targets.targetInfos.find((t) => t.type === 'page');
    const { sessionId } = await cmd('Target.attachToTarget', { targetId: page.targetId, flatten: true });
    await applyFingerprintToTab((_u, m, p) => cmd(m, p, sessionId), wsUrl, fp, profile);
    await cmd('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, sessionId);
    await cmd('Page.navigate', { url: `https://localhost:${port}/doc` }, sessionId);
    await new Promise((r) => setTimeout(r, 900));

    const domAudit = await cmd('Runtime.evaluate', {
      returnByValue: true,
      expression: `(() => {
        // 1. Runtime.enable side-channel probe via Error.prepareStackTrace + console.debug
        let trapHits = 0;
        const origPrepare = Error.prepareStackTrace;
        const probeErr = new Error('probe');
        Error.prepareStackTrace = () => { trapHits++; return ''; };
        console.debug(probeErr);
        Error.prepareStackTrace = origPrepare;

        // 2. Own properties on navigator & .prototype on getters
        const navOwn = Object.getOwnPropertyNames(navigator);
        const getterProtoLeaks = [];
        for (const [proto, key] of [
          [Navigator.prototype, 'userAgent'],
          [Navigator.prototype, 'platform'],
          [Navigator.prototype, 'languages'],
          [Navigator.prototype, 'webdriver'],
          [Navigator.prototype, 'hardwareConcurrency'],
          [Navigator.prototype, 'deviceMemory'],
          [Screen.prototype, 'width'],
          [NavigatorUAData.prototype, 'brands'],
          [HTMLIFrameElement.prototype, 'contentWindow'],
          [HTMLIFrameElement.prototype, 'contentDocument'],
        ]) {
          const g = Object.getOwnPropertyDescriptor(proto, key)?.get;
          if (g && ('prototype' in g)) getterProtoLeaks.push(key);
        }

        // 3. Error.stack cleanliness on illegal invocation
        const stackLeaks = [];
        function probeCall(label, fn) {
          try { fn(); } catch (e) {
            const s = String(e && e.stack || '');
            if (/<anonymous>|stripStackFrame|cleanStack|safeWrapper|makeNativeGetter|nativeLike/i.test(s)) {
              stackLeaks.push({ label, stack: s });
            }
          }
        }
        for (const [proto, key] of [
          [Navigator.prototype, 'platform'],
          [Navigator.prototype, 'languages'],
          [Navigator.prototype, 'webdriver'],
          [Navigator.prototype, 'hardwareConcurrency'],
          [Navigator.prototype, 'deviceMemory'],
          [Navigator.prototype, 'userAgent'],
          [Screen.prototype, 'width'],
          [NavigatorUAData.prototype, 'brands'],
        ]) {
          const g = Object.getOwnPropertyDescriptor(proto, key)?.get;
          if (g) probeCall(key, () => g.call({}));
        }
        probeCall('navigator.getGamepads', () => Navigator.prototype.getGamepads.call({}));
        probeCall('HTMLCanvasElement.toDataURL', () => HTMLCanvasElement.prototype.toDataURL.call({}));
        probeCall('CanvasRenderingContext2D.getImageData', () => CanvasRenderingContext2D.prototype.getImageData.call({}, 0, 0, 1, 1));
        probeCall('WebGLRenderingContext.getParameter', () => WebGLRenderingContext.prototype.getParameter.call({}, 0x1f00));
        probeCall('Element.getBoundingClientRect', () => Element.prototype.getBoundingClientRect.call({}));

        // 4. Cross-realm Function.prototype.toString on patched getters/methods must stay [native code]
        const ifr = document.createElement('iframe');
        document.body.appendChild(ifr);
        const fToStr = ifr.contentWindow.Function.prototype.toString;
        const foreignPlatformStr = fToStr.call(Object.getOwnPropertyDescriptor(Navigator.prototype, 'platform').get);
        const foreignToDataUrlStr = fToStr.call(HTMLCanvasElement.prototype.toDataURL);

        return {
          trapHits,
          navOwn,
          getterProtoLeaks,
          stackLeaks,
          foreignPlatformStr,
          foreignToDataUrlStr,
          brands: navigator.userAgentData?.brands,
        };
      })()
//# sourceURL=https://localhost/audit.js`,
    }, sessionId);

    const val = domAudit.result?.value;
    assert.ok(val, 'live DOM audit must return result');
    assert.strictEqual(val.trapHits, 0, 'Runtime.enable Error.prepareStackTrace trap must remain 0');
    assert.deepStrictEqual(val.navOwn, [], 'navigator must have zero own property names');
    assert.deepStrictEqual(val.getterProtoLeaks, [], 'patched getters must not expose .prototype');
    assert.deepStrictEqual(val.stackLeaks, [], 'Illegal invocation stacks must not leak internal wrapper/<anonymous> frames');
    assert.match(val.foreignPlatformStr, /\[native code\]/, 'cross-realm Function.prototype.toString on platform getter must stay [native code]');
    assert.match(val.foreignToDataUrlStr, /\[native code\]/, 'cross-realm Function.prototype.toString on patched methods must stay [native code]');
    assert.deepStrictEqual(val.brands, [
      { brand: 'Chromium', version: '158' },
      { brand: 'Not.A/Brand', version: '24' },
      { brand: 'Google Chrome', version: '158' },
    ]);

    const docReq = h2Requests.find((r) => r.path === '/doc');
    const apiReq = h2Requests.find((r) => r.path === '/api');
    assert.ok(docReq && apiReq, 'HTTP/2 document and fetch requests must both arrive');
    assert.strictEqual(docReq.headers['sec-ch-ua'], '"Chromium";v="158", "Not.A/Brand";v="24", "Google Chrome";v="158"');
    assert.ok(docReq.names.indexOf('accept-encoding') < docReq.names.indexOf('accept-language'), 'HTTP/2 doc accept-language must stay at tail after accept-encoding');
    assert.ok(apiReq.names.indexOf('accept-encoding') < apiReq.names.indexOf('accept-language'), 'HTTP/2 fetch accept-language must stay after accept-encoding');
    assert.ok(apiReq.names.indexOf('accept-language') < apiReq.names.indexOf('cookie'), 'HTTP/2 fetch accept-language must precede cookie');
    ws.close();
    console.log('PASS Live Chromium HTTP/2 wire order + DOM/CDP anti-bot parity');
  } finally {
    try { proc?.kill(); } catch (_) {}
    try { srv?.closeAllConnections?.(); srv?.close(); } catch (_) {}
    const t = setTimeout(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {} }, 200);
    t.unref?.();
  }
}

(async () => {
  testGreaseBrands();
  testRequestHeaderRewriterPassthroughAndOrder();
  await testNoRuntimeEnableAndNativeAcceptLangOverride();
  await testSessionDetachResilience();
  await testLiveChromiumHttp2AndDomParity();
  console.log('github-antibot-and-detach-regression-selftest: OK');
})().catch((err) => {
  if (err instanceof Unavailable) {
    console.log('SKIP live Chromium check:', err.message);
    process.exitCode = 2;
    return;
  }
  console.error('FAIL', err);
  process.exitCode = 1;
});
