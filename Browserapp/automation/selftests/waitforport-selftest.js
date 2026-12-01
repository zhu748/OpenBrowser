'use strict';

// Drive the Chromium readiness wait against a fake local DevTools endpoint.

const http = require('http');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const assert = require('assert');
const { BrowserEngine } = require('../../engine.js');

const waitForEndpoint = BrowserEngine.prototype.waitForDevToolsEndpoint;

function fakeCdp() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      if (req.url === '/json/version') {
        res.writeHead(200, { 'content-type': 'application/json' });
        const port = srv.address().port;
        res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/owner`, Browser: 'Fake/1' }));
      } else { res.writeHead(404); res.end(); }
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}
const mkTmp = () => fsp.mkdtemp(path.join(os.tmpdir(), 'wfp-'));
let passed = 0;
const ok = (n, c) => { assert.ok(c, n); console.log('  PASS  ' + n); passed += 1; };

(async () => {
  // Event-driven / poll: file appears mid-wait → resolves to that port, promptly.
  {
    const srv = await fakeCdp(); const port = srv.address().port;
    const dir = await mkTmp();
    const t0 = Date.now();
    const p = waitForEndpoint(dir, 5000, null);
    setTimeout(() => fs.writeFileSync(path.join(dir, 'DevToolsActivePort'), port + '\n/devtools/browser/owner'), 150);
    try {
      const got = await p; const dt = Date.now() - t0;
      assert.deepStrictEqual(got, { port, webSocketUrl: `ws://127.0.0.1:${port}/devtools/browser/owner` });
      ok(`detected promptly after write (<600ms): ${dt}ms`, dt < 600);
    } finally { srv.close(); await fsp.rm(dir, { recursive: true, force: true }); }
  }
  // File already present at call time → immediate resolve.
  {
    const srv = await fakeCdp(); const port = srv.address().port;
    const dir = await mkTmp();
    const activeFile = path.join(dir, 'DevToolsActivePort');
    try {
      fs.writeFileSync(activeFile, port + '\n/devtools/browser/previous-owner');
      await assert.rejects(waitForEndpoint(dir, 150, null), /port was not ready/);
      ok('a reused port with a different browser path is rejected', true);
      fs.writeFileSync(activeFile, String(port));
      ok('accepts the legacy one-line port file', (await waitForEndpoint(dir, 5000, null)).port === port);
    } finally { srv.close(); await fsp.rm(dir, { recursive: true, force: true }); }
  }
  // Child exited before the port was ready → throws (never hangs to timeout).
  {
    const dir = await mkTmp(); let threw = false;
    try { await waitForEndpoint(dir, 5000, { exitCode: 1, signalCode: null, _startupDiagnostic: {} }); }
    catch (e) { threw = /exited before CDP/.test(e.message); }
    finally { await fsp.rm(dir, { recursive: true, force: true }); }
    ok('throws when child already exited', threw);
  }
  // spawn error surfaces immediately.
  {
    const dir = await mkTmp(); let threw = false;
    try { await waitForEndpoint(dir, 5000, { exitCode: null, _startupDiagnostic: { spawnError: 'ENOENT' } }); }
    catch (e) { threw = /could not start: ENOENT/.test(e.message); }
    finally { await fsp.rm(dir, { recursive: true, force: true }); }
    ok('throws on spawnError', threw);
  }
  // Never-appears → clean timeout error.
  {
    const dir = await mkTmp(); let threw = false;
    try { await waitForEndpoint(dir, 300, null); }
    catch (e) { threw = /port was not ready/.test(e.message); }
    finally { await fsp.rm(dir, { recursive: true, force: true }); }
    ok('times out cleanly when file never appears', threw);
  }
  {
    const dir = await mkTmp();
    let requested;
    const requestStarted = new Promise(resolve => { requested = resolve; });
    const server = http.createServer(() => requested());
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      await fsp.writeFile(path.join(dir, 'DevToolsActivePort'), String(server.address().port));
      const cancellation = new AbortController();
      const pending = assert.rejects(waitForEndpoint(dir, 3000, null, cancellation.signal), { code: 'BROWSER_START_CANCELLED' });
      await requestStarted;
      cancellation.abort(Object.assign(new Error('cancelled'), { code: 'BROWSER_START_CANCELLED' }));
      await pending;
      await assert.rejects(waitForEndpoint(dir, 70), /port was not ready/);
      ok('a stalled HTTP response is aborted on cancellation and at the deadline', true);
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await fsp.rm(dir, { recursive: true, force: true });
    }
  }
  console.log(`\nwaitforport-selftest: ${passed} checks passed.`);
  process.exit(0);
})().catch((e) => { console.error('waitforport-selftest FAILED:', e); process.exit(1); });
