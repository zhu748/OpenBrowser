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
const http = require('http');
const http2 = require('http2');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { execSync, spawn } = require('child_process');

const cdp = require('../../cdp');
const injection = require('../../engine/fingerprint-injection');
const { buildFingerprint, buildInjectionScript, buildWorkerInjectionScript, applyFingerprintToTab } = require('../fingerprint');
const { buildSandboxBootstrapInlineCode } = require('../fingerprint/runtime/sbox-bootstrap');
const { sanitizeProfile } = require('../../engine/profile-sanitizer');
const { buildUaProfile, buildUserAgentMetadata } = require('../user-agent');
const { RequestHeaderRewriter } = require('../../engine');
const {
  chooseChromiumBinary, Unavailable,
  buildPersona, launchPersonaBrowser, openPage, evaluate, delay,
} = require('./native-gate-harness');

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

async function testFetchDedupAndSubframeGeoResilience() {
  const profile = sanitizeProfile({
    id: 'fetch-dedup-test',
    name: 'fetch-dedup-test',
    os: 'Windows',
    languages: ['en-US', 'en'],
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/160.0.0.0 Safari/537.36',
    privacy: { geoMode: 'custom', geoPermission: 'allow', latitude: 37.77, longitude: -122.41 },
  });
  const fp = buildFingerprint(profile, { kernelVersion: '160.0.8157.0' });
  fp.fonts = { ...(fp.fonts || {}), list: ['Arial'] };

  // 1. Subframe target tolerates top-level-only errors on geolocation/permission without failing setup
  const calls = [];
  const res = await applyFingerprintToTab(
    async (_ws, method) => {
      calls.push(method);
      if (method === 'Emulation.setGeolocationOverride' || method === 'Browser.setPermission') {
        throw new Error('-32000: Command can only be executed on top-level targets');
      }
      if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'sub-script-1' };
      return {};
    },
    'ws://127.0.0.1:9999/devtools/page/sub1',
    fp,
    profile,
    { targetType: 'iframe', isSubframe: true, applyKey: 'subframe-geo-resilience' }
  );
  assert.strictEqual(res.documentStartOk, true, 'subframe must finish document-start registration despite top-level geo rejection');
  assert.ok(calls.indexOf('Emulation.setUserAgentOverride') < calls.indexOf('Page.addScriptToEvaluateOnNewDocument'));

  // 2. Verify WORKER_SCRIPT_RESPONSE_PATTERNS only enables Response(Other), never Script/un-typed .js/.mjs,
  //    and page session Fetch.enable does not duplicate Request or Other patterns when workerScriptPrefixDelivery is true.
  const cdpSaved = { connect: cdp.connect, browserSocket: cdp.browserSocket, targets: cdp.targets };
  const item = { port: 12347, kernelVersion: '160.0.8157.0', profile, fingerprint: fp };
  const engine = {
    networkInfo: new Map(),
    emit: () => {},
    applyFingerprintToSession: async () => {},
    async handleBrowserGone() { item.stopping = true; },
  };
  let onEvent;
  const fetchCalls = [];
  const conn = {
    closed: false,
    close() { this.closed = true; },
    async command(method, params = {}, options = {}) {
      if (method === 'Fetch.enable') {
        fetchCalls.push({ sessionId: options.sessionId || null, patterns: params.patterns || [] });
      }
      if (method === 'Target.getTargets') return { targetInfos: [] };
      return {};
    },
  };
  cdp.browserSocket = async () => 'ws://127.0.0.1:12347/devtools/browser/2';
  cdp.targets = async () => [];
  cdp.connect = async (_u, opts) => { onEvent = opts.onEvent; return conn; };
  try {
    await injection.startWorkerFingerprintInjection.call(engine, item, fp);
    assert.strictEqual(item.workerScriptPrefixDelivery, true, 'Chrome 160 enables workerScriptPrefixDelivery');
    const browserEnable = fetchCalls.find((c) => !c.sessionId);
    assert.ok(browserEnable, 'browser-level Fetch.enable must be issued');
    assert.deepStrictEqual(browserEnable.patterns, [
      { urlPattern: '*', requestStage: 'Request' },
      { urlPattern: '*', requestStage: 'Response', resourceType: 'Other' },
    ], 'browser-level Fetch.enable must only pause Response on resourceType=Other (never Script *.js/*.mjs)');

    onEvent({
      method: 'Target.attachedToTarget',
      params: { sessionId: 'page-s1', targetInfo: { targetId: 'page-t1', type: 'page', url: 'https://github.com/signup' }, waitingForDebugger: false },
    }, conn);
    await turn();
    await turn();
    const sessionEnables = fetchCalls.filter((c) => c.sessionId === 'page-s1');
    assert.strictEqual(sessionEnables.length, 1, 'page session must issue exactly one Fetch.enable when only fontResponseRewriter is enabled');
    assert.strictEqual(sessionEnables[0].patterns.some((p) => p.requestStage === 'Request'), false, 'page session must not duplicate Request interception');
    assert.strictEqual(sessionEnables[0].patterns.some((p) => p.resourceType === 'Other'), false, 'page session must not duplicate Worker Other Response interception');

    // Script requests must not be tracked into workerScriptPrefixer.requestStage; Other requests must be tracked.
    const scriptReq = { sessionId: null, params: { requestId: 'req-script-1', resourceType: 'Script', request: { url: 'https://github.githubassets.com/app.js' } } };
    const workerReq = { sessionId: null, params: { requestId: 'req-worker-1', resourceType: 'Other', request: { url: 'https://github.com/worker.js' } } };
    onEvent({ method: 'Fetch.requestPaused', params: scriptReq.params }, conn);
    onEvent({ method: 'Fetch.requestPaused', params: workerReq.params }, conn);
    assert.strictEqual(item.workerScriptPrefixer.hasTracked(scriptReq), false, 'Script tags must not be tracked in workerScriptPrefixer');
    assert.strictEqual(item.workerScriptPrefixer.hasTracked(workerReq), true, 'Other worker script loads must be tracked in workerScriptPrefixer');
  } finally {
    conn.close();
    Object.assign(cdp, cdpSaved);
  }
  console.log('PASS Fetch pattern deduplication and subframe geo resilience');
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
        res.end(`<!doctype html>
          <script src="/app.js"></script>
          <script>
            fetch("/api").catch(()=>{});
            window.__sboxMsg = new Promise((r) => window.addEventListener("message", (e) => { if (e.data && e.data.sbox) r(e.data); }));
            window.__staticSboxMsg = new Promise((r) => window.addEventListener("message", (e) => { if (e.data && e.data.staticSbox) r(e.data); }));
            window.__workerAudit = new Promise((r) => {
              const w = new Worker("/w.js");
              w.onmessage = (e) => r(e.data);
              w.onerror = (e) => r({ workerErr: e.message || "onerror" });
            });
          </script>
          <iframe id="samef" src="/frame"></iframe>
          <iframe id="staticsbox" sandbox="allow-scripts" srcdoc="<!doctype html><script>parent.postMessage({staticSbox:true,compat:document.compatMode,plat:navigator.platform,aw:screen.availWidth,tz:Intl.DateTimeFormat().resolvedOptions().timeZone},'*');</script>"></iframe>
          <script>
            const sboxf = document.createElement("iframe");
            sboxf.id = "sboxf";
            sboxf.sandbox = "allow-scripts";
            sboxf.srcdoc = "<script>let tzErr='',platErr='',platStack='';try{Date.prototype.getTimezoneOffset.call({});}catch(e){tzErr=e.name;}try{Object.getOwnPropertyDescriptor(Navigator.prototype,'platform').get.call({});}catch(e){platErr=e.name;platStack=String(e&&e.stack||'');}parent.postMessage({sbox:true,platValue:navigator.platform,ua:Function.prototype.toString.call(Object.getOwnPropertyDescriptor(Navigator.prototype,'userAgent').get),plat:Function.prototype.toString.call(Object.getOwnPropertyDescriptor(Navigator.prototype,'platform').get),platName:Object.getOwnPropertyDescriptor(Navigator.prototype,'platform').get.name,platErr,platStack,availW:screen.availWidth,dpr:window.devicePixelRatio,dtfCtorMatch:Intl.DateTimeFormat.prototype.constructor===Intl.DateTimeFormat,tzObjErr:tzErr,tzNaN:Number.isNaN(Date.prototype.getTimezoneOffset.call(new Date(NaN)))},'*');<" + "/script>";
            document.documentElement.appendChild(sboxf);
          </script>`);
        return;
      }
      if (req.url === '/app.js') {
        res.writeHead(200, { 'content-type': 'application/javascript' });
        res.end('window.__appLoaded = true;');
        return;
      }
      if (req.url === '/w.js') {
        const foreignSample = (fp.fonts && Array.isArray(fp.fonts.foreign) && fp.fonts.foreign[0]) || 'PingFang SC';
        res.writeHead(200, { 'content-type': 'application/javascript' });
        res.end(`(async () => {
          const stackLeaks = [];
          const probe = (label, fn) => {
            try { fn(); } catch (e) {
              const s = String(e && e.stack || '');
              if (/stripStackFrame|invokeNativeUnsigned|readWebglParameter|Object\\.<anonymous>|Object\\.toJSON|Object\\.getParameter|Object\\.toString|at get (?:userAgent|platform|languages|userAgentData|brands|mobile)/i.test(s)) {
                stackLeaks.push({ label, stack: s });
              }
            }
          };
          for (const p of ['userAgent', 'platform', 'languages', 'userAgentData']) {
            const g = Object.getOwnPropertyDescriptor(WorkerNavigator.prototype, p)?.get;
            if (g) probe('WorkerNavigator.' + p, () => g.call({}));
          }
          if (typeof NavigatorUAData !== 'undefined') {
            for (const p of ['brands', 'mobile', 'platform']) {
              const g = Object.getOwnPropertyDescriptor(NavigatorUAData.prototype, p)?.get;
              if (g) probe('WorkerUAData.' + p, () => g.call({}));
            }
            probe('WorkerUAData.toJSON', () => NavigatorUAData.prototype.toJSON.call({}));
            try { await NavigatorUAData.prototype.getHighEntropyValues.call({}, ['platform']); }
            catch (e) {
              const s = String(e && e.stack || '');
              if (/stripStackFrame|Object\\.<anonymous>|Object\\.getHighEntropyValues/i.test(s)) stackLeaks.push({ label: 'WorkerUAData.geh.badRecv', stack: s });
            }
            try { await navigator.userAgentData.getHighEntropyValues(); }
            catch (e) {
              const s = String(e && e.stack || '');
              if (/stripStackFrame|Object\\.<anonymous>|Object\\.getHighEntropyValues/i.test(s)) stackLeaks.push({ label: 'WorkerUAData.geh.0args', stack: s });
            }
          }
          if (typeof WebGLRenderingContext !== 'undefined') {
            probe('WorkerWebGL.getParameter', () => WebGLRenderingContext.prototype.getParameter.call({}, 0x1f00));
          }
          probe('WorkerFunction.toString', () => Function.prototype.toString.call({}));
          if (typeof FontFace !== 'undefined') {
            try { await FontFace.prototype.load.call({}); } catch (e) {
              const s = String(e && e.stack || '');
              if (/Object\\.<anonymous>|Object\\.load/i.test(s)) stackLeaks.push({ label: 'WorkerFontFace.load', stack: s });
            }
          }
          if (typeof OffscreenCanvas !== 'undefined' && OffscreenCanvas.prototype.convertToBlob) {
            try { await OffscreenCanvas.prototype.convertToBlob.call({}); } catch (e) {
              const s = String(e && e.stack || '');
              if (/stripStackFrame|nativeLike|Object\\.<anonymous>|Object\\.convertToBlob/i.test(s)) stackLeaks.push({ label: 'WorkerOffscreen.convertToBlob', stack: s });
            }
          }
          if (self.navigator && self.navigator.storage && self.navigator.storage.estimate) {
            try { await self.navigator.storage.estimate.call({}); } catch (e) {
              const s = String(e && e.stack || '');
              if (/stripStackFrame|nativeLike|Object\\.<anonymous>|Object\\.estimate/i.test(s)) stackLeaks.push({ label: 'WorkerStorage.estimate', stack: s });
            }
          }
          let offFontEcho = '';
          let offForeignWidth = null;
          let offBaselineWidth = null;
          if (typeof OffscreenCanvas !== 'undefined') {
            const octx = new OffscreenCanvas(200, 40).getContext('2d');
            if (octx) {
              const foreignDecl = '16px "' + ${JSON.stringify(foreignSample)} + '"';
              octx.font = foreignDecl;
              offFontEcho = octx.font;
              offForeignWidth = octx.measureText('Hello World 123').width;
              octx.font = '16px monospace';
              offBaselineWidth = octx.measureText('Hello World 123').width;
              probe('WorkerOffscreenFont.set', () => Object.getOwnPropertyDescriptor(OffscreenCanvasRenderingContext2D.prototype, 'font').set.call({}, '16px monospace'));
            }
          }
          postMessage({ stackLeaks, ua: navigator.userAgent, platform: navigator.platform, offFontEcho, offForeignWidth, offBaselineWidth });
        })();`);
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
      '--enable-unsafe-webgpu',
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
      privacy: {
        timezoneMode: 'custom',
        timezone: 'America/New_York',
        battery: 'blocked',
        fontListMode: 'noise',
        audio: 'noise',
      },
    });
    const fp = buildFingerprint(profile, { kernelVersion: '158.0.8127.36' });
    fp.nativeAcceptLanguageConfigured = true;
    const { createCssFontResponseRewriter } = require('../css-font-response-rewrite');
    const { deriveFontPlaceholder } = require('../font-placeholder');
    const workerScript = buildWorkerInjectionScript(fp);
    const rewriter = new RequestHeaderRewriter({ profile, fingerprint: fp });
    const fontRewriter = createCssFontResponseRewriter({
      enabled: true,
      fontsEnabled: Boolean(fp?.fonts && Array.isArray(fp.fonts.list)),
      personaFonts: fp?.fonts?.list || [],
      fingerprint: fp,
      sandboxConfig: fp,
      blockedFont: deriveFontPlaceholder(fp),
    });
    const responsePausedUrls = [];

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
        const p = msg.params;
        const isResp = p.responseStatusCode != null || p.responseErrorReason != null;
        if (isResp) {
          responsePausedUrls.push({ url: p.request?.url, resourceType: p.resourceType });
          if (p.resourceType === 'Document') {
            await fontRewriter.handleEvent(msg, { command: (m, params, o) => cmd(m, params, o?.sessionId ?? msg.sessionId) });
            return;
          }
          if (p.resourceType === 'Other' && String(p.request?.url || '').endsWith('/w.js')) {
            try {
              const b = await cmd('Fetch.getResponseBody', { requestId: p.requestId }, msg.sessionId);
              const raw = b.base64Encoded ? Buffer.from(b.body, 'base64').toString('utf8') : b.body;
              await cmd('Fetch.fulfillRequest', {
                requestId: p.requestId,
                responseCode: p.responseStatusCode || 200,
                responseHeaders: p.responseHeaders,
                body: Buffer.from(`${workerScript}\n${raw}`, 'utf8').toString('base64'),
              }, msg.sessionId);
              return;
            } catch (_) {}
          }
          await cmd('Fetch.continueRequest', { requestId: p.requestId }, msg.sessionId).catch(() => {});
          return;
        }
        const rewritten = rewriter._rewriteHeaders(p.request);
        await cmd('Fetch.continueRequest', {
          requestId: p.requestId,
          ...(rewritten ? { headers: rewritten } : {}),
        }, msg.sessionId).catch(() => {});
      }
    });

    await cmd('Fetch.enable', {
      patterns: [
        { urlPattern: '*', requestStage: 'Request' },
        { urlPattern: '*', requestStage: 'Response', resourceType: 'Document' },
        { urlPattern: '*', requestStage: 'Response', resourceType: 'Other' },
      ],
    });
    const targets = await cmd('Target.getTargets');
    const page = targets.targetInfos.find((t) => t.type === 'page');
    const { sessionId } = await cmd('Target.attachToTarget', { targetId: page.targetId, flatten: true });
    await applyFingerprintToTab((_u, m, p) => cmd(m, p, sessionId), wsUrl, fp, profile);
    await cmd('Page.navigate', { url: `https://localhost:${port}/doc` }, sessionId);
    await new Promise((r) => setTimeout(r, 900));

    const domAudit = await cmd('Runtime.evaluate', {
      awaitPromise: true,
      returnByValue: true,
      expression: `(async () => {
        // 1. Runtime.enable side-channel probe via Error.prepareStackTrace + console.debug
        let trapHits = 0;
        const origPrepare = Error.prepareStackTrace;
        const probeErr = new Error('probe');
        Error.prepareStackTrace = () => { trapHits++; return ''; };
        console.debug(probeErr);
        Error.prepareStackTrace = origPrepare;

        let estimateTrapHits = 0;
        Error.prepareStackTrace = () => { estimateTrapHits++; return ''; };
        try {
          if (navigator.storage && navigator.storage.estimate) {
            await navigator.storage.estimate();
          }
        } finally {
          Error.prepareStackTrace = origPrepare;
        }
        let fontFaceTrapHits = 0;
        Error.prepareStackTrace = () => { fontFaceTrapHits++; return ''; };
        try {
          const f = new FontFace('TestR6', 'url("data:font/woff2;base64,invalid")');
          await f.load().catch(() => {});
        } finally {
          Error.prepareStackTrace = origPrepare;
        }

        // 2. Own properties on navigator & MediaQueryList & .prototype on getters
        const navOwn = Object.getOwnPropertyNames(navigator);
        const mqlOwn = Object.getOwnPropertyNames(window.matchMedia('(min-width: 1px)'));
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
          [BaseAudioContext.prototype, 'sampleRate'],
          [AudioContext.prototype, 'baseLatency'],
          [Document.prototype, 'fonts'],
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
        async function probeAsync(label, fn) {
          try { await fn(); } catch (e) {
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
          [BaseAudioContext.prototype, 'sampleRate'],
          [AudioContext.prototype, 'baseLatency'],
          [Document.prototype, 'fonts'],
        ]) {
          const g = Object.getOwnPropertyDescriptor(proto, key)?.get;
          if (g) probeCall(key, () => g.call({}));
        }
        let fontsGetErr = '', fontsCheckBadErr = '', rtcNoNewErr = '';
        try { Object.getOwnPropertyDescriptor(Document.prototype, 'fonts').get.call({}); } catch (e) { fontsGetErr = e.name; }
        try { document.fonts.check.call({}, '12px Arial'); } catch (e) { fontsCheckBadErr = e.name; }
        probeCall('document.fonts.check', () => document.fonts.check.call({}, '12px Arial'));
        if (typeof window.RTCPeerConnection === 'function') {
          try { window.RTCPeerConnection(); } catch (e) { rtcNoNewErr = e.name; }
          probeCall('RTCPeerConnection.noNew', () => window.RTCPeerConnection());
        }
        probeCall('navigator.getGamepads', () => Navigator.prototype.getGamepads.call({}));
        probeCall('window.matchMedia.badReceiver', () => window.matchMedia.call({}, '(min-width:1px)'));
        probeCall('window.matchMedia.noArgs', () => window.matchMedia());
        probeCall('CharacterData.data.set.null', () => Object.getOwnPropertyDescriptor(CharacterData.prototype, 'data').set.call(null, 'x'));
        probeCall('CanvasRenderingContext2D.font.set', () => Object.getOwnPropertyDescriptor(CanvasRenderingContext2D.prototype, 'font').set.call({}, '12px Arial'));
        probeCall('HTMLCanvasElement.toDataURL', () => HTMLCanvasElement.prototype.toDataURL.call({}));
        probeCall('CanvasRenderingContext2D.getImageData', () => CanvasRenderingContext2D.prototype.getImageData.call({}, 0, 0, 1, 1));
        probeCall('WebGLRenderingContext.getParameter', () => WebGLRenderingContext.prototype.getParameter.call({}, 0x1f00));
        probeCall('Element.getBoundingClientRect', () => Element.prototype.getBoundingClientRect.call({}));
        if (typeof StorageManager !== 'undefined' && StorageManager.prototype.estimate) {
          await probeAsync('StorageManager.estimate', () => StorageManager.prototype.estimate.call({}));
        }
        if (typeof OffscreenCanvas !== 'undefined' && OffscreenCanvas.prototype.convertToBlob) {
          await probeAsync('OffscreenCanvas.convertToBlob', () => OffscreenCanvas.prototype.convertToBlob.call({}));
        }
        if (typeof createImageBitmap === 'function') {
          await probeAsync('createImageBitmap.0args', () => createImageBitmap());
        }
        if (typeof CSSStyleSheet !== 'undefined' && CSSStyleSheet.prototype.replace) {
          await probeAsync('CSSStyleSheet.replace', () => CSSStyleSheet.prototype.replace.call({}, ''));
        }
        if (typeof MediaDevices !== 'undefined' && MediaDevices.prototype.enumerateDevices) {
          await probeAsync('MediaDevices.enumerateDevices', () => MediaDevices.prototype.enumerateDevices.call({}));
        }
        if (typeof GPUAdapter !== 'undefined' && GPUAdapter.prototype.requestDevice) {
          await probeAsync('GPUAdapter.requestDevice', () => GPUAdapter.prototype.requestDevice.call({}));
        }
        let docGehStack = '', docGehMsg = '';
        try { await NavigatorUAData.prototype.getHighEntropyValues.call({}, ['platform']); }
        catch (e) { docGehStack = String(e && e.stack || ''); docGehMsg = String(e && e.message || ''); }

        // 4. Cross-realm Function.prototype.toString across all UA/iframe/ctor/matchMedia/CSS-font-gate/network/toString hooks must stay [native code]
        const ifr = document.getElementById('samef');
        const fToStr = ifr.contentWindow.Function.prototype.toString;
        const textDesc = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent');
        const innerHtmlDesc = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
        const cssTextDesc = Object.getOwnPropertyDescriptor(CSSStyleDeclaration.prototype, 'cssText');
        const adoptedDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'adoptedStyleSheets');
        const docFontsDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'fonts');
        const imgSrcDesc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
        const toStrTargets = {
          ua: Object.getOwnPropertyDescriptor(Navigator.prototype, 'userAgent').get,
          platform: Object.getOwnPropertyDescriptor(Navigator.prototype, 'platform').get,
          brands: Object.getOwnPropertyDescriptor(NavigatorUAData.prototype, 'brands').get,
          geh: NavigatorUAData.prototype.getHighEntropyValues,
          toJSON: NavigatorUAData.prototype.toJSON,
          contentWindow: Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentWindow').get,
          contentDocument: Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentDocument').get,
          open: window.open,
          toDataURL: HTMLCanvasElement.prototype.toDataURL,
          toStringFn: Function.prototype.toString,
          dateCtor: Date,
          dateTimeFormatCtor: Intl.DateTimeFormat,
          fontFaceCtor: FontFace,
          matchMedia: window.matchMedia,
          subToString: fToStr,
          appendChild: Node.prototype.appendChild,
          insertBefore: Node.prototype.insertBefore,
          setAttribute: Element.prototype.setAttribute,
          insertRule: CSSStyleSheet.prototype.insertRule,
          replaceSync: CSSStyleSheet.prototype.replaceSync,
          createObjectURL: URL.createObjectURL,
          textContentGet: textDesc.get,
          textContentSet: textDesc.set,
          innerHTMLSet: innerHtmlDesc.set,
          setProperty: CSSStyleDeclaration.prototype.setProperty,
          cssTextSet: cssTextDesc.set,
          adoptedSet: adoptedDesc.set,
          docFontsGet: docFontsDesc.get,
          docFontsCheck: document.fonts.check,
          docFontsNext: document.fonts.values().next,
          fetch: window.fetch,
          xhrOpen: XMLHttpRequest.prototype.open,
          sendBeacon: Navigator.prototype.sendBeacon,
          imgSrcGet: imgSrcDesc.get,
          imgSrcSet: imgSrcDesc.set,
          enumerateDevices: MediaDevices.prototype.enumerateDevices,
          storageEstimate: StorageManager.prototype.estimate,
        };
        if (typeof window.RTCPeerConnection === 'function') {
          toStrTargets.rtcCtor = window.RTCPeerConnection;
        }
        if (typeof GPUDevice !== 'undefined') {
          const gda = Object.getOwnPropertyDescriptor(GPUDevice.prototype, 'adapterInfo');
          if (gda && gda.get) toStrTargets.gpuDeviceAdapterInfo = gda.get;
        }
        if (typeof GPUAdapter !== 'undefined' && GPUAdapter.prototype.requestDevice) {
          toStrTargets.gpuRequestDevice = GPUAdapter.prototype.requestDevice;
        }
        const localStrings = {};
        const foreignStrings = {};
        for (const [label, fn] of Object.entries(toStrTargets)) {
          localStrings[label] = Function.prototype.toString.call(fn);
          foreignStrings[label] = fToStr.call(fn);
        }

        // 5. Constructor, matchMedia, BaseAudioContext.sampleRate, queryLocalFonts, and cross-frame getBattery parity
        class SubDate extends Date {}
        const subDateInstance = new SubDate();
        class SubFontFace extends FontFace {}
        const subFontFaceInstance = new SubFontFace('TestFontSub', 'local("Arial")');
        let fontFaceNoNewErr = '';
        try { FontFace('TestFontNoNew', 'local("Arial")'); } catch (e) { fontFaceNoNewErr = e.name; }
        let charDataNullErr = '';
        try { Object.getOwnPropertyDescriptor(CharacterData.prototype, 'data').set.call(null, 'x'); } catch (e) { charDataNullErr = e.name; }
        let qlfBadErr = '';
        try { await queryLocalFonts.call({}); qlfBadErr = 'resolved'; } catch (e) { qlfBadErr = e.name; }
        const ctorContracts = {
          dateCtorMatch: Date.prototype.constructor === Date,
          dateInstanceof: (new Date()) instanceof Date,
          dateCallString: typeof Date() === 'string',
          dateSubclass: (subDateInstance instanceof Date) && (subDateInstance instanceof SubDate),
          dtfCtorMatch: Intl.DateTimeFormat.prototype.constructor === Intl.DateTimeFormat,
          dtfInstanceof: (new Intl.DateTimeFormat()) instanceof Intl.DateTimeFormat,
          fontFaceCtorMatch: FontFace.prototype.constructor === FontFace,
          fontFaceInstanceof: (new FontFace('TestFont', 'local("Arial")')) instanceof FontFace,
          fontFaceSubclass: (subFontFaceInstance instanceof FontFace) && (subFontFaceInstance instanceof SubFontFace),
          fontFaceNoNew: fontFaceNoNewErr === 'TypeError',
          charDataNullErr: charDataNullErr === 'TypeError',
          qlfBadErr: typeof queryLocalFonts !== 'function' || qlfBadErr === 'TypeError',
        };
        let mmBadErr = '', mmZeroErr = '';
        try { window.matchMedia.call({}, '(min-width:1px)'); } catch (e) { mmBadErr = e.name; }
        try { window.matchMedia(); } catch (e) { mmZeroErr = e.name; }
        const matchMediaContracts = {
          nullReceiverMatches: window.matchMedia.call(null, '(min-width:1px)').matches,
          badReceiverErr: mmBadErr,
          zeroArgsErr: mmZeroErr,
        };
        const audioCtx = new AudioContext();
        const offCtx = new OfflineAudioContext(1, 22050, 22050);
        let rateErr = '', latErr = '';
        try { Object.getOwnPropertyDescriptor(BaseAudioContext.prototype, 'sampleRate').get.call({}); } catch (e) { rateErr = e.name; }
        try { Object.getOwnPropertyDescriptor(AudioContext.prototype, 'baseLatency').get.call({}); } catch (e) { latErr = e.name; }
        const audioContracts = {
          baseOwnsRate: !!Object.getOwnPropertyDescriptor(BaseAudioContext.prototype, 'sampleRate'),
          audioOwnsRate: !!Object.getOwnPropertyDescriptor(AudioContext.prototype, 'sampleRate'),
          liveSampleRate: audioCtx.sampleRate,
          offlineSampleRate: offCtx.sampleRate,
          badRateErr: rateErr,
          badLatErr: latErr,
        };
        await audioCtx.close().catch(() => {});
        let batCrossErr = '', batInvalidErr = '';
        try { await navigator.getBattery.call(ifr.contentWindow.navigator); batCrossErr = 'resolved'; } catch (e) { batCrossErr = e.name; }
        try { await navigator.getBattery.call({}); batInvalidErr = 'resolved'; } catch (e) { batInvalidErr = e.name; }

        let webgpuParity = { hasAdapter: false };
        if (navigator.gpu && typeof navigator.gpu.requestAdapter === 'function') {
          try {
            const ad1 = await navigator.gpu.requestAdapter();
            if (ad1) {
              const pickGpuInfo = (info) => info ? {
                vendor: info.vendor,
                architecture: info.architecture,
                device: info.device,
                description: info.description,
              } : null;
              const subGpu = ifr.contentWindow.navigator.gpu;
              const adCross = subGpu ? await navigator.gpu.requestAdapter.call(subGpu) : null;
              const adDirectSub = subGpu ? await subGpu.requestAdapter() : null;
              const dev = typeof ad1.requestDevice === 'function' ? await ad1.requestDevice().catch(() => null) : null;
              const devCross = adCross && typeof adCross.requestDevice === 'function' ? await adCross.requestDevice().catch(() => null) : null;
              webgpuParity = {
                hasAdapter: true,
                adInfo: pickGpuInfo(ad1.info),
                adCrossInfo: pickGpuInfo(adCross && adCross.info),
                adDirectSubInfo: pickGpuInfo(adDirectSub && adDirectSub.info),
                devAdapterInfo: dev ? pickGpuInfo(dev.adapterInfo) : null,
                devCrossAdapterInfo: devCross ? pickGpuInfo(devCross.adapterInfo) : null,
              };
            }
          } catch (_) {}
        }

        const waitMsg = (kind) => new Promise((resolve) => {
          const timer = setTimeout(() => resolve({ timeout: true, kind }), 1500);
          const handler = (e) => {
            if (e.data && e.data.kind === kind) {
              clearTimeout(timer);
              window.removeEventListener('message', handler);
              resolve(e.data);
            }
          };
          window.addEventListener('message', handler);
        });
        const hostDiv = document.createElement('div');
        const pInnerSbox = waitMsg('r6-inner-sbox');
        hostDiv.innerHTML = '<iframe sandbox="allow-scripts" srcdoc="<script>parent.postMessage({kind:\\x27r6-inner-sbox\\x27,plat:navigator.platform,aw:screen.availWidth,tz:Intl.DateTimeFormat().resolvedOptions().timeZone},\\x27*\\x27);<\\/script>"></iframe>';
        document.body.appendChild(hostDiv);
        const innerHtmlSbox = await pInnerSbox;
        const innerHtmlRoundTripHasBridge = hostDiv.innerHTML.includes('sboxNative') || hostDiv.innerHTML.includes('setSboxNative');

        const pSetAttrNsSbox = waitMsg('r6-ns-sbox');
        const fNs = document.createElement('iframe');
        fNs.sandbox = 'allow-scripts';
        fNs.setAttributeNS(null, 'srcdoc', '<script>parent.postMessage({kind:\\x27r6-ns-sbox\\x27,plat:navigator.platform,aw:screen.availWidth,tz:Intl.DateTimeFormat().resolvedOptions().timeZone},\\x27*\\x27);<' + '/script>');
        document.body.appendChild(fNs);
        const setAttrNsSbox = await pSetAttrNsSbox;

        const shHost = document.createElement('div');
        const sh = shHost.attachShadow({ mode: 'open' });
        document.body.appendChild(shHost);
        sh.innerHTML = '<style>@font-face{font-family:"LeakShadowFont";src:local("PingFang SC");}</style><span>x</span>';
        const shadowCssText = sh.querySelector('style')?.sheet?.cssRules?.[0]?.cssText || '';

        let toLocaleNullErr = '', toLocaleBadErr = '';
        try { new Date().toLocaleString('en-US', null); } catch (e) { toLocaleNullErr = e.name; }
        try { new Date().toLocaleString('en-US', 'bad'); } catch (e) { toLocaleBadErr = e.name; }

        const plainAsyncProtos = {
          queryLocalFonts: typeof window.queryLocalFonts !== 'function' || Object.getPrototypeOf(window.queryLocalFonts) === Function.prototype,
          getLayoutMap: typeof Keyboard === 'undefined' || !Keyboard.prototype.getLayoutMap || Object.getPrototypeOf(Keyboard.prototype.getLayoutMap) === Function.prototype,
        };

        const [sboxRes, staticSboxRes, workerRes] = await Promise.all([window.__sboxMsg, window.__staticSboxMsg, window.__workerAudit]);
        return {
          trapHits,
          estimateTrapHits,
          fontFaceTrapHits,
          navOwn,
          mqlOwn,
          getterProtoLeaks,
          stackLeaks,
          docGehStack,
          docGehMsg,
          fontsGetErr,
          fontsCheckBadErr,
          rtcNoNewErr,
          localStrings,
          foreignStrings,
          webgpuParity,
          mainScreen: { availWidth: screen.availWidth, dpr: window.devicePixelRatio },
          ctorContracts,
          matchMediaContracts,
          audioContracts,
          batteryContracts: { batCrossErr, batInvalidErr },
          innerHtmlSbox,
          innerHtmlRoundTripHasBridge,
          setAttrNsSbox,
          shadowCssText,
          toLocaleNullErr,
          toLocaleBadErr,
          plainAsyncProtos,
          sboxRes,
          staticSboxRes,
          workerRes,
          brands: navigator.userAgentData?.brands,
        };
      })()
//# sourceURL=https://localhost/audit.js`,
    }, sessionId);

    const val = domAudit.result?.value;
    assert.ok(val, 'live DOM audit must return result');
    assert.strictEqual(val.trapHits, 0, 'Runtime.enable Error.prepareStackTrace trap must remain 0');
    assert.strictEqual(val.estimateTrapHits, 0, 'navigator.storage.estimate() Error.prepareStackTrace trap must remain 0');
    assert.strictEqual(val.fontFaceTrapHits, 0, 'FontFace.prototype.load() Error.prepareStackTrace trap must remain 0');
    assert.deepStrictEqual(val.navOwn, [], 'navigator must have zero own property names');
    assert.deepStrictEqual(val.mqlOwn, [], 'MediaQueryList must have zero own property names');
    assert.deepStrictEqual(val.getterProtoLeaks, [], 'patched getters must not expose .prototype');
    assert.deepStrictEqual(val.stackLeaks, [], `Illegal invocation stacks must not leak internal wrapper/<anonymous> frames: ${JSON.stringify(val.stackLeaks)}`);
    const docGehFrames = String(val.docGehStack || '').split('\n').slice(1).join('\n');
    assert.strictEqual(/getHighEntropyValues|<anonymous>|stripStackFrame|nativeLike/i.test(docGehFrames), false, `doc getHighEntropyValues stack leaked: ${val.docGehStack}`);
    assert.strictEqual(val.docGehMsg, "Failed to execute 'getHighEntropyValues' on 'NavigatorUAData': Illegal invocation");
    assert.strictEqual(val.fontsGetErr, 'TypeError', 'Document.prototype.fonts getter on {} must throw TypeError');
    assert.strictEqual(val.fontsCheckBadErr, 'TypeError', 'document.fonts.check.call({}) must throw TypeError Illegal invocation');
    if (val.rtcNoNewErr) assert.strictEqual(val.rtcNoNewErr, 'TypeError', 'RTCPeerConnection() without new must throw TypeError');
    assert.strictEqual(val.toLocaleNullErr, 'TypeError', 'Date.prototype.toLocaleString(locale, null) must throw TypeError');
    assert.strictEqual(val.toLocaleBadErr, '', 'Date.prototype.toLocaleString(locale, "bad") must not throw');
    assert.strictEqual(val.plainAsyncProtos.queryLocalFonts, true, 'queryLocalFonts wrapper must preserve Function.prototype');
    assert.strictEqual(val.plainAsyncProtos.getLayoutMap, true, 'Keyboard.prototype.getLayoutMap wrapper must preserve Function.prototype');
    assert.strictEqual(val.staticSboxRes?.plat, 'Win32', `static HTML srcdoc iframe platform must be spoofed, got ${JSON.stringify(val.staticSboxRes)}`);
    assert.strictEqual(val.staticSboxRes?.tz, 'America/New_York', 'static HTML srcdoc iframe timezone must be spoofed');
    assert.strictEqual(val.staticSboxRes?.aw, val.mainScreen.availWidth, 'static HTML srcdoc screen.availWidth must match main window');
    assert.strictEqual(val.staticSboxRes?.compat, 'CSS1Compat', 'static HTML srcdoc DOCTYPE standards mode must be preserved');
    assert.strictEqual(val.innerHtmlSbox?.plat, 'Win32', 'innerHTML srcdoc iframe platform must be spoofed');
    assert.strictEqual(val.innerHtmlSbox?.tz, 'America/New_York', 'innerHTML srcdoc iframe timezone must be spoofed');
    assert.strictEqual(val.innerHtmlRoundTripHasBridge, false, 'Element.prototype.innerHTML round-trip must hide injected sbox bootstrap');
    assert.strictEqual(val.setAttrNsSbox?.plat, 'Win32', 'setAttributeNS srcdoc iframe platform must be spoofed');
    assert.strictEqual(val.setAttrNsSbox?.tz, 'America/New_York', 'setAttributeNS srcdoc iframe timezone must be spoofed');
    assert.strictEqual(/PingFang\s*SC/i.test(val.shadowCssText || ''), false, `ShadowRoot.innerHTML must sanitize local("PingFang SC"), got: ${val.shadowCssText}`);
    for (const [label, str] of Object.entries(val.foreignStrings)) {
      assert.match(str, /\[native code\]/, `cross-realm Function.prototype.toString for ${label} must stay [native code], got: ${str}`);
      assert.strictEqual(/^function\s*\(\)/.test(str), false, `cross-realm Function.prototype.toString for ${label} lost its function name: ${str}`);
      assert.strictEqual(str, val.localStrings[label], `cross-realm Function.prototype.toString for ${label} must match same-realm output (${val.localStrings[label]} vs ${str})`);
    }
    assert.ok(val.webgpuParity && val.webgpuParity.hasAdapter, 'WebGPU adapter must be available under --enable-unsafe-webgpu to test WebGPU parity');
    assert.ok(val.webgpuParity.adInfo && val.webgpuParity.adInfo.vendor, 'primary WebGPU adapter info must be populated');
    assert.deepStrictEqual(val.webgpuParity.adCrossInfo, val.webgpuParity.adInfo, 'cross-realm requestAdapter.call(subWin.navigator.gpu) must keep persona GPU adapter info');
    assert.deepStrictEqual(val.webgpuParity.adDirectSubInfo, val.webgpuParity.adInfo, 'direct subframe navigator.gpu.requestAdapter() must keep persona GPU adapter info');
    if (val.webgpuParity.devAdapterInfo) {
      assert.deepStrictEqual(val.webgpuParity.devAdapterInfo, val.webgpuParity.adInfo, 'GPUDevice.adapterInfo must match spoofed GPUAdapter.info');
      assert.deepStrictEqual(val.webgpuParity.devCrossAdapterInfo, val.webgpuParity.adInfo, 'cross-realm GPUDevice.adapterInfo must match spoofed GPUAdapter.info');
    }
    for (const [label, ok] of Object.entries(val.ctorContracts)) {
      assert.strictEqual(ok, true, `constructor contract ${label} failed`);
    }
    assert.strictEqual(val.matchMediaContracts.nullReceiverMatches, true, 'matchMedia.call(null) must work natively');
    assert.strictEqual(val.matchMediaContracts.badReceiverErr, 'TypeError', 'matchMedia.call({}) must throw TypeError');
    assert.strictEqual(val.matchMediaContracts.zeroArgsErr, 'TypeError', 'matchMedia() must throw TypeError');
    assert.strictEqual(val.audioContracts.baseOwnsRate, true, 'BaseAudioContext.prototype must own sampleRate');
    assert.strictEqual(val.audioContracts.audioOwnsRate, false, 'AudioContext.prototype must not own sampleRate');
    assert.strictEqual(val.audioContracts.liveSampleRate, 48000, 'Windows AudioContext.sampleRate must be 48000');
    assert.strictEqual(val.audioContracts.offlineSampleRate, 22050, 'OfflineAudioContext.sampleRate must keep requested rate');
    assert.strictEqual(val.audioContracts.badRateErr, 'TypeError', 'BaseAudioContext.sampleRate getter on {} must throw TypeError');
    assert.strictEqual(val.audioContracts.badLatErr, 'TypeError', 'AudioContext.baseLatency getter on {} must throw TypeError');
    assert.strictEqual(val.batteryContracts.batCrossErr, 'NotAllowedError', 'cross-frame navigator.getBattery must honor blocked policy');
    assert.strictEqual(val.batteryContracts.batInvalidErr, 'TypeError', 'navigator.getBattery.call({}) must reject with native TypeError');
    assert.match(val.sboxRes.ua, /\[native code\]/, 'sandboxed srcdoc userAgent getter must stay [native code]');
    assert.strictEqual(val.sboxRes.platValue, 'Win32', 'sandboxed srcdoc navigator.platform must be spoofed to Win32');
    assert.match(val.sboxRes.plat, /\[native code\]/, 'sandboxed srcdoc platform getter must stay [native code]');
    assert.strictEqual(val.sboxRes.platName, 'get platform', 'sandboxed srcdoc platform getter name must match native accessor');
    assert.strictEqual(val.sboxRes.platErr, 'TypeError', 'sandboxed srcdoc platform getter on {} must throw TypeError');
    assert.strictEqual(/<anonymous>|stripStack|makeSboxGetter|sboxBootstrap/i.test(val.sboxRes.platStack || ''), false, `sandboxed srcdoc platform stack leaked: ${val.sboxRes.platStack}`);
    assert.strictEqual(val.sboxRes.availW, val.mainScreen.availWidth, 'sandboxed srcdoc screen.availWidth must match main window');
    assert.strictEqual(val.sboxRes.dpr, val.mainScreen.dpr, 'sandboxed srcdoc devicePixelRatio must match main window');
    assert.strictEqual(val.sboxRes.dtfCtorMatch, true, 'sandboxed srcdoc Intl.DateTimeFormat.prototype.constructor must equal Intl.DateTimeFormat');
    assert.strictEqual(val.sboxRes.tzObjErr, 'TypeError', 'sandboxed srcdoc Date.prototype.getTimezoneOffset.call({}) must throw TypeError');
    assert.strictEqual(val.sboxRes.tzNaN, true, 'sandboxed srcdoc Invalid Date.getTimezoneOffset() must return NaN');
    assert.ok(val.workerRes && !val.workerRes.workerErr, 'live worker must execute cleanly');
    assert.deepStrictEqual(val.workerRes.stackLeaks, [], `worker illegal invocation stacks must stay clean: ${JSON.stringify(val.workerRes.stackLeaks)}`);
    assert.strictEqual(val.workerRes.platform, 'Win32');
    assert.strictEqual(val.workerRes.offForeignWidth, val.workerRes.offBaselineWidth, 'worker OffscreenCanvas measureText must sanitize foreign fonts to monospace fallback');
    assert.strictEqual(responsePausedUrls.some((e) => e.url.endsWith('/app.js')), false, 'normal <script src="/app.js"> must not pause at Response stage');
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
    console.log('PASS Live Chromium HTTP/2 wire order + DOM/Worker/srcdoc/Fetch anti-bot parity');
  } finally {
    try { proc?.kill(); } catch (_) {}
    try { srv?.closeAllConnections?.(); srv?.close(); } catch (_) {}
    const t = setTimeout(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {} }, 200);
    t.unref?.();
  }
}

async function testIosAndBlockedWebrtcCrossRealm() {
  const browser = chooseChromiumBinary();
  const srv = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end('<!doctype html><html><body>ok</body></html>');
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const persona = buildPersona('ios-webrtc-reg', { os: 'iOS', webrtc: 'disabled' });
  const session = await launchPersonaBrowser(browser, persona);
  try {
    const page = await openPage(session.port, `http://127.0.0.1:${srv.address().port}/`);
    let ready = false;
    for (let i = 0; i < 40; i += 1) {
      if (await evaluate(page, 'document.readyState === "complete"', 4000).catch(() => false)) {
        ready = true;
        break;
      }
      await delay(80);
    }
    assert.ok(ready, 'iOS regression page must finish loading');
    const out = await evaluate(page, `(async () => {
      const ifr = document.createElement('iframe');
      document.body.appendChild(ifr);
      const fToStr = ifr.contentWindow.Function.prototype.toString;
      const fGetOwnDesc = ifr.contentWindow.Object.getOwnPropertyDescriptor;
      const chromeDescHidden = Object.getOwnPropertyDescriptor(Window.prototype, 'chrome') === undefined;
      const chromeDesc = fGetOwnDesc(Window.prototype, 'chrome');
      const subChromeDesc = fGetOwnDesc(ifr.contentWindow.Window.prototype, 'chrome');
      let gestureNoNewErr = '';
      try { window.GestureEvent('gesturestart'); } catch (e) { gestureNoNewErr = e.name; }
      let rtcNewErr = '';
      try { new window.RTCPeerConnection(); } catch (e) { rtcNewErr = e.name; }
      let rtcNoNewErr = '', rtcNoNewStack = '';
      try { window.RTCPeerConnection(); } catch (e) { rtcNoNewErr = e.name; rtcNoNewStack = String(e && e.stack || ''); }
      let rtcProtoOfferErr = '';
      try { await window.RTCPeerConnection.prototype.createOffer.call({}); } catch (e) { rtcProtoOfferErr = e.name; }
      return {
        chromeValue: window.chrome,
        subChromeValue: ifr.contentWindow.chrome,
        chromeInWindow: 'chrome' in window,
        windowOwnChrome: Object.getOwnPropertyNames(window).includes('chrome'),
        reflectOwnKeysChrome: Reflect.ownKeys(window).includes('chrome'),
        subHasOwnChrome: ifr.contentWindow.Object.hasOwn(window, 'chrome'),
        chromeDescHidden,
        chromeGetStr: chromeDesc?.get ? fToStr.call(chromeDesc.get) : '',
        subChromeGetStr: subChromeDesc?.get ? Function.prototype.toString.call(subChromeDesc.get) : '',
        gestureStr: fToStr.call(window.GestureEvent),
        gestureCtorMatch: window.GestureEvent?.prototype?.constructor === window.GestureEvent,
        gestureInstanceof: (new window.GestureEvent('gesturestart')) instanceof window.GestureEvent,
        gestureNoNewErr,
        rtcStr: fToStr.call(window.RTCPeerConnection),
        rtcNewErr,
        rtcNoNewErr,
        rtcNoNewStack,
        rtcProtoOfferErr,
      };
    })()
//# sourceURL=https://localhost/ios-audit.js`);
    assert.strictEqual(out.chromeValue, undefined, 'iOS window.chrome must be undefined');
    assert.strictEqual(out.subChromeValue, undefined, 'iOS subframe chrome must be undefined');
    assert.strictEqual(out.chromeInWindow, false, 'iOS "chrome" in window must be false');
    assert.strictEqual(out.windowOwnChrome, false, 'iOS window own property names must not include chrome');
    assert.strictEqual(out.reflectOwnKeysChrome, false, 'iOS Reflect.ownKeys(window) must not include chrome');
    assert.strictEqual(out.subHasOwnChrome, false, 'iOS cross-realm Object.hasOwn(window, "chrome") must be false');
    assert.strictEqual(out.chromeDescHidden, true, 'iOS Window.prototype.chrome descriptor must stay concealed via Object.getOwnPropertyDescriptor');
    if (out.chromeGetStr) assert.match(out.chromeGetStr, /\[native code\]/, `iOS Window.prototype.chrome getter leaked: ${out.chromeGetStr}`);
    if (out.subChromeGetStr) assert.match(out.subChromeGetStr, /\[native code\]/, `iOS subWindow.Window.prototype.chrome getter leaked: ${out.subChromeGetStr}`);
    assert.match(out.gestureStr, /\[native code\]/, `iOS GestureEvent constructor leaked: ${out.gestureStr}`);
    assert.strictEqual(out.gestureCtorMatch, true, 'GestureEvent.prototype.constructor must equal GestureEvent');
    assert.strictEqual(out.gestureInstanceof, true, 'new GestureEvent() must satisfy instanceof');
    assert.strictEqual(out.gestureNoNewErr, 'TypeError', 'GestureEvent() without new must throw TypeError');
    assert.match(out.rtcStr, /\[native code\]/, `disabled RTCPeerConnection constructor leaked: ${out.rtcStr}`);
    assert.strictEqual(out.rtcNewErr, 'NotAllowedError', 'disabled new RTCPeerConnection() must throw NotAllowedError');
    assert.strictEqual(out.rtcNoNewErr, 'TypeError', 'disabled RTCPeerConnection() without new must throw TypeError');
    assert.strictEqual(/<anonymous>|PatchedDisabledRTC|nativeLike/i.test(out.rtcNoNewStack || ''), false, `disabled RTCPeerConnection() stack leaked: ${out.rtcNoNewStack}`);
    assert.strictEqual(out.rtcProtoOfferErr, 'TypeError', 'disabled RTCPeerConnection.prototype.createOffer.call({}) must reject with TypeError');
    console.log('PASS iOS chrome getter/GestureEvent + blocked RTCPeerConnection cross-realm parity');
  } finally {
    await session.close().catch(() => {});
    await new Promise((resolve) => srv.close(resolve));
  }
}

async function testBlockedReceiversAndCharsetFallback() {
  // 1. Unsupported charset label must fall back to UTF-8 instead of aborting CSS font sanitization
  const { createCssFontResponseRewriter } = require('../css-font-response-rewrite');
  const rewriter = createCssFontResponseRewriter({ personaFonts: ['Arial'], blockedFont: 'ObBlockedPlaceholder' });
  const cdpCalls = [];
  const html = '<style>@font-face { font-family: "X"; src: local("PingFang SC"); }</style>';
  await rewriter.handleEvent({
    sessionId: 's-charset',
    method: 'Fetch.requestPaused',
    params: {
      requestId: 'req-charset-1',
      resourceType: 'Document',
      responseStatusCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=bogus-invalid-charset' }],
      request: { url: 'https://example.com/', method: 'GET' },
    },
  }, {
    async command(method, params) {
      cdpCalls.push({ method, params });
      if (method === 'Fetch.getResponseBody') {
        return { body: Buffer.from(html, 'utf8').toString('base64'), base64Encoded: true };
      }
      return {};
    },
  });
  const fulfill = cdpCalls.find((c) => c.method === 'Fetch.fulfillRequest');
  assert.ok(fulfill, 'invalid charset response must fall back to UTF-8 and still fulfill');
  const decoded = Buffer.from(fulfill.params.body, 'base64').toString('utf8');
  assert.ok(decoded.includes('ObBlockedPlaceholder') && !decoded.includes('PingFang SC'), `expected foreign font sanitized, got: ${decoded}`);

  // 1b. Static iframe srcdoc injection must reuse CSP nonce and update restrictive CSP sha256 when nonce is absent
  const cspRewriter = createCssFontResponseRewriter({
    enabled: true,
    fontsEnabled: false,
    sandboxConfig: { platform: 'Win32', hardwareConcurrency: 8, userAgent: 'UA' },
  });
  const cspHtml = '<!doctype html><html><body><iframe sandbox="allow-scripts" srcdoc="<!doctype html><script>1</script>"></iframe></body></html>';
  for (const [label, headerCsp] of [
    ['nonce', "script-src 'nonce-r6nonce' 'strict-dynamic'"],
    ['hash', "default-src 'self'; script-src 'sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU='"],
  ]) {
    const calls = [];
    await cspRewriter.handleEvent({
      sessionId: `s-${label}`,
      method: 'Fetch.requestPaused',
      params: {
        requestId: `req-${label}`,
        resourceType: 'Document',
        responseStatusCode: 200,
        responseHeaders: [
          { name: 'Content-Type', value: 'text/html' },
          { name: 'Content-Security-Policy', value: headerCsp },
        ],
        request: { url: 'https://example.com/', method: 'GET' },
      },
    }, {
      async command(method, params) {
        calls.push({ method, params });
        if (method === 'Fetch.getResponseBody') {
          return { body: Buffer.from(cspHtml, 'utf8').toString('base64'), base64Encoded: true };
        }
        return {};
      },
    });
    const outFulfill = calls.find((c) => c.method === 'Fetch.fulfillRequest');
    assert.ok(outFulfill, `${label} CSP srcdoc response must fulfill`);
    const bodyOut = Buffer.from(outFulfill.params.body, 'base64').toString('utf8');
    assert.ok(bodyOut.includes('sboxNative'), `${label} CSP srcdoc must inject sandbox bootstrap`);
    const outCsp = outFulfill.params.responseHeaders.find((h) => h.name.toLowerCase() === 'content-security-policy')?.value || '';
    if (label === 'nonce') {
      assert.ok(bodyOut.includes('nonce=&quot;r6nonce&quot;') || bodyOut.includes('nonce="r6nonce"'), 'nonce CSP must attach script nonce to srcdoc bootstrap');
      assert.strictEqual(outCsp, headerCsp, 'nonce CSP header should stay unchanged');
    } else {
      assert.notStrictEqual(outCsp, headerCsp, 'hash CSP header must append sha256 digest of injected srcdoc script');
    }
  }

  // 2. Live Chromium receiver checks for blocked canvas, cross-frame MediaDevices, and speech structuredClone
  const browser = chooseChromiumBinary();
  const srv = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end('<!doctype html><html><body>ok</body></html>');
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const profile = sanitizeProfile({
    id: 'blocked-recv-reg',
    name: 'blocked-recv-reg',
    os: 'Windows',
    privacy: {
      canvas: 'blocked',
      media: 'blocked',
      mediaDevices: 'noise',
      speech: 'noise',
    },
  });
  const fp = buildFingerprint(profile, { kernelVersion: browser.version });
  const session = await launchPersonaBrowser(browser, { profile, fingerprint: fp });
  try {
    const page = await openPage(session.port, `http://127.0.0.1:${srv.address().port}/`);
    let ready = false;
    for (let i = 0; i < 40; i += 1) {
      if (await evaluate(page, 'document.readyState === "complete"', 4000).catch(() => false)) {
        ready = true;
        break;
      }
      await delay(80);
    }
    assert.ok(ready, 'blocked-recv regression page must finish loading');
    const out = await evaluate(page, `(async () => {
      const ifr = document.createElement('iframe');
      document.body.appendChild(ifr);
      const tryErr = (fn) => { try { fn(); return 'ok'; } catch (e) { return e.name; } };
      const tryAsyncErr = async (fn) => { try { await fn(); return 'ok'; } catch (e) { return e.name; } };
      const cv = document.createElement('canvas');
      const oc = new OffscreenCanvas(10, 10);
      // Allow speech voices timer to arm voicesExposed if needed, then verify structuredClone receiver guard
      await new Promise((r) => setTimeout(r, 1100));
      const voices = typeof speechSynthesis !== 'undefined' ? speechSynthesis.getVoices() : [];
      const scBad = voices.length ? tryErr(() => structuredClone.call({}, voices[0])) : tryErr(() => structuredClone.call({}, 1));
      const crossDevices = await navigator.mediaDevices.enumerateDevices.call(ifr.contentWindow.navigator.mediaDevices).catch((e) => ({ err: e.name }));
      return {
        toDataReal: tryErr(() => cv.toDataURL()),
        toDataBad: tryErr(() => HTMLCanvasElement.prototype.toDataURL.call({})),
        ctx2dBad: tryErr(() => CanvasRenderingContext2D.prototype.getImageData.call({}, 0, 0, 1, 1)),
        off2dBad: tryErr(() => OffscreenCanvasRenderingContext2D.prototype.getImageData.call({}, 0, 0, 1, 1)),
        offBlobReal: await tryAsyncErr(() => oc.convertToBlob()),
        offBlobBad: await tryAsyncErr(() => OffscreenCanvas.prototype.convertToBlob.call({})),
        gumCross: await tryAsyncErr(() => navigator.mediaDevices.getUserMedia.call(ifr.contentWindow.navigator.mediaDevices, { audio: true })),
        gumBad: await tryAsyncErr(() => navigator.mediaDevices.getUserMedia.call({}, { audio: true })),
        enumBad: await tryAsyncErr(() => navigator.mediaDevices.enumerateDevices.call({})),
        crossDevices,
        scBad,
      };
    })()`);
    assert.strictEqual(out.toDataReal, 'SecurityError', 'blocked real canvas.toDataURL must throw SecurityError');
    assert.strictEqual(out.toDataBad, 'TypeError', 'HTMLCanvasElement.prototype.toDataURL.call({}) must throw TypeError');
    assert.strictEqual(out.ctx2dBad, 'TypeError', 'CanvasRenderingContext2D.prototype.getImageData.call({}) must throw TypeError');
    assert.strictEqual(out.off2dBad, 'TypeError', 'OffscreenCanvasRenderingContext2D.prototype.getImageData.call({}) must throw TypeError');
    assert.strictEqual(out.offBlobReal, 'SecurityError', 'blocked OffscreenCanvas.convertToBlob must reject with SecurityError');
    assert.strictEqual(out.offBlobBad, 'TypeError', 'OffscreenCanvas.prototype.convertToBlob.call({}) must reject with TypeError');
    assert.strictEqual(out.gumCross, 'NotAllowedError', 'cross-frame getUserMedia must honor blockCapture');
    assert.strictEqual(out.gumBad, 'TypeError', 'MediaDevices.getUserMedia.call({}) must reject with TypeError');
    assert.strictEqual(out.enumBad, 'TypeError', 'MediaDevices.enumerateDevices.call({}) must reject with TypeError');
    assert.strictEqual(Array.isArray(out.crossDevices), true, 'cross-frame enumerateDevices must resolve with persona array');
    assert.strictEqual(out.crossDevices.some((d) => /Realtek|Logitech|USB Camera/i.test(String(d.label || ''))), false, 'cross-frame enumerateDevices must never leak host device labels');
    assert.strictEqual(out.scBad, 'TypeError', 'structuredClone.call({}) with mock voice must throw TypeError Illegal invocation');
    console.log('PASS CssFontResponseRewriter charset fallback + blocked canvas/MediaDevices/structuredClone receiver parity');
  } finally {
    await session.close().catch(() => {});
    await new Promise((resolve) => srv.close(resolve));
  }
}

async function testRound7HtmlSinksWebglGpuAndBluetooth() {
  // 1. Pure-Node: iOS custom UA containing Chrome/ must never enable Client Hints
  const weirdIosProfile = sanitizeProfile({
    id: 'r7-ios-ch',
    name: 'r7-ios-ch',
    os: 'iOS',
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Chrome/158.0.0.0 Safari/604.1',
  });
  const weirdIosFp = buildFingerprint(weirdIosProfile, { kernelVersion: '158.0.8127.36' });
  const iosRewriter = new RequestHeaderRewriter({ profile: weirdIosProfile, fingerprint: weirdIosFp });
  assert.strictEqual(iosRewriter.supportsClientHints, false, 'iOS persona must never set supportsClientHints');

  // 2. Pure-Node VM: cross-frame Bluetooth receiver & WebGPU isFallbackAdapter
  const makeBtRealm = () => {
    const scope = { console, URL, DOMException, Promise, Event: class Event { constructor(t) { this.type = t; } } };
    scope.window = scope;
    scope.globalThis = scope;
    scope.self = scope;
    scope.Window = function Window() {};
    scope.Window.prototype = {};
    scope.Navigator = function Navigator() {};
    scope.Navigator.prototype = {};
    scope.navigator = Object.create(scope.Navigator.prototype);
    scope.Screen = function Screen() {};
    scope.Screen.prototype = {};
    scope.screen = Object.create(scope.Screen.prototype);
    scope.document = { documentElement: null, readyState: 'loading', createElement: () => ({}), querySelectorAll: () => [], addEventListener: () => {} };
    scope.Document = function Document() {};
    scope.Document.prototype = Object.getPrototypeOf(scope.document);
    vm.createContext(scope);
    vm.runInContext(`
      class Bluetooth {
        getAvailability() { return Promise.resolve(true); }
        requestDevice() { return Promise.resolve({ name: 'host-bt' }); }
      }
      globalThis.Bluetooth = Bluetooth;
      const bt = new Bluetooth();
      Object.defineProperty(Navigator.prototype, 'bluetooth', { configurable: true, get() { return bt; } });
    `, scope);
    return scope;
  };
  const btParent = makeBtRealm();
  const btChild = makeBtRealm();
  const btProfile = sanitizeProfile({
    id: 'r7-bt',
    name: 'r7-bt',
    os: 'Windows',
    privacy: { fingerprint: { bluetooth: 'blocked', webgpu: 'webgl' } },
  });
  const btFp = buildFingerprint(btProfile, { kernelVersion: '158.0.8127.36' });
  btFp.webgpu = { mode: 'webgl', gpu: { vendor: 'intel', architecture: 'gen-12', device: '0x4680', description: 'Intel(R) UHD Graphics' } };
  btParent.evalChildFrame = (fn) => fn(btChild);
  btParent.HTMLIFrameElement = function HTMLIFrameElement() {};
  btParent.HTMLIFrameElement.prototype = { get contentWindow() { return btChild; } };
  // Install GPU/GPUAdapter/GPUAdapterInfo mock into btParent
  vm.runInContext(`
    const adapterBrand = new WeakSet();
    const infoBrand = new WeakSet();
    class GPUAdapterInfo {
      get vendor() { if (!infoBrand.has(this)) throw new TypeError('Illegal invocation'); return 'google'; }
      get architecture() { if (!infoBrand.has(this)) throw new TypeError('Illegal invocation'); return 'swiftshader'; }
      get device() { if (!infoBrand.has(this)) throw new TypeError('Illegal invocation'); return ''; }
      get description() { if (!infoBrand.has(this)) throw new TypeError('Illegal invocation'); return 'SwiftShader'; }
      get isFallbackAdapter() { if (!infoBrand.has(this)) throw new TypeError('Illegal invocation'); return true; }
    }
    const fakeInfo = Object.create(GPUAdapterInfo.prototype);
    infoBrand.add(fakeInfo);
    class GPUAdapter {
      get info() { if (!adapterBrand.has(this)) throw new TypeError('Illegal invocation'); return fakeInfo; }
      get features() { return new Set(); }
      get limits() { return {}; }
      get isFallbackAdapter() { if (!adapterBrand.has(this)) throw new TypeError('Illegal invocation'); return true; }
    }
    const fakeAdapter = Object.create(GPUAdapter.prototype);
    adapterBrand.add(fakeAdapter);
    class GPU { requestAdapter() { return Promise.resolve(fakeAdapter); } }
    Object.defineProperty(Navigator.prototype, 'gpu', { configurable: true, value: new GPU() });
  `, btParent);
  vm.runInContext(buildInjectionScript(btFp), btParent);
  // Trigger patchSubWindow via HTMLIFrameElement.contentWindow getter
  vm.runInContext('new HTMLIFrameElement().contentWindow', btParent);
  assert.strictEqual(
    await btParent.evalChildFrame((child) => btParent.navigator.bluetooth.getAvailability.call(child.navigator.bluetooth)),
    false,
    'cross-frame Bluetooth.getAvailability.call(subWin.navigator.bluetooth) must resolve false'
  );
  assert.strictEqual(
    await btParent.evalChildFrame((child) => child.navigator.bluetooth.getAvailability()),
    false,
    'subWin.navigator.bluetooth.getAvailability() must resolve false'
  );
  const gpuAdapterRes = await vm.runInContext(`(async () => {
    const adapter = await navigator.gpu.requestAdapter();
    let badFallback = false;
    try { Object.getOwnPropertyDescriptor(GPUAdapter.prototype, 'isFallbackAdapter').get.call({}); }
    catch (e) { badFallback = e instanceof TypeError; }
    return {
      vendor: adapter.info.vendor,
      infoFallback: adapter.info.isFallbackAdapter,
      adapterFallback: adapter.isFallbackAdapter,
      badFallback,
    };
  })()`, btParent);
  assert.strictEqual(gpuAdapterRes.vendor, 'intel', 'WebGPU spoofed vendor must apply');
  assert.strictEqual(gpuAdapterRes.infoFallback, false, 'GPUAdapterInfo.isFallbackAdapter must be false for hardware GPU spoof');
  assert.strictEqual(gpuAdapterRes.adapterFallback, false, 'GPUAdapter.isFallbackAdapter must be false for hardware GPU spoof');
  assert.strictEqual(gpuAdapterRes.badFallback, true, 'GPUAdapter.prototype.isFallbackAdapter invalid receiver must throw TypeError');

  // 3. Live Chromium checks: unsafe HTML sinks, split document.write, clean iframe attrs, window.open about:blank#hash
  const browser = chooseChromiumBinary();
  const srv = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end('<!doctype html><html><body><iframe id="static_if"></iframe></body></html>');
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const profile = sanitizeProfile({
    id: 'r7-live-reg',
    name: 'r7-live-reg',
    os: 'Windows',
    privacy: {
      deviceProfile: 'persona',
      fontListMode: 'persona',
      webrtc: 'disabled',
    },
  });
  const fp = buildFingerprint(profile, { kernelVersion: browser.version });
  const session = await launchPersonaBrowser(browser, { profile, fingerprint: fp });
  try {
    const page = await openPage(session.port, `http://127.0.0.1:${srv.address().port}/`);
    let ready = false;
    for (let i = 0; i < 40; i += 1) {
      if (await evaluate(page, 'document.readyState === "complete"', 4000).catch(() => false)) {
        ready = true;
        break;
      }
      await delay(80);
    }
    assert.ok(ready, 'Round 7 live page must finish loading');
    const attributes = await evaluate(page, `(() => {
      'use strict';
      const frame = document.createElement('iframe');
      frame.srcdoc = 'first';
      const attr = frame.getAttributeNode('srcdoc');
      attr.value = 'second';
      const edited = [frame.srcdoc, frame.getAttribute('srcdoc'), attr.value];
      frame.toggleAttribute('srcdoc', false);
      const removed = [frame.hasAttribute('srcdoc'), frame.getAttribute('srcdoc'), frame.srcdoc];
      attr.value = 'third';
      frame.setAttributeNode(attr);
      const reattached = frame.srcdoc;
      const replacement = document.createAttribute('srcdoc');
      replacement.value = 'fourth';
      frame.setAttributeNode(replacement);
      replacement.value = 'fifth';
      const replaced = [frame.srcdoc, attr.value, frame.getAttributeNS(null, 'srcdoc')];
      frame.removeAttributeNode(replacement);
      return {edited, removed, reattached, replaced, final: frame.getAttribute('srcdoc')};
    })()`);
    assert.deepStrictEqual(attributes, {
      edited: ['second', 'second', 'second'], removed: [false, null, ''], reattached: 'third',
      replaced: ['fifth', 'third', 'fifth'], final: null,
    });
    const out = await evaluate(page, `(async () => {
      const staticIf = document.getElementById('static_if');
      const dynIf = document.createElement('iframe');
      document.body.appendChild(dynIf);
      await new Promise((r) => setTimeout(r, 30));

      const probeSrcdoc = (injectFn) => new Promise((resolve) => {
        const token = 'r7_' + Math.random().toString(36).slice(2);
        const timer = setTimeout(() => resolve({ timeout: true }), 1500);
        const onMsg = (e) => {
          if (e.data && e.data.t === token) {
            clearTimeout(timer);
            window.removeEventListener('message', onMsg);
            resolve(e.data);
          }
        };
        window.addEventListener('message', onMsg);
        const holder = document.createElement('div');
        document.body.appendChild(holder);
        try {
          injectFn(holder, '<iframe sandbox="allow-scripts" srcdoc="<script>top.postMessage({t:\\'' + token + '\\',plat:navigator.platform,ua:navigator.userAgent},\\'*\\')</script>"></iframe>');
        } catch (err) {
          clearTimeout(timer);
          resolve({ error: String(err) });
        }
      });

      const elUnsafe = await probeSrcdoc((h, html) => h.setHTMLUnsafe(html));
      const srUnsafe = await probeSrcdoc((h, html) => h.attachShadow({ mode: 'open' }).setHTMLUnsafe(html));
      const parseUnsafe = await probeSrcdoc((h, html) => {
        const doc = Document.parseHTMLUnsafe(html);
        const ifr = doc.querySelector('iframe');
        if (ifr) h.appendChild(document.importNode(ifr, true));
      });
      const splitWrite = await new Promise((resolve) => {
        const token = 'r7sw_' + Math.random().toString(36).slice(2);
        const timer = setTimeout(() => resolve({ timeout: true }), 1500);
        const onMsg = (e) => {
          if (e.data && e.data.t === token) {
            clearTimeout(timer);
            window.removeEventListener('message', onMsg);
            resolve(e.data);
          }
        };
        window.addEventListener('message', onMsg);
        const outer = document.createElement('iframe');
        document.body.appendChild(outer);
        const d = outer.contentDocument;
        d.open();
        d.write('<iframe sandbox="allow-scripts" ', 'srcdoc="<script>top.postMessage({t:\\'' + token + '\\',plat:navigator.platform},\\'*\\')</script>"></iframe>');
        d.close();
      });

      // CSS local() font gate across unsafe HTML sinks
      const cssDiv = document.createElement('div');
      document.body.appendChild(cssDiv);
      cssDiv.setHTMLUnsafe('<style>@font-face{font-family:R7El;src:local("DejaVu Sans");}</style>');
      const srCssHost = document.createElement('div');
      document.body.appendChild(srCssHost);
      const srCss = srCssHost.attachShadow({ mode: 'open' });
      srCss.setHTMLUnsafe('<style>@font-face{font-family:R7Sr;src:local("DejaVu Sans");}</style>');
      const parsedCssDoc = Document.parseHTMLUnsafe('<style>@font-face{font-family:R7Parse;src:local("DejaVu Sans");}</style>');

      const winHash = window.open('about:blank#r7');
      const winHashPlat = winHash ? winHash.navigator.platform : null;
      try { winHash?.close(); } catch (_) {}

      return {
        staticOuterHTML: staticIf ? staticIf.outerHTML : null,
        dynOuterHTML: dynIf.outerHTML,
        elUnsafe,
        srUnsafe,
        parseUnsafe,
        splitWrite,
        cssEl: cssDiv.querySelector('style')?.sheet?.cssRules?.[0]?.cssText || '',
        cssSr: srCss.querySelector('style')?.sheet?.cssRules?.[0]?.cssText || '',
        cssParse: parsedCssDoc.querySelector('style')?.textContent || '',
        winHashPlat,
      };
    })()`);
    assert.strictEqual(out.staticOuterHTML, '<iframe id="static_if"></iframe>', 'static iframe must not receive allowfullscreen attributes');
    assert.strictEqual(out.dynOuterHTML, '<iframe></iframe>', 'dynamic iframe must not receive allowfullscreen attributes');
    assert.strictEqual(out.elUnsafe?.plat, 'Win32', 'Element.setHTMLUnsafe srcdoc iframe must spoof navigator.platform');
    assert.strictEqual(out.srUnsafe?.plat, 'Win32', 'ShadowRoot.setHTMLUnsafe srcdoc iframe must spoof navigator.platform');
    assert.strictEqual(out.parseUnsafe?.plat, 'Win32', 'Document.parseHTMLUnsafe srcdoc iframe must spoof navigator.platform');
    assert.strictEqual(out.splitWrite?.plat, 'Win32', 'split-chunk document.write srcdoc iframe must spoof navigator.platform');
    assert.strictEqual(out.cssEl.includes('DejaVu Sans'), false, 'Element.setHTMLUnsafe must sanitize @font-face local()');
    assert.strictEqual(out.cssSr.includes('DejaVu Sans'), false, 'ShadowRoot.setHTMLUnsafe must sanitize @font-face local()');
    assert.strictEqual(out.cssParse.includes('DejaVu Sans'), false, 'Document.parseHTMLUnsafe must sanitize @font-face local()');
    assert.strictEqual(out.winHashPlat, 'Win32', 'window.open about:blank#hash must preserve spoofed platform');
    console.log('PASS Round 7 unsafe HTML sinks, split document.write, clean iframe attrs, cross-frame Bluetooth & WebGPU isFallbackAdapter');
  } finally {
    await session.close().catch(() => {});
    await new Promise((resolve) => srv.close(resolve));
  }
}

async function testRound8SandboxBlobAndScreenBounds() {
  const browser = chooseChromiumBinary();
  const srv = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end('<!doctype html><html><body>R8</body></html>');
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${srv.address().port}/`;

  try {
    // 1. Desktop Windows persona: outerWidth/outerHeight <= screen.availWidth/availHeight + sbox srcdoc parity
    const winProfile = sanitizeProfile({
      id: 'r8-win-reg',
      name: 'r8-win-reg',
      os: 'Windows',
      fingerprintSeed: 'r8-win',
      privacy: {
        deviceProfile: 'persona',
        fontListMode: 'persona',
        webrtc: 'disabled',
        timezoneMode: 'custom',
        timezone: 'America/New_York',
        fingerprint: { audioMode: 'noise', webgl: 'noise', webglMeta: 'custom' },
      },
    });
    const winFp = buildFingerprint(winProfile, { kernelVersion: browser.version });
    const winSess = await launchPersonaBrowser(browser, { profile: winProfile, fingerprint: winFp });
    try {
      const page = await openPage(winSess.port, url);
      let ready = false;
      for (let i = 0; i < 40; i += 1) {
        if (await evaluate(page, 'document.readyState === "complete"', 4000).catch(() => false)) { ready = true; break; }
        await delay(80);
      }
      assert.ok(ready, 'Round 8 Windows page must finish loading');
      const bufferCheck = await evaluate(page, `(() => {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 64;
        const gl = canvas.getContext('webgl2');
        if (!gl) return null;
        const target = gl.PIXEL_PACK_BUFFER;
        const bytes = 64 * 64 * 4;
        const storage = new Uint8Array(2 * bytes);
        for (let i = 0; i < bytes; i += 4) storage.set([i % 243, 80, 92, 255], i);
        gl.bindBuffer(target, gl.createBuffer());
        gl.bufferData(target, storage, gl.STREAM_READ);
        const read = offset => {
          gl.readPixels(0, 0, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, offset);
        };
        const unchanged = () => {
          const out = new Uint8Array(bytes);
          gl.getBufferSubData(target, 0, out);
          return out.every((v, i) => v === storage[i]);
        };
        read(bytes);
        const unrelated = unchanged();
        read(0);
        gl.bufferSubData(target, 0, storage);
        const overwritten = unchanged();
        return { unrelated, overwritten, error: gl.getError() };
      })()`);
      if (bufferCheck) assert.deepStrictEqual(bufferCheck, { unrelated: true, overwritten: true, error: 0 });
      else console.log('  SKIP  WebGL2 buffer integrity (context unavailable)');
      const winOut = await evaluate(page, `(async () => {
        const mainGeom = {
          outerW: window.outerWidth, outerH: window.outerHeight,
          innerW: window.innerWidth, innerH: window.innerHeight,
          availW: screen.availWidth, availH: screen.availHeight,
        };
        const sboxRes = await new Promise((resolve) => {
          const t = 'r8s_' + Math.random().toString(36).slice(2);
          const timer = setTimeout(() => resolve({ timeout: true }), 4000);
          window.addEventListener('message', function onM(e) {
            if (e.data && e.data.t === t) { clearTimeout(timer); window.removeEventListener('message', onM); resolve(e.data); }
          });
          function inner(tok) {
            (async () => {
              const d = new Date('2026-01-15T12:00:00Z');
              const gl = document.createElement('canvas').getContext('webgl');
              const vendorPre = gl ? gl.getParameter(0x9245) : null;
              let glBadThis = null;
              try { gl.getParameter.call({}, 0x9245); } catch (e) { glBadThis = e.name; }
              const ext = gl ? gl.getExtension('WEBGL_debug_renderer_info') : null;
              const vendorPost = gl ? gl.getParameter(0x9245) : null;
              let ffErr = null;
              try { await new FontFace('R8FF', 'local("DejaVu Sans")').load(); ffErr = 'loaded'; }
              catch (e) { ffErr = e.name; }
              await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
              const sp = document.createElement('span');
              sp.style.cssText = 'position:absolute;font-size:72px;font-family:"DejaVu Sans",monospace';
              sp.textContent = 'mmmmmmmmmmlli12345WW';
              document.body.appendChild(sp);
              const djW = sp.offsetWidth;
              sp.style.fontFamily = 'monospace';
              const monoW = sp.offsetWidth;
              const ac = typeof AudioContext !== 'undefined' ? new AudioContext() : null;
              const cssText = document.styleSheets[0]?.cssRules?.[0]?.cssText || '';
              if (ac) { try { await ac.close(); } catch (_) {} }
              top.postMessage({
                t: tok,
                hours: d.getHours(),
                tzOff: d.getTimezoneOffset(),
                str: d.toString(),
                locStr: d.toLocaleString('en-US'),
                parsedEq: Date.parse('2026-01-15T12:00:00') === new Date(2026, 0, 15, 12, 0, 0).getTime(),
                vendorPre,
                glBadThis,
                hasExt: Boolean(ext),
                vendorPost,
                ffErr,
                cssText,
                checkDJ: document.fonts.check('12px "DejaVu Sans"'),
                djW,
                monoW,
                sampleRate: ac ? ac.sampleRate : null,
                baseLatency: ac ? ac.baseLatency : null,
                outerH: window.outerHeight,
                availH: screen.availHeight,
              }, '*');
            })();
          }
          const f = document.createElement('iframe');
          f.sandbox = 'allow-scripts';
          f.srcdoc = '<!doctype html><style>@font-face{font-family:SboxF;src:local("DejaVu Sans");}</style><body><script>(' + inner.toString() + ')(' + JSON.stringify(t) + ')<\\/script></body>';
          document.body.appendChild(f);
        });
        return { mainGeom, sboxRes };
      })()`);
      assert.ok(winOut.mainGeom.outerW <= winOut.mainGeom.availW, `outerWidth ${winOut.mainGeom.outerW} must not exceed availWidth ${winOut.mainGeom.availW}`);
      assert.ok(winOut.mainGeom.outerH <= winOut.mainGeom.availH, `outerHeight ${winOut.mainGeom.outerH} must not exceed availHeight ${winOut.mainGeom.availH}`);
      assert.ok(winOut.mainGeom.outerH >= winOut.mainGeom.innerH, `outerHeight ${winOut.mainGeom.outerH} must stay >= innerHeight ${winOut.mainGeom.innerH}`);
      assert.strictEqual(winOut.sboxRes.timeout, undefined, 'sandbox srcdoc probe must complete');
      assert.strictEqual(winOut.sboxRes.hours, 7, 'sandbox srcdoc Date.getHours must match America/New_York EST');
      assert.strictEqual(winOut.sboxRes.tzOff, 300, 'sandbox srcdoc Date.getTimezoneOffset must be 300');
      assert.ok(winOut.sboxRes.str.includes('GMT-0500'), `sandbox srcdoc Date.toString must include GMT-0500, got: ${winOut.sboxRes.str}`);
      assert.ok(winOut.sboxRes.locStr.includes('7:00:00 AM'), `sandbox srcdoc Date.toLocaleString must use NY time, got: ${winOut.sboxRes.locStr}`);
      assert.strictEqual(winOut.sboxRes.parsedEq, true, 'sandbox srcdoc Date.parse local string must match local constructor');
      assert.strictEqual(winOut.sboxRes.vendorPre, null, 'sandbox srcdoc gl.getParameter(0x9245) before getExtension must stay null');
      assert.strictEqual(winOut.sboxRes.glBadThis, 'TypeError', 'sandbox srcdoc gl.getParameter.call({}, 0x9245) must throw TypeError');
      assert.strictEqual(winOut.sboxRes.hasExt, true, 'sandbox srcdoc getExtension(WEBGL_debug_renderer_info) must succeed');
      assert.strictEqual(winOut.sboxRes.vendorPost, winFp.webgl.vendor, 'sandbox srcdoc gl.getParameter(0x9245) after getExtension must return spoofed vendor');
      assert.strictEqual(winOut.sboxRes.ffErr, 'NetworkError', 'sandbox srcdoc FontFace local("DejaVu Sans") must reject with NetworkError');
      assert.strictEqual(winOut.sboxRes.cssText.includes('DejaVu Sans'), false, 'sandbox srcdoc <style> @font-face must sanitize local("DejaVu Sans")');
      assert.strictEqual(winOut.sboxRes.checkDJ, false, 'sandbox srcdoc document.fonts.check("12px \\"DejaVu Sans\\"") must be false');
      assert.ok(winOut.sboxRes.monoW > 0, 'sandbox srcdoc monospace offsetWidth must be non-zero');
      assert.strictEqual(winOut.sboxRes.djW, winOut.sboxRes.monoW, 'sandbox srcdoc foreign font width must match monospace fallback');
      assert.strictEqual(winOut.sboxRes.sampleRate, 48000, 'sandbox srcdoc Windows AudioContext.sampleRate must be 48000');
      assert.strictEqual(winOut.sboxRes.baseLatency, 128 / 48000, 'sandbox srcdoc Windows AudioContext.baseLatency must match 128/48000');
      assert.ok(winOut.sboxRes.outerH <= winOut.sboxRes.availH, 'sandbox srcdoc window.outerHeight must stay <= screen.availHeight');
      page.close();
    } finally {
      await winSess.close().catch(() => {});
    }

    // 2. Windows webglMeta=blocked inside sandboxed srcdoc
    const blkProfile = sanitizeProfile({
      id: 'r8-blk-reg',
      name: 'r8-blk-reg',
      os: 'Windows',
      fingerprintSeed: 'r8-blk',
      privacy: { deviceProfile: 'persona', fontListMode: 'real', fingerprint: { webgl: 'noise', webglMeta: 'blocked' } },
    });
    const blkFp = buildFingerprint(blkProfile, { kernelVersion: browser.version });
    const blkSess = await launchPersonaBrowser(browser, { profile: blkProfile, fingerprint: blkFp });
    try {
      const page = await openPage(blkSess.port, url);
      let ready = false;
      for (let i = 0; i < 40; i += 1) {
        if (await evaluate(page, 'document.readyState === "complete"', 4000).catch(() => false)) { ready = true; break; }
        await delay(80);
      }
      assert.ok(ready, 'Round 8 blocked-meta page must finish loading');
      const blkOut = await evaluate(page, `new Promise((resolve) => {
        const t = 'r8b_' + Math.random().toString(36).slice(2);
        const timer = setTimeout(() => resolve({ timeout: true }), 3000);
        window.addEventListener('message', function onM(e) {
          if (e.data && e.data.t === t) { clearTimeout(timer); window.removeEventListener('message', onM); resolve(e.data); }
        });
        const code = 'const gl=document.createElement("canvas").getContext("webgl");let badExt=null;try{WebGLRenderingContext.prototype.getExtension.call({},"WEBGL_debug_renderer_info")}catch(e){badExt=e.name}const pre=gl?gl.getParameter(0x9245):null;const ext=gl?gl.getExtension("WEBGL_debug_renderer_info"):null;const post=gl?gl.getParameter(0x9245):null;const exts=gl?gl.getSupportedExtensions():[];top.postMessage({t:"' + t + '",pre,hasExt:!!ext,post,badExt,hasDbgExt:Array.isArray(exts)&&exts.some(x=>x.toLowerCase()==="webgl_debug_renderer_info")},"*");';
        const f = document.createElement('iframe');
        f.sandbox = 'allow-scripts';
        f.srcdoc = '<!doctype html><script>' + code + '<\\/script>';
        document.body.appendChild(f);
      })`);
      assert.strictEqual(blkOut.pre, null, 'blocked webglMeta pre-getExtension must stay null');
      assert.strictEqual(blkOut.hasExt, false, 'blocked webglMeta getExtension(WEBGL_debug_renderer_info) must return null');
      assert.strictEqual(blkOut.post, null, 'blocked webglMeta post-getExtension 0x9245 must stay null (not leak host GPU)');
      assert.strictEqual(blkOut.badExt, 'TypeError', 'blocked webglMeta invalid receiver must throw TypeError');
      assert.strictEqual(blkOut.hasDbgExt, false, 'blocked webglMeta getSupportedExtensions must hide WEBGL_debug_renderer_info');
      page.close();
    } finally {
      await blkSess.close().catch(() => {});
    }

    // 3. iOS unsandboxed blob: iframe must not leak window.chrome.app
    const iosProfile = sanitizeProfile({
      id: 'r8-ios-reg',
      name: 'r8-ios-reg',
      os: 'iOS',
      fingerprintSeed: 'r8-ios',
      privacy: { deviceProfile: 'persona', fontListMode: 'persona' },
    });
    const iosFp = buildFingerprint(iosProfile, { kernelVersion: browser.version });
    const iosSess = await launchPersonaBrowser(browser, { profile: iosProfile, fingerprint: iosFp });
    try {
      const page = await openPage(iosSess.port, url);
      let ready = false;
      for (let i = 0; i < 40; i += 1) {
        if (await evaluate(page, 'document.readyState === "complete"', 4000).catch(() => false)) { ready = true; break; }
        await delay(80);
      }
      assert.ok(ready, 'Round 8 iOS page must finish loading');
      const iosOut = await evaluate(page, `new Promise((resolve) => {
        const t = 'r8i_' + Math.random().toString(36).slice(2);
        const timer = setTimeout(() => resolve({ timeout: true }), 3000);
        const f = document.createElement('iframe');
        window.addEventListener('message', function onM(e) {
          if (e.data && e.data.t === t) {
            clearTimeout(timer);
            window.removeEventListener('message', onM);
            resolve({ child: e.data, parentInWin: 'chrome' in f.contentWindow });
          }
        });
        const code = 'top.postMessage({t:"' + t + '",inWin:"chrome" in window,typeofChrome:typeof window.chrome,plat:navigator.platform,scriptLen:document.scripts.length},"*");';
        f.src = URL.createObjectURL(new Blob(['<!doctype html><script>' + code + '<\\/script>'], { type: 'text/html' }));
        document.body.appendChild(f);
      })`);
      assert.strictEqual(iosOut.child?.inWin, false, 'iOS unsandboxed blob: iframe must not have "chrome" in window');
      assert.strictEqual(iosOut.child?.typeofChrome, 'undefined', 'iOS unsandboxed blob: iframe window.chrome must be undefined');
      assert.strictEqual(iosOut.child?.plat, 'iPhone', 'iOS unsandboxed blob: iframe navigator.platform must stay iPhone');
      assert.strictEqual(iosOut.child?.scriptLen, 1, 'iOS blob cleanup script must remove itself before user scripts');
      assert.strictEqual(iosOut.parentInWin, false, 'parent read of iOS blob iframe contentWindow must see absent chrome');
      page.close();
    } finally {
      await iosSess.close().catch(() => {});
    }

    console.log('PASS Round 8 sandboxed srcdoc (Date/WebGL/fonts/audio), blocked WebGL meta, desktop outerHeight bounds & iOS blob chrome cleanup');
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
}

async function testRound9SandboxFullParity() {
  // 1. VM checks for WebGPU ('webgl' and 'blocked') and WebRTC ('proxy' and 'disabled') in sbox runtime
  const baseFp = buildFingerprint({
    ...sanitizeProfile({ id: 'r9-vm', name: 'r9-vm', os: 'Windows', privacy: { deviceProfile: 'persona' } }),
    kernelVersion: '158.0.8127.36',
  });
  baseFp.webgpu = { mode: 'webgl', gpu: { vendor: 'amd', architecture: 'rdna-2', device: 'rx6700xt', description: 'AMD Radeon RX 6700 XT' } };
  baseFp.webrtc = 'proxy';
  baseFp.webrtcAddress = '198.51.100.42';
  baseFp.webrtcLocalMdns = 'r9-mdns.local';

  const makeSboxVm = () => {
    const ctx = {
      DOMException: class DOMException extends Error { constructor(m, n) { super(m); this.name = n; } },
      Set, Map, WeakMap, WeakSet, Proxy, Reflect, Object, Array, Promise, Error, TypeError, Number, String, Boolean, Symbol, RegExp, Math, Intl, Date,
      document: { currentScript: null },
      navigator: {},
      screen: { width: 1920, height: 1080 },
      matchMedia: () => ({ matches: true, media: '' }),
    };
    ctx.window = ctx;
    ctx.globalThis = ctx;
    const infoBrand = new WeakSet();
    class GPUAdapterInfo {
      get vendor() { if (!infoBrand.has(this)) throw new TypeError('Illegal'); return 'google'; }
      get architecture() { if (!infoBrand.has(this)) throw new TypeError('Illegal'); return 'swiftshader'; }
      get device() { return ''; }
      get description() { return 'SwiftShader'; }
      get isFallbackAdapter() { return true; }
    }
    const fInfo = Object.create(GPUAdapterInfo.prototype);
    infoBrand.add(fInfo);
    class GPUSupportedLimits { get maxBufferSize() { return 4000000000; } }
    const fLimits = new GPUSupportedLimits();
    const fFeats = new Set(['texture-compression-astc', 'depth-clip-control']);
    class GPUAdapter {
      get info() { return fInfo; }
      get features() { return fFeats; }
      get limits() { return fLimits; }
      get isFallbackAdapter() { return true; }
      requestDevice() { return Promise.resolve({ adapterInfo: fInfo, features: fFeats, limits: fLimits }); }
    }
    const fAdapter = Object.create(GPUAdapter.prototype);
    class GPU { requestAdapter() { return Promise.resolve(fAdapter); } }
    ctx.GPU = GPU; ctx.GPUAdapter = GPUAdapter; ctx.GPUAdapterInfo = GPUAdapterInfo; ctx.GPUSupportedLimits = GPUSupportedLimits;
    ctx.navigator.gpu = new GPU();
    class RTCSessionDescription { constructor(i) { Object.assign(this, i); } }
    class RTCIceCandidate { constructor(i) { Object.assign(this, i); } }
    class RTCPeerConnectionIceEvent { constructor(c) { this._c = c; this.isTrusted = true; } get candidate() { return this._c; } }
    const hostSdp = 'v=0\no=- 1 1 IN IP4 127.0.0.1\nc=IN IP4 192.168.1.50\na=candidate:1 1 udp 2122260223 192.168.1.50 55555 typ host generation 0\n';
    class RTCStatsReport {
      constructor(entries) { this._m = new Map(entries); }
      get(k) { return this._m.get(k); }
      forEach(cb, ta) { this._m.forEach((v, k) => cb.call(ta, v, k, this)); }
      entries() { return this._m.entries(); }
      values() { return this._m.values(); }
      [Symbol.iterator]() { return this._m.entries(); }
    }
    class RTCPeerConnection {
      constructor() { this._ld = new RTCSessionDescription({ type: 'offer', sdp: hostSdp }); }
      createOffer() { return Promise.resolve({ type: 'offer', sdp: hostSdp }); }
      get localDescription() { return this._ld; }
      getStats() { return Promise.resolve(new RTCStatsReport([['c1', { id: 'c1', type: 'local-candidate', candidateType: 'host', ip: '192.168.1.50', address: '192.168.1.50' }]])); }
    }
    ctx.RTCSessionDescription = RTCSessionDescription; ctx.RTCIceCandidate = RTCIceCandidate;
    ctx.RTCPeerConnectionIceEvent = RTCPeerConnectionIceEvent; ctx.RTCStatsReport = RTCStatsReport;
    ctx.RTCPeerConnection = RTCPeerConnection;
    return ctx;
  };

  const vmProxy = makeSboxVm();
  vm.runInNewContext(buildSandboxBootstrapInlineCode(baseFp, 'r9tok1'), vmProxy);
  const vmAd = await vmProxy.navigator.gpu.requestAdapter();
  assert.strictEqual(vmAd.info.vendor, 'amd', 'sbox WebGPU adapter.info.vendor must be spoofed');
  assert.strictEqual(vmAd.isFallbackAdapter, false, 'sbox WebGPU adapter.isFallbackAdapter must be false');
  assert.strictEqual(vmAd.features.has('texture-compression-astc'), false, 'sbox WebGPU must strip disallowed desktop features');
  assert.strictEqual(vmAd.features.has('depth-clip-control'), true, 'sbox WebGPU must retain allowed features');
  assert.strictEqual(vmAd.limits.maxBufferSize, 2147483648, 'sbox WebGPU must clamp limits by GPU family');
  const vmDev = await vmAd.requestDevice();
  assert.strictEqual(vmDev.adapterInfo.vendor, 'amd', 'sbox WebGPU device.adapterInfo.vendor must match');
  const vmPc = new vmProxy.RTCPeerConnection();
  const vmOffer = await vmPc.createOffer();
  assert.ok(vmOffer.sdp.includes('198.51.100.42') && vmOffer.sdp.includes('r9-mdns.local') && !vmOffer.sdp.includes('192.168.1.50'), 'sbox WebRTC proxy createOffer must rewrite IPs');
  assert.ok(!vmPc.localDescription.sdp.includes('192.168.1.50'), 'sbox WebRTC proxy localDescription must rewrite IPs');
  const vmIce = new vmProxy.RTCPeerConnectionIceEvent(new vmProxy.RTCIceCandidate({ candidate: 'candidate:1 1 udp 2122 192.168.1.50 555 typ host', sdpMid: '0', sdpMLineIndex: 0 }));
  assert.ok(vmIce.candidate.candidate.includes('r9-mdns.local') && !vmIce.candidate.candidate.includes('192.168.1.50'), 'sbox WebRTC proxy ICE candidate must rewrite host IP');
  const vmStats = await vmPc.getStats();
  assert.strictEqual(vmStats.get('c1').address, 'r9-mdns.local', 'sbox WebRTC proxy getStats.get must rewrite address');
  assert.strictEqual([...vmStats][0][1].address, 'r9-mdns.local', 'sbox WebRTC proxy stats entries iterator must rewrite address');

  const vmBlocked = makeSboxVm();
  vm.runInNewContext(buildSandboxBootstrapInlineCode({ ...baseFp, webgpu: { mode: 'blocked' }, webrtc: 'disabled' }, 'r9tok2'), vmBlocked);
  assert.strictEqual(await vmBlocked.navigator.gpu.requestAdapter(), null, 'sbox WebGPU blocked requestAdapter must resolve null');
  assert.throws(() => new vmBlocked.RTCPeerConnection(), (e) => e.name === 'NotAllowedError', 'sbox WebRTC disabled must throw NotAllowedError');

  // 2. Live Chromium checks: desktop Windows & iOS srcdoc sandbox parity + WebGPU under --enable-unsafe-webgpu
  const browser = chooseChromiumBinary();
  const srv = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end('<!doctype html><html><body>R9</body></html>');
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${srv.address().port}/`;
  try {
    const winProfile = sanitizeProfile({
      id: 'r9-win-reg',
      name: 'r9-win-reg',
      os: 'Windows',
      fingerprintSeed: 'r9-win',
      privacy: {
        deviceProfile: 'persona',
        fontListMode: 'persona',
        webrtc: 'disabled',
        fingerprint: { speechMode: 'noise' },
      },
      fingerprint: { network: { rtt: 150, downlink: 4.5, effectiveType: '4g' } },
    });
    const winFp = buildFingerprint(winProfile, { kernelVersion: browser.version });
    winFp.battery = { mode: 'blocked' };
    const winSess = await launchPersonaBrowser(browser, { profile: winProfile, fingerprint: winFp });
    try {
      const page = await openPage(winSess.port, url);
      let ready = false;
      for (let i = 0; i < 40; i += 1) {
        if (await evaluate(page, 'document.readyState === "complete"', 4000).catch(() => false)) { ready = true; break; }
        await delay(80);
      }
      assert.ok(ready, 'Round 9 Windows page must finish loading');
      const winOut = await evaluate(page, `new Promise((resolve) => {
        const t = 'r9w_' + Math.random().toString(36).slice(2);
        const timer = setTimeout(() => resolve({ timeout: true }), 5000);
        window.addEventListener('message', function onM(e) {
          if (e.data && e.data.t === t) { clearTimeout(timer); window.removeEventListener('message', onM); resolve(e.data); }
        });
        async function inner(tok, mainW) {
          const uadHi = navigator.userAgentData
            ? await navigator.userAgentData.getHighEntropyValues(['platform', 'platformVersion', 'architecture', 'bitness', 'fullVersionList'])
            : null;
          let rtcErr = 'constructed';
          try { const pc = new RTCPeerConnection(); pc.close(); } catch (e) { rtcErr = e.name; }
          let batRes = 'missing';
          if (navigator.getBattery) {
            try { await navigator.getBattery(); batRes = 'resolved'; } catch (e) { batRes = e.name; }
          }
          let mediaLen = null;
          let mediaErr = null;
          if (navigator.mediaDevices?.enumerateDevices) {
            try { mediaLen = (await navigator.mediaDevices.enumerateDevices()).length; }
            catch (e) { mediaErr = String(e); }
          }
          let voices = [];
          for (let k = 0; k < 25; k++) {
            voices = typeof speechSynthesis !== 'undefined' ? speechSynthesis.getVoices() : [];
            if (voices.length) break;
            await new Promise((r) => setTimeout(r, 60));
          }
          const q = '(device-width:' + mainW + 'px)';
          const mqlDw = matchMedia(q);
          top.postMessage({
            t: tok,
            uadPlatform: navigator.userAgentData?.platform || null,
            uadHi,
            rtcErr,
            batRes,
            mediaLen,
            mediaErr,
            conn: navigator.connection ? { rtt: navigator.connection.rtt, downlink: navigator.connection.downlink, eff: navigator.connection.effectiveType } : null,
            voicesLen: voices.length,
            voice0Name: voices[0]?.name || null,
            mmFine: matchMedia('(pointer:fine)').matches,
            mmHover: matchMedia('(hover:hover)').matches,
            mmDw: mqlDw.matches,
            mmMediaPreserved: mqlDw.media === q,
          }, '*');
        }
        const f = document.createElement('iframe');
        f.sandbox = 'allow-scripts';
        f.srcdoc = '<!doctype html><script>(' + inner.toString() + ')(' + JSON.stringify(t) + ',' + screen.width + ')<\\/script>';
        document.body.appendChild(f);
      })`);
      assert.strictEqual(winOut.timeout, undefined, 'Round 9 Windows sbox probe must not time out');
      assert.strictEqual(winOut.uadPlatform, 'Windows', 'sbox Windows userAgentData.platform must equal Windows');
      assert.strictEqual(winOut.uadHi?.architecture, 'x86', 'sbox Windows getHighEntropyValues architecture must equal x86');
      assert.strictEqual(winOut.uadHi?.bitness, '64', 'sbox Windows getHighEntropyValues bitness must equal 64');
      assert.ok(Array.isArray(winOut.uadHi?.fullVersionList) && winOut.uadHi.fullVersionList.length >= 2, 'sbox getHighEntropyValues fullVersionList must be populated');
      assert.strictEqual(winOut.rtcErr, 'NotAllowedError', 'sbox disabled WebRTC must throw NotAllowedError');
      assert.strictEqual(winOut.batRes, 'NotAllowedError', 'sbox blocked getBattery must reject NotAllowedError');
      assert.strictEqual(winOut.mediaErr, null, 'sbox enumerateDevices must not throw TypeError');
      assert.strictEqual(typeof winOut.mediaLen, 'number', 'sbox enumerateDevices must resolve an array');
      assert.strictEqual(winOut.conn?.rtt, 150, 'sbox connection.rtt must match configured value');
      assert.strictEqual(winOut.conn?.downlink, 4.5, 'sbox connection.downlink must match configured value');
      assert.ok(winOut.voicesLen > 0 && typeof winOut.voice0Name === 'string' && winOut.voice0Name.length > 0, 'sbox speechSynthesis.getVoices must return readable persona voices');
      assert.strictEqual(winOut.mmFine, true, 'sbox desktop matchMedia (pointer:fine) must match');
      assert.strictEqual(winOut.mmHover, true, 'sbox desktop matchMedia (hover:hover) must match');
      assert.strictEqual(winOut.mmDw, true, 'sbox desktop matchMedia (device-width) must match spoofed screen.width');
      assert.strictEqual(winOut.mmMediaPreserved, true, 'sbox MediaQueryList.media must preserve original query string');
      page.close();
    } finally {
      await winSess.close().catch(() => {});
    }

    // iOS sbox: matchMedia DPR=3/touch/hover/device-width + WebGL shader precision [14,14,10]
    const iosProfile = sanitizeProfile({
      id: 'r9-ios-reg',
      name: 'r9-ios-reg',
      os: 'iOS',
      fingerprintSeed: 'r9-ios',
      privacy: { deviceProfile: 'persona', fontListMode: 'persona', webrtc: 'disabled' },
    });
    const iosFp = buildFingerprint(iosProfile, { kernelVersion: browser.version });
    const iosSess = await launchPersonaBrowser(browser, { profile: iosProfile, fingerprint: iosFp });
    try {
      const page = await openPage(iosSess.port, url);
      let ready = false;
      for (let i = 0; i < 40; i += 1) {
        if (await evaluate(page, 'document.readyState === "complete"', 4000).catch(() => false)) { ready = true; break; }
        await delay(80);
      }
      assert.ok(ready, 'Round 9 iOS page must finish loading');
      const iosOut = await evaluate(page, `new Promise((resolve) => {
        const t = 'r9i_' + Math.random().toString(36).slice(2);
        const timer = setTimeout(() => resolve({ timeout: true }), 4000);
        window.addEventListener('message', function onM(e) {
          if (e.data && e.data.t === t) { clearTimeout(timer); window.removeEventListener('message', onM); resolve(e.data); }
        });
        function inner(tok, mainW, mainDpr) {
          const gl = document.createElement('canvas').getContext('webgl2') || document.createElement('canvas').getContext('webgl');
          const fmt = gl ? gl.getShaderPrecisionFormat(gl.FRAGMENT_SHADER, gl.LOW_FLOAT) : null;
          top.postMessage({
            t: tok,
            dprMatch: matchMedia('(resolution:' + mainDpr + 'dppx)').matches,
            dpr1Match: matchMedia('(resolution:1dppx)').matches,
            dwMatch: matchMedia('(device-width:' + mainW + 'px)').matches,
            coarse: matchMedia('(pointer:coarse)').matches,
            fine: matchMedia('(pointer:fine)').matches,
            hoverNone: matchMedia('(hover:none)').matches,
            prec: fmt ? { r0: fmt.rangeMin, r1: fmt.rangeMax, p: fmt.precision } : null,
          }, '*');
        }
        const f = document.createElement('iframe');
        f.sandbox = 'allow-scripts';
        f.srcdoc = '<!doctype html><script>(' + inner.toString() + ')(' + JSON.stringify(t) + ',' + screen.width + ',' + window.devicePixelRatio + ')<\\/script>';
        document.body.appendChild(f);
      })`);
      assert.strictEqual(iosOut.dprMatch, true, 'sbox iOS matchMedia(resolution:DPRdppx) must match');
      assert.strictEqual(iosOut.dpr1Match, false, 'sbox iOS matchMedia(resolution:1dppx) must not match');
      assert.strictEqual(iosOut.dwMatch, true, 'sbox iOS matchMedia(device-width) must match');
      assert.strictEqual(iosOut.coarse, true, 'sbox iOS matchMedia(pointer:coarse) must match');
      assert.strictEqual(iosOut.fine, false, 'sbox iOS matchMedia(pointer:fine) must be false');
      assert.strictEqual(iosOut.hoverNone, true, 'sbox iOS matchMedia(hover:none) must match');
      assert.deepStrictEqual(iosOut.prec, { r0: 14, r1: 14, p: 10 }, 'sbox iOS getShaderPrecisionFormat LOW_FLOAT must clamp to [14,14,10]');
      page.close();
    } finally {
      await iosSess.close().catch(() => {});
    }

    // Live WebGPU sbox test under --enable-unsafe-webgpu
    const gpuProfile = sanitizeProfile({ id: 'r9-wgpu', name: 'r9-wgpu', os: 'Windows', privacy: { deviceProfile: 'persona' } });
    const gpuFp = buildFingerprint(gpuProfile, { kernelVersion: browser.version });
    gpuFp.webgpu = { mode: 'webgl', gpu: { vendor: 'amd', architecture: 'rdna-2', device: 'rx6700xt', description: 'AMD Radeon RX 6700 XT' } };
    const udir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-r9-wgpu-'));
    const gpuProc = spawn(browser.binary, ['--headless=new', '--no-sandbox', '--enable-unsafe-webgpu', '--use-gl=angle', '--use-angle=swiftshader', '--remote-debugging-port=0', `--user-data-dir=${udir}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
    try {
      let gErr = '';
      const gWsUrl = await new Promise((res, rej) => {
        const tm = setTimeout(() => rej(new Error('WebGPU test Chrome timeout')), 12000);
        gpuProc.stderr.on('data', (d) => {
          gErr += d;
          const m = gErr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
          if (m) { clearTimeout(tm); res(m[1]); }
        });
      });
      const gWs = new WebSocket(gWsUrl);
      await new Promise((res, rej) => { gWs.onopen = res; gWs.onerror = rej; });
      let seq = 0;
      const pend = new Map();
      gWs.onmessage = (e) => {
        const msg = JSON.parse(e.data);
        if (msg.id && pend.has(msg.id)) {
          const p = pend.get(msg.id);
          pend.delete(msg.id);
          if (msg.error) p.rej(msg.error); else p.res(msg.result);
        }
      };
      const gCmd = (method, params = {}, sid) => new Promise((res, rej) => {
        const id = ++seq;
        pend.set(id, { res, rej });
        gWs.send(JSON.stringify(sid ? { id, method, params, sessionId: sid } : { id, method, params }));
      });
      const { targetId } = await gCmd('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await gCmd('Target.attachToTarget', { targetId, flatten: true });
      await gCmd('Page.enable', {}, sessionId);
      await gCmd('Runtime.enable', {}, sessionId);
      await gCmd('Page.addScriptToEvaluateOnNewDocument', { source: buildInjectionScript(gpuFp) }, sessionId);
      await gCmd('Page.navigate', { url }, sessionId);
      await delay(600);
      const wgRes = await gCmd('Runtime.evaluate', {
        expression: `new Promise((resolve) => {
          const t = 'r9wg_' + Math.random().toString(36).slice(2);
          const tm = setTimeout(() => resolve({ timeout: true }), 4000);
          window.addEventListener('message', function h(e) { if (e.data && e.data.t === t) { clearTimeout(tm); window.removeEventListener('message', h); resolve(e.data); } });
          const run = async (tok) => {
            const a = navigator.gpu ? await navigator.gpu.requestAdapter() : null;
            const d = a ? await a.requestDevice() : null;
            top.postMessage({ t: tok, adapter: a ? { v: a.info?.vendor, arch: a.info?.architecture, infoFb: a.info?.isFallbackAdapter, astc: a.features.has('texture-compression-astc') } : null, devVendor: d?.adapterInfo?.vendor || null }, '*');
          };
          const f = document.createElement('iframe');
          f.sandbox = 'allow-scripts';
          f.srcdoc = '<!doctype html><script>(' + run.toString() + ')(' + JSON.stringify(t) + ')<\\/script>';
          document.body.appendChild(f);
        })`,
        awaitPromise: true,
        returnByValue: true,
      }, sessionId);
      gWs.close();
      const wv = wgRes.result?.value;
      if (wv && wv.adapter) {
        assert.strictEqual(wv.adapter.v, 'amd', 'live sbox WebGPU adapter.info.vendor must be amd');
        assert.strictEqual(wv.adapter.arch, 'rdna-2', 'live sbox WebGPU adapter.info.architecture must be rdna-2');
        assert.strictEqual(wv.adapter.infoFb, false, 'live sbox WebGPU isFallbackAdapter must be false');
        assert.strictEqual(wv.adapter.astc, false, 'live sbox WebGPU astc feature must be stripped');
        assert.strictEqual(wv.devVendor, 'amd', 'live sbox WebGPU device.adapterInfo.vendor must be amd');
      }
    } finally {
      try { gpuProc.kill('SIGKILL'); } catch (_) {}
      fs.rmSync(udir, { recursive: true, force: true });
    }

    console.log('PASS Round 9 sandboxed srcdoc full parity (UAData, WebRTC, WebGPU, matchMedia, shaderPrecision, connection, battery, mediaDevices, speech)');
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
}

(async () => {
  testGreaseBrands();
  testRequestHeaderRewriterPassthroughAndOrder();
  await testNoRuntimeEnableAndNativeAcceptLangOverride();
  await testSessionDetachResilience();
  await testFetchDedupAndSubframeGeoResilience();
  await testLiveChromiumHttp2AndDomParity();
  await testIosAndBlockedWebrtcCrossRealm();
  await testBlockedReceiversAndCharsetFallback();
  await testRound7HtmlSinksWebglGpuAndBluetooth();
  await testRound8SandboxBlobAndScreenBounds();
  await testRound9SandboxFullParity();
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
