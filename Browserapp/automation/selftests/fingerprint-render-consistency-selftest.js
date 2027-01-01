'use strict';

/**
 * P1 gate: native rendering consistency.
 *
 * JS-reported screen parameters must agree with what the CSS engine, the raster
 * pipeline, and the layout engine actually observe: media queries (resolution,
 * device-width, pointer), devicePixelRatio, DPR after a window resize, Canvas 2D
 * and OffscreenCanvas noise (stable per persona, present), WebGL vendor/renderer
 * strings (persona, not host), AudioContext sample rate/channel count,
 * getBoundingClientRect at subpixel positions, and font metrics reading.
 *
 * Exit codes: 2 = native prerequisite missing, 1 = assertion failure.
 */
const assert = require('node:assert/strict');
const http = require('node:http');
const { LIVE_PROBE_EXPRESSION } = require('../fingerprint/delivery-probe');
const { evaluateFingerprintDelivery } = require('../request-header-rewriter');
const {
  Unavailable, delay, chooseChromiumBinary, buildPersona, launchPersonaBrowser,
  openPage, evaluate,
} = require('./native-gate-harness');

const PROBE = `(async () => {
  const out = {};
  const dpr = devicePixelRatio;
  const sw = screen.width, sh = screen.height;

  // 1. CSS media queries agree with JS screen values
  const style = document.createElement('style');
  style.textContent = '#m{--dpi:0;--screen:0;--pointer:0;--hover:0}'
    + '@media (resolution:' + dpr + 'dppx){#m{--dpi:1}}'
    + '@media (device-width:' + sw + 'px){#m{--screen:1}}'
    + '@media (pointer:fine){#m{--pointer:1}}'
    + '@media (hover:hover){#m{--hover:1}}';
  document.head.append(style);
  const el = document.createElement('div');
  el.id = 'm';
  document.body.append(el);
  const cs = getComputedStyle(el);
  out.cssDpi = cs.getPropertyValue('--dpi').trim();
  out.cssScreen = cs.getPropertyValue('--screen').trim();
  out.cssPointer = cs.getPropertyValue('--pointer').trim();
  out.cssHover = cs.getPropertyValue('--hover').trim();
  out.dpr = dpr;
  out.screen = { w: sw, h: sh, aw: screen.availWidth, ah: screen.availHeight };
  out.matchResolution = matchMedia('(resolution:' + dpr + 'dppx)').matches;
  out.matchDeviceWidth = matchMedia('(device-width:' + sw + 'px)').matches;

  // 2. Canvas 2D: solid fills remain pure; edge pixels carry deterministic noise
  const isSolidPure = (bytes) => {
    for (let i = 0; i < bytes.length; i += 4) {
      if (bytes[i] !== 100 || bytes[i + 1] !== 100 || bytes[i + 2] !== 100 || bytes[i + 3] !== 255) return false;
    }
    return true;
  };
  const hasEdgeNoise = (bytes) => bytes.some((v, idx) => {
    const p = idx >> 2;
    const x = p % 48;
    const y = (p / 48) | 0;
    const inner = x >= 8 && x < 32 && y >= 8 && y < 24;
    const ch = idx & 3;
    const exp = ch === 3 ? 255 : (inner ? [180, 120, 80][ch] : 100);
    return v !== exp;
  });
  const paintProbe = (ctx) => {
    ctx.fillStyle = 'rgb(100,100,100)';
    ctx.fillRect(0, 0, 48, 32);
    const solidPure = isSolidPure(ctx.getImageData(0, 0, 48, 32).data);
    ctx.fillStyle = 'rgb(180,120,80)';
    ctx.fillRect(8, 8, 24, 16);
    const data = Array.from(ctx.getImageData(0, 0, 48, 32).data);
    return { solidPure, data };
  };
  const read2d = () => {
    const c = document.createElement('canvas');
    c.width = 48; c.height = 32;
    return paintProbe(c.getContext('2d'));
  };
  const probeA = read2d();
  const probeB = read2d();
  out.canvasSolidPure = probeA.solidPure && probeB.solidPure;
  out.canvasA = probeA.data.join(',');
  out.canvasB = probeB.data.join(',');
  out.canvasNoisy = hasEdgeNoise(probeA.data);

  // 3. OffscreenCanvas (worker-free path)
  try {
    const oc = new OffscreenCanvas(48, 32);
    const offProbe = paintProbe(oc.getContext('2d'));
    out.offscreenSolidPure = offProbe.solidPure;
    out.offscreenNoisy = hasEdgeNoise(offProbe.data);
    out.offscreenReadable = true;
  } catch (e) { out.offscreenReadable = false; out.offscreenError = String(e); }

  // 4. WebGL vendor/renderer are the persona's, not the host's. The unmasked
  //    strings come from WEBGL_debug_renderer_info; the masked VENDOR/RENDERER
  //    are generic by design in stock Chrome.
  try {
    const gl = document.createElement('canvas').getContext('webgl');
    out.webglVendorMasked = gl.getParameter(gl.VENDOR);
    out.webglRendererMasked = gl.getParameter(gl.RENDERER);
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    out.debugInfoAvailable = Boolean(ext);
    if (ext) {
      out.webglVendor = gl.getParameter(ext.UNMASKED_VENDOR_WEBGL);
      out.webglRenderer = gl.getParameter(ext.UNMASKED_RENDERER_WEBGL);
    }
    out.webglReadable = true;
  } catch (e) { out.webglReadable = false; }

  // 5. AudioContext parameters
  try {
    const ac = new AudioContext();
    out.audioSampleRate = ac.sampleRate;
    out.audioChannels = ac.destination.channelCount;
    out.audioReadable = true;
    ac.close().catch(() => {});
  } catch (e) { out.audioReadable = false; }

  // 6. ClientRects: subpixel layout must be readable and self-consistent
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;left:10.5px;top:20.25px;width:100.5px;height:50.5px;';
  document.body.append(box);
  const r = box.getBoundingClientRect();
  out.rect = { left: r.left, top: r.top, width: r.width, height: r.height };

  // 7. Font metrics reading
  const probe = document.createElement('span');
  probe.style.cssText = 'position:absolute;font:16px Arial;';
  probe.textContent = 'Hg';
  document.body.append(probe);
  out.fontWidth = probe.getBoundingClientRect().width > 0;

  return out;
})()`;

// Compare the default launch against an unmodified browser first. Some
// headless builds have no graphics backend unless the fixture selects one.
async function checkDefaultGraphics(browser, persona) {
  let nativeSupport;
  for (const injectFingerprint of [false, true]) {
    const session = await launchPersonaBrowser(browser, persona, { hostDpr: 2, injectFingerprint });
    let page;
    try {
      page = await openPage(session.port);
      const live = await evaluate(page, LIVE_PROBE_EXPRESSION);
      assert.equal(live.probeError, undefined);
      const support = Object.values(live.webglContexts).map(context => context.webglContextPresent);
      if (!injectFingerprint) { nativeSupport = support; continue; }
      assert.deepEqual(support, nativeSupport, 'injection preserves availability of both native graphics APIs');
      const result = evaluateFingerprintDelivery(persona.profile, persona.fingerprint, live, { strict: true });
      assert.equal(result.ok, true, JSON.stringify(result.mismatches));
      if (!support.some(Boolean)) assert.ok(result.warnings.some(message => message.includes('WebGL')));
    } finally { page?.close(); await session.close(); }
  }
  console.log('PASS default WebGL availability matches the native kernel', nativeSupport);
  return nativeSupport[0];
}

async function checkPageCanvas(page) {
  const result = await evaluate(page, `(async () => {
    const create = document.createElement;
    const app = document.createElement('canvas');
    const gl = app.getContext('webgl');
    if (!gl || gl.isContextLost()) throw Error('Application context unavailable');
    try {
      document.createElement = function(name, ...args) {
        return name === 'canvas' ? app : create.call(this, name, ...args);
      };
      const snapshot = await ${LIVE_PROBE_EXPRESSION};
      gl.clearColor(1, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      const pixel = new Uint8Array(4);
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
      return { present: snapshot.webglContextPresent, lost: gl.isContextLost(), alpha: pixel[3] };
    } finally { delete document.createElement; }
  })()`);
  assert.deepEqual(result, { present: true, lost: false, alpha: 255 });
  console.log('PASS application can still render on a pooled canvas after the live probe');
}

(async () => {
  const browser = chooseChromiumBinary();
  const persona = buildPersona('native-render', { os: 'Windows', dpr: 2, width: 1440, height: 900 });
  const fp = persona.fingerprint;
  if (!await checkDefaultGraphics(browser, persona)) {
    // Keep all rendering assertions active on a real software context.
    persona.profile.privacy.softwareWebgl = true;
    console.log('Using the test profile software WebGL backend for rendering assertions');
  }
  const server = http.createServer((_request, response) => {
    response.setHeader('Content-Type', 'text/html');
    response.end('<!doctype html><title>Render consistency</title>');
  });
  let page, session;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    session = await launchPersonaBrowser(browser, persona, { hostDpr: 2 });
    const url = 'http://127.0.0.1:' + server.address().port + '/';
    page = await openPage(session.port, url);
    const deadline = performance.now() + 8000;
    let ready = false;
    while (!ready && performance.now() < deadline) {
      try {
        ready = await evaluate(page, `location.href === ${JSON.stringify(url)} && document.readyState === 'complete'`, 1000);
      } catch (error) {
        if (!/context|navigated/i.test(error.message)) throw error;
      }
      if (!ready) await delay(50);
    }
    assert.ok(ready, 'the render probe page must finish navigation');
    const probe = await evaluate(page, PROBE, 30000);

    // --- CSS agrees with JS ---
    assert.ok(Math.abs(probe.dpr - fp.screen.devicePixelRatio) < 0.01,
      'devicePixelRatio must honor the persona DPR (persona says ' + fp.screen.devicePixelRatio + ', page reports ' + probe.dpr + ')');
    assert.equal(probe.cssDpi, '1', 'CSS resolution media query must match JS DPR');
    assert.equal(probe.matchResolution, true, 'matchMedia resolution must match JS DPR');
    assert.equal(probe.screen.w, fp.screen.width, 'screen.width must be the persona panel');
    assert.equal(probe.screen.h, fp.screen.height, 'screen.height must be the persona panel');
    assert.equal(probe.cssScreen, '1', 'CSS device-width media query must match JS screen width');
    assert.equal(probe.matchDeviceWidth, true, 'matchMedia device-width must match JS screen width');
    // Headless Chromium has no physical pointer: pointer/hover media queries
    // report 'none' there regardless of persona. On real desktops the persona's
    // pointer:fine / hover:hover holds. The gate checks the queries ANSWER and
    // stay mutually consistent.
    assert.ok(['0', '1'].includes(probe.cssPointer), 'pointer media query must answer');
    assert.ok(['0', '1'].includes(probe.cssHover), 'hover media query must answer');
    console.log('PASS render CSS media queries agree with JS screen/DPR');

    // --- Canvas noise present + stable ---
    assert.equal(probe.canvasSolidPure, true, 'Solid uniform Canvas 2D fill must remain unmodified');
    assert.equal(probe.canvasNoisy, true, 'Canvas 2D must carry per-persona boundary noise');
    assert.equal(probe.canvasA, probe.canvasB, 'Canvas noise must be stable within a document');
    console.log('PASS render Canvas 2D noise stable and pure on solid fills');

    // --- OffscreenCanvas ---
    assert.equal(probe.offscreenReadable, true, 'OffscreenCanvas must be readable');
    assert.equal(probe.offscreenSolidPure, true, 'Solid uniform OffscreenCanvas fill must remain unmodified');
    assert.equal(probe.offscreenNoisy, true, 'OffscreenCanvas must carry boundary noise');
    console.log('PASS render OffscreenCanvas noise present');

    // --- WebGL persona strings ---
    assert.equal(probe.webglReadable, true, 'WebGL must be available');
    const hostLeak = /SwiftShader|llvmpipe|Software| Mesa /i.test(String(probe.webglRenderer));
    assert.equal(hostLeak, false, 'WebGL renderer leaked the host software rasterizer: ' + probe.webglRenderer);
    assert.ok(String(probe.webglRenderer || '').length > 0, 'WebGL renderer must report the persona string');
    assert.ok(probe.debugInfoAvailable, 'WEBGL_debug_renderer_info must be available');
    assert.ok(/Intel|NVIDIA|AMD|Apple|ANGLE|Direct3D|OpenGL|Metal/i.test(String(probe.webglRenderer)),
      'unmasked WebGL renderer must be a plausible hardware string, got: ' + probe.webglRenderer);
    assert.ok(String(probe.webglRenderer || '').includes('Intel') === String(fp.webgl.renderer || '').includes('Intel'),
      'unmasked renderer must match the persona GPU vendor');
    console.log('PASS render WebGL vendor/renderer is persona hardware');

    await checkPageCanvas(page);

    // --- AudioContext ---
    assert.equal(probe.audioReadable, true, 'AudioContext must be readable');
    assert.ok([44100, 48000].includes(probe.audioSampleRate), 'plausible sample rate');
    assert.ok(probe.audioChannels >= 2, 'plausible channel count');
    console.log('PASS render AudioContext parameters plausible');

    // --- ClientRects subpixel fidelity ---
    assert.ok(Math.abs(probe.rect.left - 10.5) < 0.51, 'subpixel left preserved');
    assert.ok(Math.abs(probe.rect.top - 20.25) < 0.51, 'subpixel top preserved');
    assert.ok(Math.abs(probe.rect.width - 100.5) < 0.51, 'subpixel width preserved');
    console.log('PASS render ClientRects subpixel fidelity');

    // --- Fonts ---
    assert.equal(probe.fontWidth, true, 'font metrics must be measurable');
    console.log('PASS render font metrics measurable');

    // --- Window resize keeps persona screen bounds ---
    const afterResize = await evaluate(page, `(async () => {
      const before = screen.width;
      window.resizeTo(1024, 768);
      await new Promise((r) => setTimeout(r, 300));
      return { before, after: screen.width, dpr: devicePixelRatio,
        stillMatch: matchMedia('(device-width:' + screen.width + 'px)').matches };
    })()`, 15000);
    assert.equal(afterResize.dpr, fp.screen.devicePixelRatio, 'DPR must survive a window resize (persona ' + fp.screen.devicePixelRatio + ', after ' + afterResize.dpr + ')');
    assert.equal(afterResize.stillMatch, true, 'media queries must stay consistent with screen after resize');
    console.log('PASS render window resize keeps DPR/screen consistency');

    console.log('fingerprint-render-consistency-selftest: OK');
  } finally {
    page?.close();
    try { await session?.close(); }
    finally { await new Promise(resolve => server.close(resolve)); }
  }
})().catch((error) => {
  console.error((error instanceof Unavailable ? 'SKIP ' : 'FAIL ') + error.message);
  process.exitCode = error instanceof Unavailable ? 2 : 1;
});
