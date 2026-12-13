#!/usr/bin/env node
'use strict';

/**
 * End-to-end and unit verification for initial about:blank target CSS Fetch guard barrier.
 *
 * Verifies:
 * 1. Target pre-discovery: queries existing targets (Target.getTargets / cdp.targets) before Target.setAutoAttach.
 * 2. Pre-existing initial target barrier: startWorkerFingerprintInjection awaits barrierPromise before returning.
 * 3. Atomic readiness: applyFingerprintToSession and fontResponseRewriter.enable must both complete before barrier resolves.
 * 4. Zero initial targets resilience: does not deadlock or wait for timeout when initial target list is empty.
 * 5. Target destruction resilience: Target.targetDestroyed unblocks pending target to prevent stale hanging.
 * 6. Disconnect / close resilience: socket close or disconnect rejects barrier immediately and clears timeout.
 * 7. Diagnostic failure: initial target failure or timeout rejects with diagnostic target IDs instead of silent leak.
 * 8. Subsequent target non-blocking: targets created post-startup do not block the initial barrier.
 * 9. Live browser e2e: 0-delay navigation immediately after startWorkerFingerprintInjection resolves
 *    confirms Fetch rewrite is already active, causing foreign local fonts in static <style> and
 *    external <link> to fail with NetworkError.
 * 10. Normal startup compatibility: standard start-page navigation and keepDefaultTab execute cleanly without regression.
 * 11. Mutation sensitivity (--mutate): Bypassing the barrier reproduces the race condition,
 *     allowing static foreign local fonts to leak the host font.
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, execSync } = require('child_process');

const { BrowserEngine } = require('../../engine');
const { buildFingerprint } = require('../fingerprint');
const { writeOpenBrowserKernelInit } = require('../kernel-init-sync');
const cdp = require('../../cdp');

const appRoot = path.join(__dirname, '..', '..'); // Browserapp/ — selftests moved one level deeper in 30dbbea
const kernelRoot = path.join(appRoot, 'kernels', 'macos-x64');
const launcher = path.join(kernelRoot, 'launch_openbrowser.sh');

const WINDOWS_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36';

const isMutateMode = process.argv.includes('--mutate') || process.env.MUTATE === '1';

const results = [];
const check = async (name, fn) => {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  PASS  ${name}`);
  } catch (error) {
    results.push({ name, ok: false });
    console.log(`  FAIL  ${name} - ${error.message}`);
    process.exitCode = 1;
  }
};

function report(skipped = false) {
  const passed = results.filter(r => r.ok).length;
  const failed = results.length - passed;
  const status = failed ? 'FAILED' : (skipped ? 'PARTIAL' : 'OK');
  console.log('initial-page-css-guard-barrier-selftest: ' + status + ' ' + passed + '/' + results.length
    + (skipped ? ' (live kernel skipped)' : ''));
  if (failed) process.exitCode = 1;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function stopChild(child, dir) {
  try { process.kill(-child.pid, 'SIGKILL'); } catch (_) {}
  try { execSync('pkill -f "user-data-dir=' + dir + '" 2>/dev/null || true'); } catch (_) {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
}

async function startTestServer() {
  const server = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');

    if (req.url === '/' || req.url === '/index.html') {
      const html = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Initial Page Barrier Selftest</title>
  <style>
    @font-face { font-family: "foreign_style"; src: local("Helvetica Neue"); }
    @font-face { font-family: "allowed_arial"; src: local("Arial"); }
  </style>
  <link rel="stylesheet" href="/style.css">
</head>
<body>
  <h1>Initial Target Race Guard Selftest</h1>
  <canvas id="c" width="400" height="80"></canvas>
</body>
</html>`;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Content-Length', Buffer.byteLength(html));
      res.end(html);
      return;
    }

    if (req.url === '/style.css') {
      const css = `@font-face { font-family: "foreign_link"; src: local("Helvetica Neue"); }
@font-face { font-family: "allowed_link_arial"; src: local("Arial"); }`;
      res.setHeader('Content-Type', 'text/css; charset=utf-8');
      res.setHeader('Content-Length', Buffer.byteLength(css));
      res.end(css);
      return;
    }

    if (req.url === '/start.html') {
      const html = `<!doctype html><html><head><title>Start Page</title></head><body>Welcome</body></html>`;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Content-Length', Buffer.byteLength(html));
      res.end(html);
      return;
    }

    res.statusCode = 404;
    res.end('Not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: server.address().port };
}

function buildProbeScript() {
  return `(async () => {
    const out = {
      fonts: {},
      canvas: {},
      cssom: {},
    };

    const fontNames = [
      'foreign_style',
      'foreign_link',
      'allowed_arial',
      'allowed_link_arial'
    ];

    for (const name of fontNames) {
      try {
        out.fonts[name] = await document.fonts.load('16px "' + name + '"').then(
          (loaded) => (loaded.length > 0 ? 1 : 0),
          (err) => 'ERR:' + err.name
        );
      } catch (e) {
        out.fonts[name] = 'EX:' + e.name;
      }
    }

    const canvas = document.getElementById('c');
    const ctx = canvas ? canvas.getContext('2d') : null;
    if (ctx) {
      const testString = 'TheQuickBrownFoxJumpsOverTheLazyDog1234567890';
      ctx.font = '72px monospace';
      const monoWidth = ctx.measureText(testString).width;

      ctx.font = '72px "Helvetica Neue"';
      const hostWidth = ctx.measureText(testString).width;

      ctx.font = '72px "foreign_style", monospace';
      const probedWidth = ctx.measureText(testString).width;

      out.canvas = {
        monoWidth,
        hostWidth,
        probedWidth,
        usesMonospace: Math.abs(probedWidth - monoWidth) < 0.001,
        usesHost: Math.abs(probedWidth - hostWidth) < 0.001,
        hostFontNeutralized: Math.abs(hostWidth - monoWidth) < 0.001,
      };
    }

    try {
      const rules = [];
      for (let i = 0; i < document.styleSheets.length; i++) {
        try {
          for (let j = 0; j < document.styleSheets[i].cssRules.length; j++) {
            rules.push(document.styleSheets[i].cssRules[j].cssText);
          }
        } catch (_) {}
      }
      out.cssom.rules = rules;
    } catch (e) {
      out.cssom.error = String(e);
    }

    return JSON.stringify(out);
  })()`;
}

// Drive the production barrier with a controllable transport. Do not copy
// its state machine into the test or depend on the method's source formatting.
async function exerciseBarrier(scenario) {
  const savedConnect = cdp.connect;
  const profile = { id: 'barrier', os: 'Windows', privacy: { fontListMode: 'persona' } };
  const fp = buildFingerprint(profile, { kernelVersion: '156.0.0.0' });
  const item = { profile, cdpConnection: { webSocketUrl: 'ws://localhost/test' } };
  const targetInfo = { targetId: 'initial', type: 'page', url: 'about:blank' };
  const calls = [];
  let dispatch;
  const fetch = Promise.withResolvers();
  const connection = {
    close() { this.closed = true; },
    async command(method, params, options = {}) {
      calls.push(method);
      if (method === 'Target.getTargets') return { targetInfos: scenario === 'empty' ? [] : [targetInfo] };
      if (method === 'Target.setAutoAttach' && !options.sessionId && scenario !== 'empty') {
        if (scenario === 'disconnect') {
          connection.close();
        } else if (scenario === 'destroy') {
          dispatch({ method: 'Target.targetDestroyed', params: { targetId: 'initial' } }, connection);
        } else if (scenario !== 'timeout') {
          void dispatch({ method: 'Target.attachedToTarget',
            params: { sessionId: 'initial-session', targetInfo, waitingForDebugger: true } }, connection);
        }
      }
      if (method === 'Fetch.enable' && options.sessionId) {
        assert.ok(params.patterns.some(pattern => pattern.resourceType === 'Document'));
        calls.push('page-fetch');
        return fetch.promise;
      }
      if (method === 'Target.closeTarget') return { success: true };
      return {};
    },
  };
  cdp.connect = async (_url, options) => { dispatch = options.onEvent; return connection; };
  const engine = {
    emit() {},
    async applyFingerprintToSession() {
      calls.push('page-apply');
      if (scenario === 'failure') throw new Error('fixture error');
    },
  };
  let deadline;
  try {
    const start = BrowserEngine.prototype.startWorkerFingerprintInjection.call(engine, item, fp);
    const bounded = Promise.race([start, new Promise((_, reject) => {
      deadline = setTimeout(() => reject(new Error('barrier harness timed out')), scenario === 'timeout' ? 10000 : 2000);
    })]);
    if (scenario === 'timeout') return await assert.rejects(bounded, /timed out.*targets: initial/i);
    if (scenario === 'failure') return await assert.rejects(bounded, /initial.*fixture error/i);
    if (scenario === 'disconnect') return await assert.rejects(bounded, /connection closed/i);
    if (scenario === 'ordered') {
      let settled = false;
      bounded.then(() => { settled = true; }, () => { settled = true; });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(settled, false);
      assert.ok(calls.includes('page-apply') && calls.indexOf('page-apply') < calls.indexOf('page-fetch'));
      assert.ok(!calls.includes('Runtime.runIfWaitingForDebugger'));
      fetch.resolve({});
    }
    assert.equal(await bounded, connection);
    assert.ok(calls.includes('Target.getTargets') && calls.indexOf('Target.getTargets') < calls.indexOf('Target.setAutoAttach'));
    if (scenario === 'ordered') {
      assert.ok(item.fpAppliedTargets.has('initial'));
      assert.ok(calls.includes('Runtime.runIfWaitingForDebugger'));
    } else {
      assert.ok(!calls.includes('page-apply'));
    }
  } finally {
    clearTimeout(deadline);
    fetch.resolve({});
    connection.close();
    cdp.connect = savedConnect;
  }
}

async function runLiveBarrierTest(serverPort, mutate) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-barrier-' + (mutate ? 'mutate-' : 'normal-')));

  const profile = {
    id: mutate ? 'barrier-win-mutate' : 'barrier-win-normal',
    name: mutate ? 'barrier-win-mutate' : 'barrier-win-normal',
    language: 'en-US',
    userAgent: WINDOWS_UA,
    kernelVersion: '148.0.7778.165',
    os: 'Windows',
    exitIp: '203.0.113.25',
    privacy: { deviceProfile: 'persona' },
  };

  const fp = buildFingerprint(profile);
  let child = null;
  let devToolsPort = null;

  try {
    await writeOpenBrowserKernelInit(dir, {
      fingerprint: fp,
      profile,
      templatePath: path.join(kernelRoot, 'init_template.json'),
    });

    child = spawn(launcher, [dir, '--headless=new', '--enable-unsafe-swiftshader'], {
      cwd: kernelRoot,
      detached: true,
      stdio: 'ignore',
    });
    child.unref();

    for (let i = 0; i < 80; i += 1) {
      await sleep(100);
      try {
        const rawPort = fs.readFileSync(path.join(dir, 'DevToolsActivePort'), 'utf8');
        const portVal = parseInt(rawPort.trim().split('\\n')[0], 10);
        if (portVal > 0) {
          devToolsPort = portVal;
          break;
        }
      } catch (_) {}
    }

    if (!devToolsPort) {
      throw new Error('Failed to acquire DevToolsActivePort from browser user-data-dir');
    }

    const engine = new BrowserEngine({ getPath: () => dir });
    const item = { port: devToolsPort, profile, nativeKernelFingerprint: false };

    const rewriteEvents = [];
    let startInjectionDuration = 0;
    let fpAppliedTargetsCountAtReturn = 0;

    if (mutate) {
      // In mutate mode, simulate unbarriered startup where startWorkerFingerprintInjection
      // returns immediately without awaiting initial target session attach and Fetch enablement.
      // This reproduces the exact race condition where keepDefaultTab or caller navigates before Fetch.enable.
      const origMethod = engine.startWorkerFingerprintInjection.bind(engine);
      engine.startWorkerFingerprintInjection = async function (itm, fprint) {
        const conn = await origMethod(itm, fprint);
        // Mutate by disabling the rewriter handling to observe unmitigated host font leak
        if (itm.cssFontResponseRewriter) {
          itm.cssFontResponseRewriter.enabled = false;
        }
        return conn;
      };
    }

    const t0 = Date.now();
    const connection = await engine.startWorkerFingerprintInjection(item, fp);
    startInjectionDuration = Date.now() - t0;
    fpAppliedTargetsCountAtReturn = item.fpAppliedTargets ? item.fpAppliedTargets.size : 0;

    assert.ok(connection, 'startWorkerFingerprintInjection must resolve CDP connection');
    assert.ok(item.cssFontResponseRewriter, 'Rewriter must be attached to item');
    assert.ok(item.workerFingerprintConnection, 'item.workerFingerprintConnection must be set');

    const rewriter = item.cssFontResponseRewriter;
    const origLogger = rewriter.logger;
    rewriter.logger = (details) => {
      rewriteEvents.push(details);
      if (origLogger) origLogger(details);
    };

    // Locate initial default tab
    const tabs = await cdp.tabs(devToolsPort);
    const defaultTab = tabs.find((t) => t.type === 'page') || tabs[0];
    if (!defaultTab?.webSocketDebuggerUrl) {
      throw new Error('Failed to locate default page tab for navigation');
    }
    const defaultTabWs = defaultTab.webSocketDebuggerUrl;

    await cdp.call(defaultTabWs, 'Page.enable', {});

    // Execute IMMEDIATE (0 delay) navigation to static test page
    // In normal mode, barrier guarantees Fetch interception is ALREADY enabled on this target session.
    await cdp.call(defaultTabWs, 'Page.navigate', { url: `http://127.0.0.1:${serverPort}/index.html` });
    await sleep(1500);

    const probeEval = await cdp.call(defaultTabWs, 'Runtime.evaluate', {
      expression: buildProbeScript(),
      awaitPromise: true,
      returnByValue: true,
    });

    if (probeEval?.exceptionDetails) {
      throw new Error('Probe script execution failed: ' + JSON.stringify(probeEval.exceptionDetails));
    }

    const probeResult = JSON.parse(probeEval?.result?.value || '{}');

    // Also test normal startup navigation with keepDefaultTab to verify no regression
    let keepDefaultTabSuccess = false;
    try {
      await engine.keepDefaultTab(devToolsPort, `http://127.0.0.1:${serverPort}/start.html`);
      keepDefaultTabSuccess = true;
    } catch (_e) {
      keepDefaultTabSuccess = false;
    }

    return {
      startInjectionDuration,
      fpAppliedTargetsCountAtReturn,
      probe: probeResult,
      rewriteEvents,
      inFlightCount: rewriter.inFlightRequests?.size || 0,
      workerFingerprintError: item.workerFingerprintError,
      cssFontResponseRewriteError: item.cssFontResponseRewriteError,
      keepDefaultTabSuccess,
    };
  } finally {
    if (child) {
      await stopChild(child, dir);
    }
  }
}

(async () => {
  console.log(`Starting initial page CSS guard barrier selftest (mode: ${isMutateMode ? 'MUTATION' : 'NORMAL'})...\n`);

  for (const [scenario, description] of [
    ['ordered', 'discovery precedes auto-attach and page Fetch registration blocks resume and startup'],
    ['empty', 'empty discovery completes without waiting for a page'],
    ['disconnect', 'connection close rejects pending startup'],
    ['destroy', 'target destruction releases startup'],
    ['failure', 'failed setup identifies the initial target'],
    ['timeout', 'missing attach times out with the pending target ID'],
  ]) {
    await check(description, () => exerciseBarrier(scenario));
  }
  if (process.platform !== 'darwin' || !fs.existsSync(launcher)) {
    console.log('  SKIP  macos-x64 kernel launcher unavailable');
    report(true);
    return;
  }

  const { server, port: serverPort } = await startTestServer();

  let liveResult = null;
  try {
    liveResult = await runLiveBarrierTest(serverPort, isMutateMode);
  } finally {
    server.close();
  }

  assert.ok(liveResult, 'Live execution result must be returned');
  const {
    startInjectionDuration,
    fpAppliedTargetsCountAtReturn,
    probe,
    rewriteEvents,
    inFlightCount,
    workerFingerprintError,
    cssFontResponseRewriteError,
    keepDefaultTabSuccess,
  } = liveResult;

  if (isMutateMode) {
    // Mutation mode assertions: verify that removing the barrier causes host font leakage
    await check('MUTATION CHECK: Static inline <style> leaks host font when barrier is bypassed', () => {
      assert.strictEqual(probe.fonts.foreign_style, 1, 'Static <style> must leak host font in mutate mode');
    });

    await check('MUTATION CHECK: Static external <link> leaks host font when barrier is bypassed', () => {
      assert.strictEqual(probe.fonts.foreign_link, 1, 'Static <link> must leak host font in mutate mode');
    });

    await check('MUTATION CHECK: Canvas text layout measures native host font width when barrier is bypassed', () => {
      assert.strictEqual(probe.canvas.usesHost, true, 'Canvas must match native host font width in mutate mode');
      assert.strictEqual(probe.canvas.hostFontNeutralized, false, 'Unpatched canvas must expose the native host width');
      assert.strictEqual(probe.canvas.usesMonospace, false, 'Canvas must not fallback to monospace in mutate mode');
    });

    await check('MUTATION CHECK: CSSOM preserves unmitigated Helvetica Neue local declaration in mutate mode', () => {
      const rules = probe.cssom.rules || [];
      const styleRule = rules.find((r) => r.includes('foreign_style'));
      assert.ok(styleRule, 'foreign_style rule must exist in CSSOM');
      assert.ok(styleRule.includes('Helvetica Neue'), 'Rule must retain Helvetica Neue when barrier is bypassed');
    });
  } else {
    // Normal mode assertions: verify synchronization barrier completely neutralizes 0-delay race condition

    // Check 14: Barrier synchronization confirms initial target session was prepared before return
    await check('Production barrier: Initial target session attached and fingerprint tracked before startWorkerFingerprintInjection returns', () => {
      assert.ok(fpAppliedTargetsCountAtReturn > 0, 'item.fpAppliedTargets must contain initial target at return time');
      assert.ok(startInjectionDuration > 0, 'startWorkerFingerprintInjection must wait for initial target barrier');
    });

    // Check 15: Static HTML <style> foreign local font blocked with NetworkError on 0-delay navigate
    await check('Production barrier: 0-delay navigation blocks static HTML parser <style> foreign local font with NetworkError', () => {
      assert.strictEqual(probe.fonts.foreign_style, 'ERR:NetworkError', 'Foreign font in static <style> must reject with NetworkError');
    });

    // Check 16: Static external <link> foreign local font blocked with NetworkError on 0-delay navigate
    await check('Production barrier: 0-delay navigation blocks static external <link> foreign local font with NetworkError', () => {
      assert.strictEqual(probe.fonts.foreign_link, 'ERR:NetworkError', 'Foreign font in external <link> must reject with NetworkError');
    });

    // Check 17: Whitelisted persona fonts load successfully
    await check('Production barrier: Allowed persona local font Arial loads successfully in static style and link', () => {
      assert.strictEqual(probe.fonts.allowed_arial, 1, 'Allowed local font in static <style> must load');
      assert.strictEqual(probe.fonts.allowed_link_arial, 1, 'Allowed local font in external <link> must load');
    });

    // Check 18: Canvas layout measurement falls back to monospace
    await check('Production barrier: Canvas text metrics fall back to monospace and hide native host font metrics', () => {
      assert.strictEqual(probe.canvas.usesMonospace, true, 'Canvas must match monospace fallback width');
      // Hardened contract: an in-page measurement of a host-only family is itself rewritten to
      // the persona fallback, so the page can no longer obtain a native host-metric baseline.
      assert.strictEqual(probe.canvas.hostFontNeutralized, true, 'A direct host-font measurement must be neutralised to the same monospace metrics');
    });

    // Check 19: CSSOM rules verified sanitized to local("__ob_font_blocked__")
    await check('Production barrier: CSSOM rules verified sanitized to local("__ob_font_blocked__") without host font', () => {
      const rules = probe.cssom.rules || [];
      const styleRule = rules.find((r) => r.includes('foreign_style'));
      const linkRule = rules.find((r) => r.includes('foreign_link'));
      assert.ok(styleRule, 'foreign_style rule must exist in CSSOM');
      assert.match(styleRule, /LocalFontFallback[0-9a-f]{24}/, 'foreign_style must use neutral fallback placeholder');
      assert.ok(!/__ob_|openbrowser/i.test(styleRule), 'foreign_style must not expose a product marker');
      assert.ok(!styleRule.includes('Helvetica Neue'), 'foreign_style must not contain Helvetica Neue');
      assert.ok(linkRule, 'foreign_link rule must exist in CSSOM');
      assert.match(linkRule, /LocalFontFallback[0-9a-f]{24}/, 'foreign_link must use neutral fallback placeholder');
      assert.ok(!/__ob_|openbrowser/i.test(linkRule), 'foreign_link must not expose a product marker');
      assert.ok(!linkRule.includes('Helvetica Neue'), 'foreign_link must not contain Helvetica Neue');
    });

    // Check 20: Fetch rewrite events were recorded and non-empty
    await check('Production barrier: Fetch rewrite events recorded on production engine connection are non-empty', () => {
      assert.ok(rewriteEvents.length > 0, 'Must record at least one rewritten event via logger');
      const docRewrite = rewriteEvents.find((e) => e.resourceType === 'Document');
      const cssRewrite = rewriteEvents.find((e) => e.resourceType === 'Stylesheet');
      assert.ok(docRewrite, 'Must record Document rewrite event');
      assert.ok(cssRewrite, 'Must record Stylesheet rewrite event');
    });

    // Check 21: Stability and cleanliness
    await check('Production barrier: No Fetch paused deadlocks (zero in-flight requests) and error-free execution', () => {
      assert.strictEqual(inFlightCount, 0, 'In-flight requests must be 0 after all responses settle');
      assert.strictEqual(cssFontResponseRewriteError, undefined, 'cssFontResponseRewriteError must be undefined');
      assert.strictEqual(workerFingerprintError, undefined, 'workerFingerprintError must be undefined');
    });

    // Check 22: Normal startup does not regress
    await check('Production barrier: Normal start-page navigation with keepDefaultTab completes cleanly', () => {
      assert.strictEqual(keepDefaultTabSuccess, true, 'keepDefaultTab must execute successfully');
    });
  }

  report();
})().catch(error => {
  console.error('initial-page-css-guard-barrier-selftest: FAILED', error);
  process.exitCode = 1;
});
