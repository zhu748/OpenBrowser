'use strict';

/**
 * P0 gate: concurrent identity isolation.
 *
 * Two browser sessions with different personas run side by side. Neither may
 * observe the other's identity through any shared surface: JS identity, request
 * headers, and Canvas noise. Also verifies the same profile restarted keeps its
 * identity (stability across relaunch), and that a randomized re-roll changes
 * the expected fields while the UA string itself is NOT required to be unique.
 *
 * Exit codes: 2 = native prerequisite missing, 1 = assertion failure.
 */
const assert = require('node:assert/strict');
const http = require('node:http');
const cdp = require('../../cdp');
const { regionalFormatSource, verifyRegionalFormats } = require('./region-format-probe');
const {
  Unavailable, delay, entrySnapshotSource, chooseChromiumBinary, buildPersona,
  launchPersonaBrowser, openPage, evaluate, verifyIdentity,
} = require('./native-gate-harness');

const PAGE = `<!doctype html><script>
  globalThis.first = { ...${entrySnapshotSource}, formats: ${regionalFormatSource} };
  if (window !== parent) {
    const origin = 'http://127.0.0.1:' + location.port;
    addEventListener('message', event => {
      if (event.origin === origin && event.source === parent && event.data === 'read') {
        parent.postMessage(${regionalFormatSource}, origin);
      }
    });
    parent.postMessage(first.formats, origin);
  }
</script>`;

// Serialized in each of two tabs. The iframe site may share a renderer
// across both tabs, even when their top-level documents do not.
function readFrame() {
  const childOrigin = 'http://localhost:' + location.port;
  let frame = document.querySelector('iframe');
  return new Promise(resolve => {
    function receive(event) {
      if (event.origin !== childOrigin || event.source !== frame.contentWindow) return;
      removeEventListener('message', receive);
      resolve(event.data);
    }
    addEventListener('message', receive);
    if (frame) return frame.contentWindow.postMessage('read', childOrigin);
    frame = document.createElement('iframe');
    frame.src = childOrigin + '/frame';
    document.body.appendChild(frame);
  });
}

async function verifyFrameRelease(session, origin, locale) {
  const first = await openPage(session.port);
  let target, second;
  try {
    target = await cdp.newTab(session.port, origin + '/regional');
    second = await cdp.connect(target.webSocketDebuggerUrl);
    let loaded;
    for (let n = 0; n < 80 && !loaded; n++) {
      loaded = await evaluate(second, '!!globalThis.first && !!document.body').catch(() => false);
      if (!loaded) await delay(75);
    }
    assert.ok(loaded, 'second document did not load');
    const read = page => evaluate(page, `(${readFrame})()`, 10000);
    verifyRegionalFormats(await read(first), locale, 'first frame');
    verifyRegionalFormats(await read(second), locale, 'second frame');
    await evaluate(first, "document.querySelector('iframe').remove()");
    await delay(200);
    const deadline = Date.now() + 2000;
    do {
      const value = await read(second);
      if (value.actual.dateLocale === locale || Date.now() >= deadline) {
        verifyRegionalFormats(value, locale, 'surviving frame');
        break;
      }
      await delay(50);
    } while (true);
    console.log('PASS isolation surviving cross-site frame keeps regional formats');
  } finally {
    first.close();
    second?.close();
    if (target) await cdp.closeTab(session.port, target.id);
  }
}

const CANVAS_PROBE = `(async () => {
  const canvas = document.createElement('canvas');
  canvas.width = 64; canvas.height = 48;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = 'rgb(90,90,90)';
  ctx.fillRect(0, 0, 64, 48);
  const read = () => ctx.getImageData(0, 0, 64, 48).data;
  const solid = read().every((value, i) => value === (i % 4 === 3 ? 255 : 90));
  ctx.fillStyle = 'rgb(180,120,80)';
  for (let x = 0; x < 64; x += 4) ctx.fillRect(x, 0, 2, 48);
  return { solid, edges: read().join(',') };
})()`;

(async () => {
  const browser = chooseChromiumBinary();
  const server = http.createServer((request, response) => {
    if (request.url.startsWith('/echo')) {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify(request.headers));
    } else { response.setHeader('Content-Type', 'text/html'); response.end(PAGE); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;

  try { await exercise(browser, origin); }
  finally { await new Promise(resolve => server.close(resolve)); }
})().catch((error) => {
  console.error((error instanceof Unavailable ? 'SKIP ' : 'FAIL ') + error.message);
  process.exitCode = error instanceof Unavailable ? 2 : 1;
});

async function exercise(browser, origin) {
  const specA = { os: 'Windows', network: { rtt: 111, downlink: 1.1, effectiveType: '3g' },
    timezone: 'America/New_York', languages: ['fr-CA', 'de-DE', 'en'] };
  const personaA = buildPersona('native-iso-a', specA);
  const personaB = buildPersona('native-iso-b', { os: 'macOS', network: { rtt: 222, downlink: 2.2, effectiveType: '4g' }, timezone: 'Europe/Berlin', languages: ['de-DE', 'en-US'] });
  const fpA = personaA.fingerprint, fpB = personaB.fingerprint;

  const readIdentity = async (session, tag) => {
    const page = await openPage(session.port, origin + '/?session=' + tag);
    try {
      let snap = null;
      for (let i = 0; i < 60; i += 1) {
        snap = await evaluate(page, 'globalThis.first || null', 5000).catch(() => null);
        if (snap) break;
        await delay(150);
      }
      assert.ok(snap, tag + ' produced no first read');
      verifyRegionalFormats(snap.formats, session.item.fingerprint.languages[0], tag);
      const canvas = await evaluate(page, CANVAS_PROBE, 15000);
      const echo = await evaluate(page, `fetch('/echo?s=' + ${JSON.stringify(tag)}, { headers: { 'x-test-session': ${JSON.stringify(tag)} } }).then(r => r.json())`, 15000);
      assert.equal(canvas.solid, true, tag + ' uniform Canvas fill stays exact');
      return { snap, canvas: canvas.edges, echo };
    } finally { page.close(); }
  };

  // ---- Both sessions live at the same time ----
  const sessionA = await launchPersonaBrowser(browser, personaA);
  let sessionB, originalCanvas;
  try {
    sessionB = await launchPersonaBrowser(browser, personaB);

    const a = await readIdentity(sessionA, 'A');
    const b = await readIdentity(sessionB, 'B');
    originalCanvas = a.canvas;

    verifyIdentity(a.snap, fpA, 'concurrent-A');
    verifyIdentity(b.snap, fpB, 'concurrent-B');
    console.log('PASS isolation concurrent JS identity A/B');

    assert.equal(a.echo['user-agent'], fpA.userAgent, 'A request UA');
    assert.equal(b.echo['user-agent'], fpB.userAgent, 'B request UA');
    assert.notEqual(a.echo['user-agent'], b.echo['user-agent'], 'concurrent sessions must not share a UA');
    console.log('PASS isolation concurrent request headers A/B');

    assert.notEqual(a.canvas, b.canvas, 'concurrent Canvas noise must differ between personas');
    console.log('PASS isolation concurrent Canvas noise A/B');

    // Cross-check: A's snap must not match B's fingerprint fields.
    assert.notEqual(a.snap.platform, fpB.platform, 'A leaked B platform');
    assert.notEqual(a.snap.connection.rtt, fpB.connection.rtt, 'A leaked B network rtt');
    assert.notEqual(a.snap.timezone, fpB.timezone, 'A leaked B timezone');

    // Re-read A after B was active: A's identity must be unchanged (no drift).
    const a2 = await readIdentity(sessionA, 'A2');
    verifyIdentity(a2.snap, fpA, 'concurrent-A-recheck');
    assert.equal(a2.canvas, a.canvas, 'A Canvas noise must stay stable while B runs');
    console.log('PASS isolation A unchanged after B activity');
    await verifyFrameRelease(sessionA, origin, specA.languages[0]);
  } finally {
    await sessionA.close().catch(() => {});
    await sessionB?.close().catch(() => {});
  }

  // ---- Same profile restarted: identity stable ----
  {
    const again = buildPersona('native-iso-a', specA);
    assert.equal(again.fingerprint.userAgent, fpA.userAgent, 'same seed must rebuild the same UA');
    assert.equal(again.fingerprint.connection.rtt, fpA.connection.rtt, 'same seed must rebuild the same network persona');
    const session = await launchPersonaBrowser(browser, again);
    try {
      const { snap, canvas } = await readIdentity(session, 'restart');
      verifyIdentity(snap, fpA, 'restart');
      assert.equal(canvas, originalCanvas, 'stable boundary pixels across restart');
      console.log('PASS isolation restart keeps saved identity');
    } finally {
      await session.close().catch(() => {});
    }
  }

  // ---- Randomized re-roll: expected fields change, UA may repeat ----
  {
    const rolled = buildPersona('native-iso-a' + '-reroll-seed', { os: 'Windows', network: { rtt: 333, downlink: 3.3, effectiveType: '2g' } });
    const changed = rolled.fingerprint.connection.rtt !== fpA.connection.rtt
      && rolled.fingerprint.connection.downlink !== fpA.connection.downlink;
    assert.ok(changed, 'a different seed/network pin must change the randomized fields');
    // The UA string itself is explicitly NOT required to be unique per roll.
    console.log('PASS isolation re-roll changes randomized fields (UA uniqueness not required)');
  }

  console.log('fingerprint-concurrent-isolation-selftest: OK');
}
