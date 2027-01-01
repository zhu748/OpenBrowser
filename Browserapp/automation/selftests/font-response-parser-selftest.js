'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { PersistentConnection } = require('../../network/cdp-connection');
const { sanitizeCss, sanitizeHtml, updateCspHeaders, CssFontResponseRewriter } = require('../css-font-response-rewrite');
const { rewriteHtmlStyles, MAX_SRCDOC_DEPTH } = require('../html-font-parser');
const allowed = new Set(['arial', 'segoe ui']);
const sanitize = (css) => sanitizeCss(css, allowed, 'Blocked');

for (const css of [
  '@font-face { src: local("Other"); }',
  '@FoNt-FaCe { src: LoCaL("Other"); }',
  '@f\\6f nt-face { src: l\\6f cal("Other"); }',
  '@font-face/**/{font-family:"A}B";src:local(Other)}',
  '@media screen { @font-face {src:local("Other"),url("font.woff2")} }',
]) {
  const result = sanitize(css);
  assert.ok(result.includes('local("Blocked")'), result);
  assert.equal(sanitize(result), result, 'rewriting must be idempotent');
}
for (const css of [
  '@font-face{src:local("Arial"),local(Segoe UI),url("font.woff2")}',
  '@font-face{src:local("\\41 rial")}',
  '/* @font-face {src:local(Other)} */ a{color:red}',
  'a{content:"@font-face {src:local(Other)}"}',
  '@font-face{src:url("https://example.test/local(Other)")}',
  '@font-face{src:local("Other")',
]) assert.equal(sanitize(css), css, css);
const pathological = '@font-face' + '/* comment */'.repeat(50000) + ';';
const start = performance.now();
assert.equal(sanitize(pathological), pathological);
assert.ok(performance.now() - start < 2000, 'comment scanning must stay bounded');

const fontStyle = '@font-face{src:local("Other")}';
const rewriteHtml = (html) => sanitizeHtml(html, allowed, 'Blocked');
const unicodeScript = '<title>İstanbul</title><ScRiPt>const template="<style>' + fontStyle + '</style>";</sCrIpT>';
assert.equal(rewriteHtml(unicodeScript + '<STYLE>' + fontStyle + '</STYLE>'),
  unicodeScript + '<STYLE>' + sanitize(fontStyle) + '</STYLE>', 'Unicode case folding must preserve source offsets');
for (const html of [
  '<script>const template="<style>' + fontStyle + '</style>";</script>',
  '<!-- <style>' + fontStyle + '</style> -->',
  '<textarea><style>' + fontStyle + '</style></textarea>',
  '<script><!--<script></script><style>' + fontStyle + '</style>--></script>',
  '<style type="application/json">' + fontStyle + '</style>',
  '<div data-template=\'<style>' + fontStyle + '</style>\'></div>',
]) assert.equal(rewriteHtml(html), html, 'raw text and attributes must not be parsed as HTML elements');
for (const html of [
  '<style data-marker=">">' + fontStyle + '</style>',
  '<STYLE>' + fontStyle + '</STYLE>',
  '<link href="data:text/css,' + encodeURIComponent(fontStyle) + '" rel="stylesheet">',
  '<link rel=stylesheet href="data:text/c&#115;s;base64,' + Buffer.from(fontStyle).toString('base64') + '">',
]) assert.notEqual(rewriteHtml(html), html, html);
for (const algorithm of ['sha256', 'sha384', 'sha512']) {
  const oldHash = `'${algorithm}-${crypto.createHash(algorithm).update(fontStyle).digest('base64')}'`;
  const next = sanitize(fontStyle);
  const newHash = `'${algorithm}-${crypto.createHash(algorithm).update(next).digest('base64')}'`;
  const pairs = [{ oldContent: fontStyle, newContent: next }];
  const policy = `script-src ${oldHash}; style-src ${oldHash}; report-uri /${oldHash}`;
  const headers = [{ name: 'Content-Security-Policy', value: policy }];
  const rewritten = updateCspHeaders(headers, pairs)[0].value;
  assert.ok(rewritten.includes('script-src ' + oldHash + ';'), 'script authorization must stay unchanged');
  assert.ok(rewritten.includes('style-src ' + oldHash + ' ' + newHash));
  assert.ok(rewritten.endsWith('report-uri /' + oldHash));
  const fallback = updateCspHeaders([{ name: 'Content-Security-Policy', value: 'default-src \'self\' ' + oldHash }], pairs)[0].value;
  assert.ok(fallback.startsWith('default-src \'self\' ' + oldHash + ';'), 'default script policy must stay byte-for-byte unchanged');
  assert.ok(fallback.includes('style-src \'self\' ' + oldHash + ' ' + newHash));
  assert.equal(updateCspHeaders([{ name: 'Content-Security-Policy', value: rewritten }], pairs)[0].value, rewritten);
  const html = '<meta http-equiv="Content-Security-Policy" content="style-src ' + oldHash + '"><style>' + fontStyle + '</style>';
  assert.ok(rewriteHtml(html).includes(newHash), 'meta CSP tracks rewritten styles too');
}

async function main() {
  const disabled = new CssFontResponseRewriter({ enabled: false });
  await disabled.enable({ command() { throw new Error('disabled policy must not enable Fetch'); } });
  const cssCache = new CssFontResponseRewriter({ personaFonts: ['Arial'], blockedFont: 'PolicyA' });
  const firstRewrite = cssCache.rewriteStylesheet(fontStyle);
  assert.equal(cssCache.rewriteStylesheet(fontStyle), firstRewrite);
  assert.ok(firstRewrite.includes('PolicyA'));
  cssCache.setPersonaFonts(['Other']);
  assert.equal(cssCache.rewriteStylesheet(fontStyle), fontStyle, 'changed white lists invalidate the transform policy');
  const otherPolicy = new CssFontResponseRewriter({ personaFonts: ['Arial'], blockedFont: 'PolicyB' });
  assert.ok(otherPolicy.rewriteStylesheet(fontStyle).includes('PolicyB'), 'profiles never reuse another blocked-font identity');
  assert.notEqual(otherPolicy.rewriteStylesheet(fontStyle + 'a{color:red}'), otherPolicy.rewriteStylesheet(fontStyle));
  const event = (sessionId = 'a', extra = {}) => ({ method: 'Fetch.requestPaused', sessionId,
    params: { requestId: 'same-id', resourceType: 'Stylesheet', responseStatusCode: 200,
      request: { url: 'http://localhost/style' }, responseHeaders: [{ name: 'Content-Type', value: 'text/css' }], ...extra } });
  {
    const log = [], calls = [];
    const writer = new CssFontResponseRewriter({ logger: details => log.push(details.type) });
    const gate = Promise.withResolvers();
    const connection = { command(method, params, { sessionId }) {
      calls.push([sessionId, method]);
      if (method === 'Fetch.getResponseBody') {
        if (sessionId.startsWith('slow-')) return gate.promise;
        return { body: '' };
      }
      return {};
    } };
    const reads = Array.from({ length: writer.stylesheets.concurrency }, (_, i) =>
      writer.handleEvent(event('slow-' + i), connection));
    writer.handleEvent({ method: 'Network.requestWillBeSent', sessionId: 'obsolete',
      params: { requestId: 'network', loaderId: 'old', frameId: 'frame', type: 'Stylesheet' } });
    const obsolete = writer.handleEvent(event('obsolete', { networkId: 'network', frameId: 'frame' }), connection);
    const detached = writer.handleEvent(event('detached'), connection);
    assert.equal(writer.stylesheets.waiting.size, 2);
    // The document must not wait for a previous page's stalled stylesheets.
    await writer.handleEvent(event('document', { resourceType: 'Document',
      responseHeaders: [{ name: 'Content-Type', value: 'text/html' }] }), connection);
    assert.deepEqual(calls.slice(-2), [['document', 'Fetch.getResponseBody'], ['document', 'Fetch.continueRequest']]);
    writer.stylesheets.maxQueued = 2;
    await writer.handleEvent(event('overflow'), connection);
    assert.deepEqual(calls.at(-1), ['overflow', 'Fetch.continueRequest']);
    assert.ok(log.includes('skip-rewrite-queue'));
    writer.handleEvent({ method: 'Page.frameDetached', sessionId: 'obsolete', params: { frameId: 'frame' } });
    writer.cleanupSession('detached');
    await Promise.all([obsolete, detached]);
    assert.deepEqual(calls.filter(([id]) => id === 'obsolete' || id === 'detached'), [['obsolete', 'Fetch.failRequest']]);
    assert.equal(writer.stylesheets.waiting.size, 0);
    const resumed = writer.handleEvent(event('next'), connection);
    gate.resolve({ body: '' });
    await Promise.all([...reads, resumed]);
    assert.ok(calls.some(([id, method]) => id === 'next' && method === 'Fetch.getResponseBody'));
    assert.equal(writer.documents.active + writer.stylesheets.active + writer.operations.size, 0);
  }
  {
    const messages = [], calls = [];
    const writer = new CssFontResponseRewriter({ maxBodySize: 1234, logger: ({ type }) => messages.push(type) });
    await writer.handleEvent(event('oversized-frame'), { command: async (method, _params, options) => {
      calls.push(method);
      if (method === 'Fetch.getResponseBody') {
        assert.equal(options.maxBodyBytes, 1234);
        throw Object.assign(new Error('body too large'), { code: 'CDP_BODY_TOO_LARGE' });
      }
    } });
    assert.deepEqual(messages, ['skip-decoded-oversized']);
    assert.deepEqual(calls, ['Fetch.getResponseBody', 'Fetch.continueRequest']);
    assert.equal(writer.stylesheets.active + writer.operations.size, 0);
  }
  // A fallback error page or an SPA route can serve HTML for a favicon,
  // script or API call. Never parse those responses as page documents.
  for (const [resourceType, mime] of [
    ['Other', 'text/html'], ['Fetch', 'text/css'], ['XHR', 'application/xhtml+xml'],
    ['Script', 'text/html'], ['Image', 'text/html'], ['Stylesheet', 'text/html'],
    ['Document', 'text/css'], [undefined, 'text/html'],
  ]) {
    const calls = [], writer = new CssFontResponseRewriter();
    const pause = event('tab', { resourceType, responseHeaders: [{ name: 'Content-Type', value: mime }] });
    if (resourceType === 'Other') {
      delete pause.sessionId;
      pause.params.request.url = 'http://localhost/favicon.ico';
    }
    await writer.handleEvent(pause, { command(method) { calls.push(method); return { body: '' }; } });
    assert.deepEqual(calls, ['Fetch.continueRequest'], resourceType + ' / ' + mime);
    assert.equal(writer.operations.size + writer.inFlightRequests.size + writer.inFlightBySession.size, 0);
    assert.equal(writer.stylesheets.active + writer.documents.active + writer.stylesheetLoads.size, 0);
  }
  for (const resourceType of ['Document', 'Stylesheet']) {
    const writer = new CssFontResponseRewriter(), calls = [];
    await writer.handleEvent(event('tab', { resourceType, responseHeaders: [] }), {
      command(method) { calls.push(method); return { body: '' }; },
    });
    assert.deepEqual(calls, ['Fetch.getResponseBody', 'Fetch.continueRequest'], resourceType + ' without a MIME type');
  }
  for (const extra of [
    { responseStatusCode: 302 }, { responseStatusCode: 204 }, { request: { method: 'HEAD' } },
    { resourceType: 'Document', responseHeaders: [{ name: 'Content-Type', value: 'application/pdf' }] },
  ]) {
    const calls = [], writer = new CssFontResponseRewriter();
    await writer.handleEvent(event('skip', extra), { command: async (method) => { calls.push(method); return {}; } });
    assert.deepEqual(calls, ['Fetch.continueRequest'], 'redirects, bodyless and unsupported resources stay native');
  }
  {
    const events = [], resumed = [];
    const writer = new CssFontResponseRewriter({ logger: details => events.push(details.type) });
    const connection = new PersistentConnection('ws://test', { socket: {
      send(payload) {
        const { id, method, sessionId } = JSON.parse(payload);
        if (method === 'Fetch.getResponseBody') return;
        resumed.push([method, sessionId]);
        queueMicrotask(() => connection.handleMessage({ data: JSON.stringify({ id, result: {} }) }));
      },
      close() {},
    } });
    try {
      const sessions = ['a', 'b', 'c', 'd', 'e'];
      const reads = sessions.map(id => writer.handleEvent(event(id), connection));
      assert.equal(connection.pending.size, sessions.length);
      for (const id of [...connection.pending.keys()]) connection.expireCommand(id);
      assert.equal(connection.closed, false, 'concurrent slow origins cannot retire a healthy browser transport');
      await Promise.all(reads);
      assert.deepEqual(resumed, sessions.map(id => ['Fetch.continueRequest', id]));
      assert.deepEqual(events, sessions.map(() => 'skip-body-timeout'));
      assert.equal(connection.pending.size, 0);
      assert.equal(writer.operations.size, 0);
    } finally { writer.destroy(); connection.close(); }
  }
  for (const [name, value] of [
    ['Content-Disposition', 'attachment; filename="font.css"'],
    ['Cache-Control', 'private, NO-TRANSFORM, max-age=60'],
    ['Content-Digest', 'sha-256=:abc:'], ['Repr-Digest', 'sha-256=:abc:'], ['Digest', 'sha-256=abc'],
    ['Content-MD5', 'abc'], ['Signature', 'sig=:abc:'],
  ]) {
    const calls = [];
    await new CssFontResponseRewriter().handleEvent(event('protected', {
      responseHeaders: [{ name: 'Content-Type', value: 'text/css' }, { name, value }],
    }), { async command(method) { calls.push(method); return {}; } });
    assert.deepEqual(calls, ['Fetch.continueRequest'], name + ' preserves original bytes');
  }
  for (const charset of ['unknown-label', 'utf-8']) {
    const calls = [];
    await new CssFontResponseRewriter().handleEvent(event('invalid', {
      responseHeaders: [{ name: 'Content-Type', value: 'text/css; charset=' + charset }],
    }), { async command(method) {
      calls.push(method);
      return { base64Encoded: true, body: Buffer.from('/* café */' + fontStyle, 'latin1').toString('base64') };
    } });
    assert.deepEqual(calls, ['Fetch.getResponseBody', 'Fetch.continueRequest'], 'avoid lossy conversion');
  }
  const iframe = '<iframe srcdoc="你好"></iframe>';
  const sandboxFingerprint = { platform: 'Win32' };
  const single = sanitizeHtml(iframe, allowed, 'Blocked', null, { sandboxFingerprint });
  assert.ok(single.length > iframe.length);
  const limit = Buffer.byteLength(single);
  for (const [body, maxBodySize, expected] of [
    [iframe, limit, 'Fetch.fulfillRequest'],
    [iframe, limit - 1, 'Fetch.continueRequest'],
    [iframe.repeat(2), limit + 100, 'Fetch.continueRequest'],
  ]) {
    const commands = [], log = [];
    const rewriter = new CssFontResponseRewriter({ sandboxConfig: sandboxFingerprint, maxBodySize,
      logger: detail => log.push(detail.type) });
    await rewriter.handleEvent(event('html', { resourceType: 'Document',
      responseHeaders: [{ name: 'Content-Type', value: 'text/html' }] }), {
      async command(method) {
        commands.push(method);
        return method === 'Fetch.getResponseBody' ? { body } : {};
      },
    });
    assert.deepEqual(commands, ['Fetch.getResponseBody', expected]);
    assert.equal(log.includes('skip-rewrite-budget'), expected === 'Fetch.continueRequest');
    assert.equal(rewriter.inFlightRequests.size, 0);
  }
  const nest = text => '<iframe srcdoc="' + text.replaceAll('&', '&amp;').replaceAll('"', '&quot;') + '"></iframe>';
  for (const source of [nest(nest('你好🌐<&"')), nest(nest(nest('边界'))).repeat(2)]) {
    const rewrite = maxBodySize => sanitizeHtml(source, allowed, 'Blocked', null, { sandboxFingerprint, maxBodySize });
    const expected = rewrite();
    const bytes = Buffer.byteLength(expected);
    assert.ok(bytes > Buffer.byteLength(source));
    assert.equal(rewrite(bytes), expected, 'nested growth is charged once per serialized attribute');
    assert.equal(rewrite(bytes - 1), source, 'one byte over budget must discard all edits');
  }
  let depthLimit = 'ok';
  for (let i = 0; i < MAX_SRCDOC_DEPTH; i++) depthLimit = nest(depthLimit);
  const transform = html => rewriteHtmlStyles(html, value => value, value => value, value => value + '!');
  assert.ok(transform(depthLimit));
  assert.equal(transform(nest(depthLimit)), null);
  let nested = 'hello';
  for (let i = 0; i < 18; i++) {
    nested = '<iframe srcdoc="' + nested.replaceAll('&', '&amp;').replaceAll('"', '&quot;') + '"></iframe>';
  }
  let additions = 0;
  assert.equal(sanitizeHtml(nested, allowed, 'Blocked', null, {
    sandboxFingerprint, onScriptAdded: () => { additions++; },
  }), nested);
  assert.equal(additions, 0, 'a cancelled rewrite publishes no CSP updates');

  const deferred = new Map(), calls = [];
  const writer = new CssFontResponseRewriter();
  const connection = { command: async (method, params, options) => {
    calls.push([options.sessionId, method]);
    if (method === 'Fetch.getResponseBody') return new Promise((resolve) => deferred.set(options.sessionId, resolve));
    return {};
  } };
  const a = writer.handleEvent(event('a'), connection);
  assert.equal(writer.handleEvent(event('a'), connection), a, 'duplicate events share the same operation');
  const b = writer.handleEvent(event('b'), connection);
  assert.equal(writer.inFlightRequests.size, 2, 'equal request ids from different sessions are isolated');
  writer.cleanupSession('a');
  assert.equal(writer.inFlightRequests.size, 1);
  deferred.get('a')({ body: fontStyle });
  deferred.get('b')({ body: fontStyle });
  await Promise.all([a, b]);
  assert.deepEqual(calls.filter(([session]) => session === 'a').map(([, method]) => method), ['Fetch.getResponseBody']);
  assert.ok(calls.some(([session, method]) => session === 'b' && method === 'Fetch.fulfillRequest'));
  assert.equal(writer.operations.size, 0);
  let release;
  const destroyed = writer.handleEvent(event('destroy'), { command: async (method) => {
    assert.equal(method, 'Fetch.getResponseBody');
    return new Promise((resolve) => { release = resolve; });
  } });
  writer.destroy(); release({ body: fontStyle }); await destroyed;
  assert.equal(writer.inFlightRequests.size, 0);
  assert.equal(writer.operations.size, 0);
  const passthrough = new CssFontResponseRewriter();
  const firstContinue = Promise.withResolvers();
  let continuations = 0;
  const redirect = event('redirect', { responseStatusCode: 301 });
  const transport = { command(method) {
    assert.equal(method, 'Fetch.continueRequest');
    if (++continuations === 1) return firstContinue.promise;
    return {};
  } };
  const continued = passthrough.handleEvent(redirect, transport);
  assert.equal(passthrough.handleEvent(redirect, transport), continued);
  assert.equal(passthrough.inFlightRequests.size, 1, 'acknowledgement still belongs to the session');
  firstContinue.reject(Error('CDP timeout: Fetch.continueRequest'));
  await continued;
  assert.equal(continuations, 2);
  assert.equal(passthrough.inFlightRequests.size, 0);
  const fallbackMethods = [];
  await passthrough.handleEvent(redirect, { command(method, params) {
    fallbackMethods.push(method);
    if (method === 'Fetch.continueRequest') throw Error('Continue refused');
    assert.equal(params.errorReason, 'Aborted');
    return {};
  } });
  assert.deepEqual(fallbackMethods, ['Fetch.continueRequest', 'Fetch.continueRequest', 'Fetch.failRequest']);
  let transportSignal;
  const hanging = passthrough.handleEvent(redirect, { command(method, params, options) {
    transportSignal = options.signal;
    return new Promise(() => {});
  } });
  passthrough.cleanupSession('redirect');
  assert.ok(transportSignal.aborted);
  await hanging;
  assert.equal(passthrough.operations.size, 0, 'detach settles a hung continuation');
  let fulfilled;
  const latin = new CssFontResponseRewriter();
  await latin.handleEvent(event('latin', { responseHeaders: [
    { name: 'Content-Type', value: 'text/css; charset=windows-1252' }, { name: 'ETag', value: '"original"' },
    { name: 'Accept-Ranges', value: 'bytes' }, { name: 'Cache-Control', value: 'max-age=100' },
  ] }), {
    command: async (method, params) => {
      if (method === 'Fetch.getResponseBody') return { base64Encoded: true, body: Buffer.from('/* café */' + fontStyle, 'latin1').toString('base64') };
      if (method === 'Fetch.fulfillRequest') fulfilled = params;
      return {};
    },
  });
  assert.ok(Buffer.from(fulfilled.body, 'base64').toString('utf8').includes('café'));
  assert.ok(fulfilled.responseHeaders.some((h) => h.value === 'text/css; charset=utf-8'));
  assert.ok(!fulfilled.responseHeaders.some(h => /^(etag|accept-ranges)$/i.test(h.name)));
  assert.ok(fulfilled.responseHeaders.some(h => h.value === 'max-age=100'));
  for (const base64Encoded of [false, true]) {
    const calls = [];
    const original = '@font-face{src:local(Other)}' + ' '.repeat(100);
    const rewriter = new CssFontResponseRewriter({ personaFonts: ['Arial'], maxBodySize: 40 });
    const connection = { command: async (method) => {
      calls.push(method);
      if (method === 'Fetch.getResponseBody') return { body: base64Encoded ? Buffer.from(original).toString('base64') : original, base64Encoded };
      return {};
    } };
    rewriter.handleEvent({ method: 'Fetch.requestPaused', params: { requestId: 'test', resourceType: 'Stylesheet',
      responseStatusCode: 200, responseHeaders: [{ name: 'content-type', value: 'text/css' }], request: { url: 'http://localhost/style' } } }, connection);
    for (let i = 0; i < 20 && !calls.includes('Fetch.continueRequest'); i++) await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(calls, ['Fetch.getResponseBody', 'Fetch.continueRequest'], 'chunked/decompressed oversized bodies must not be scanned or fulfilled');
    assert.equal(rewriter.inFlightRequests.size, 0);
  }
  console.log('FONT_RESPONSE_PARSER_SELFTEST OK (case, escapes, strings, comments, nesting, idempotency, decoded limits, disabled policy)');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
