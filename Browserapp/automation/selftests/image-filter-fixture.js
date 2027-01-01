'use strict';

const assert = require('node:assert/strict');
const { gzipSync } = require('node:zlib');
const { setTimeout: delay } = require('node:timers/promises');

const limit = 16 * 1024;
const prefix = '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14">';
const suffix = '</svg>';

function imageFixture() {
  let slow;
  const held = new Set();
  function respond(req, res) {
    if (!req.url.startsWith('/test-image/')) return false;
    const kind = req.url.slice('/test-image/'.length);
    res.setHeader('Cache-Control', 'no-store');
    if (kind === 'redirect') {
      res.writeHead(302, { Location: '/test-image/redirected' });
      res.end();
      return true;
    }
    res.setHeader('Content-Type', 'image/svg+xml');
    if (kind.startsWith('held/')) {
      held.add(res);
      res.once('close', () => held.delete(res));
      res.write(prefix);
    } else if (kind === 'slow') {
      slow = res;
      res.write(prefix);
    } else if (kind === 'fixed') {
      res.end(prefix + suffix);
    } else if (kind === 'gzip-exact') {
      const body = prefix + ' '.repeat(limit - prefix.length - suffix.length) + suffix;
      const encoded = gzipSync(body, { level: 0 });
      assert.ok(encoded.length > limit);
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Content-Length', encoded.length);
      res.end(encoded);
    } else if (kind === 'gzip-large') {
      res.setHeader('Content-Encoding', 'gzip');
      res.end(gzipSync(prefix + ' '.repeat(limit) + suffix));
    } else {
      res.write(prefix);
      if (kind === 'large') res.write(' '.repeat(limit));
      res.end(suffix);
    }
    return true;
  }

  async function check(evaluate, active) {
    // Hold the first body until the other images settle. This checks ordering
    // without imposing a speed threshold on the browser or the CI runner.
    const load = name => new Promise(resolve => {
      const image = new Image();
      image.onload = () => resolve(image.naturalWidth);
      image.onerror = () => resolve(0);
      image.src = '/test-image/' + name;
      document.body.appendChild(image);
    });
    await evaluate(`globalThis.slowImage = (${load})('slow'); true`);
    try {
      for (let i = 0; i < 100 && !(slow && active()); i++) await delay(40);
      assert.ok(slow && active(), 'the first image must be in the response filter');
      const widths = await evaluate(`Promise.all(['small', 'redirect', 'large', 'gzip-large', 'gzip-exact'].map(${load}))`);
      assert.deepEqual(widths, [14, 14, 0, 0, 14], 'independent images are checked against the decoded byte limit');
      assert.ok(!slow.destroyed, 'the slow response remains in progress');
    } finally { slow?.end(suffix); }
    assert.equal(await evaluate('globalThis.slowImage'), 14);
    for (let i = 0; i < 100 && active(); i++) await delay(25);
    assert.equal(active(), 0, 'all image operations must settle');
    console.log('PASS independent image loads, redirects, gzip expansion and stream cleanup');
  }
  function releaseHeld() {
    for (const res of held) res.end(suffix);
    held.clear();
  }
  return { respond, check, limit, releaseHeld };
}

module.exports = { imageFixture };
