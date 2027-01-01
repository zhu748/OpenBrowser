'use strict';

// Explicit native-browser gate. All traffic is local; external requests are
// routed to an unavailable loopback proxy. Missing Firefox is a non-pass.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');
const { sanitizeProfile } = require('../../engine/profile-sanitizer');
const { firefoxExtraUserPrefs } = require('../../engine/start-firefox');
const { firefoxLaunchEnvironment } = require('../../engine/firefox-locale');
const { buildFirefoxUserJs, firefoxStartupArgs } = require('../kernel-versions');
const { buildFirefoxFingerprint, initializeFirefoxFingerprint, navigateFirefoxContext, navigateFirefoxStartup } = require('../firefox-fingerprint');
const { buildWorkerInjectionScript } = require('../fingerprint');
const { installFirefoxWorkerFilter } = require('../firefox-local-workers');
const { FirefoxImageFilter } = require('../firefox-image-filter');
const { regionalFormatSource, verifyRegionalFormats } = require('./region-format-probe');
const { imageFixture } = require('./image-filter-fixture');
const { ProfileRoutes } = require('../api/profile-routes');
const { clearFirefoxPlaces } = require('../browser-data');
const { DatabaseSync } = require('node:sqlite');
const { buildEditorUa } = require('../editor-ua');
const { formatAcceptLanguage } = require('../user-agent');
const { receiverShadowSnapshot } = require('./fingerprint-receiver-probes');
const { BidiConnection, waitForFirefoxEndpoint, evaluateBidi } = require('../../network/bidi-connection');

async function closeDuringVerification(connection, context, url) {
  // Let the kernel finish the real probe, then hold its result until the
  // tab closes. A late success for this document cannot verify a dead tab.
  const send = connection.command;
  const held = Promise.withResolvers(), release = Promise.withResolvers();
  let timer;
  connection.command = async function(method, params, options) {
    const reply = await send.call(this, method, params, options);
    if (method === 'script.evaluate' && params.target?.context === context) {
      held.resolve(true);
      await release.promise;
    }
    return reply;
  };
  const visit = navigateFirefoxContext(connection, context, url).then(() => null, error => error);
  try {
    assert.equal(await Promise.race([held.promise, visit]), true, 'the document probe must run');
    await connection.command('browsingContext.close', { context });
    const failure = await Promise.race([visit, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Closed tab kept its verification pending')), 5000);
    })]);
    assert.equal(failure?.code, 'no such frame');
  } finally {
    clearTimeout(timer);
    release.resolve();
    connection.command = send;
  }
}

async function checkContextIsolation(connection, origin, fp) {
  // Read an isolated realm so the page script cannot mask native settings.
  const read = context => evaluateBidi(connection, { context, sandbox: 'native-display' },
    '[screen.width, screen.height, devicePixelRatio, Intl.DateTimeFormat().resolvedOptions().timeZone]');
  const expected = [fp.screen.width, fp.screen.height, fp.screen.devicePixelRatio, fp.timezone];
  const { userContext } = await connection.command('browser.createUserContext', {});
  assert.ok(userContext && userContext !== 'default');
  try {
    const other = await connection.command('browsingContext.create', { type: 'tab', background: true, userContext });
    await navigateFirefoxContext(connection, other.context, origin + '/other');
    assert.deepEqual(await read(other.context), expected);
    await connection.command('browsingContext.setViewport', { context: other.context, devicePixelRatio: 2 });
    const fresh = await connection.command('browsingContext.create', { type: 'tab', background: true });
    await navigateFirefoxContext(connection, fresh.context, origin + '/fresh');
    assert.deepEqual(await read(fresh.context), expected);
    assert.equal((await read(other.context))[2], 2, 'opening a default tab must preserve the other container');
    await closeDuringVerification(connection, fresh.context, origin + '/close-during-verification');
    assert.equal((await read(other.context))[2], 2, 'closing a tab must not cancel its sibling');
    await connection.command('browsingContext.close', { context: other.context });
    // A non-default tab may close during its scoped setup command.
    await Promise.all(Array.from({ length: 12 }, async (_, i) => {
      const { context } = await connection.command('browsingContext.create',
        { type: 'tab', background: true, ...(i % 2 ? { userContext } : {}) }, 30000);
      await connection.command('browsingContext.close', { context }, 20000);
    }));
  } finally {
    if (!connection.closed) await connection.command('browser.removeUserContext', { userContext });
  }
}

async function run(generation, shortVersion = false) {
  const binary = process.env.OPENBROWSER_FIREFOX_BINARY;
  if (!binary) {
    console.error('Native Firefox verification requires OPENBROWSER_FIREFOX_BINARY; no browser checks ran.');
    process.exitCode = 2;
    return;
  }
  const version = execFileSync(binary, ['--version'], { encoding: 'utf8', timeout: 10000 }).match(/Firefox\s+(\d+(?:\.\d+)+)/)?.[1];
  if (!version) throw new Error('Cannot determine the native Firefox version');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ob-firefox-fingerprint-'));
  const requests = [];
  const images = imageFixture();
  let imageFilter;
  const probe = `({ua:navigator.userAgent,platform:navigator.platform,vendor:navigator.vendor,cores:navigator.hardwareConcurrency,memoryPresent:'deviceMemory' in navigator,chromePresent:'chrome' in window,language:navigator.language,languages:Array.from(navigator.languages),timezone:Intl.DateTimeFormat().resolvedOptions().timeZone,formats:${regionalFormatSource},width:screen.width,height:screen.height,rtc:typeof RTCPeerConnection,webgl:Boolean(document.createElement('canvas').getContext('webgl')),dnt:navigator.doNotTrack??null})`;
  const server = http.createServer((request, response) => {
    if (images.respond(request, response)) return;
    requests.push({ path: request.url, ua: request.headers['user-agent'], languages: request.headers['accept-language'], dnt: request.headers.dnt });
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(`<!doctype html><script>
      window.firstFingerprint = ${probe};
      window.firstFingerprint.workArea = [screen.availLeft, screen.availTop, screen.availWidth, screen.availHeight];
      window.firstFingerprint.dpr = devicePixelRatio;
      const rules = [
        ['device-width', screen.width + 'px'],
        ['device-height', screen.height + 'px'],
        ['resolution', devicePixelRatio + 'dppx'],
      ];
      const style = document.createElement('style');
      style.textContent = rules.map(([feature, value]) =>
        '@media (' + feature + ': ' + value + ') { :root { --test-' + feature + ': yes } }'
      ).join('');
      document.head.append(style);
      const css = getComputedStyle(document.documentElement);
      window.firstFingerprint.css = rules.map(([feature]) => css.getPropertyValue('--test-' + feature).trim());
    </script>${request.url === '/doc' ? '<iframe src="/frame"></iframe>' : ''}`);
  });
  let child;
  let connection;
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const dntMode = generation === 1 ? 'on' : shortVersion === true ? 'off' : 'default';
    const fingerprint = { screenWidth: 1280, screenHeight: 720, availLeft: 40, availTop: 55,
      devicePixelRatio: shortVersion === 'random' ? 4.5 : 1.5 };
    const profile = sanitizeProfile({ id: 'firefox-native', fingerprintVersion: generation, name: 'Firefox native', engine: 'firefox', os: 'Windows', width: 1440, height: 900, privacy: { cores: 4, memory: 0, webrtc: 'disabled', fontListMode: 'real', timezoneMode: 'custom', timezone: 'America/New_York', dntMode, fingerprint }, advanced: { showInfoPage: false } });
    // Exercise the default proxy policy without an address, and a nested
    // real override that must restore the native preference.
    if (generation === 1) {
      profile.privacy.webrtc = 'proxy';
      profile.privacy.webgl = 'blocked';
      profile.privacy.fingerprint = { ...profile.privacy.fingerprint, languages: ['fr_ca', 'en-US;q=0.9', 'FR-CA'] };
    }
    if (shortVersion === true) profile.privacy.fingerprint = {
      ...profile.privacy.fingerprint, uaGenerated: true, uaReduced: true, webrtc: 'real',
    };
    if (shortVersion === 'random') {
      const generated = await buildEditorUa({ profiles: new Map(), chooseBrowser: () => ({ version }) }, { engine: 'firefox', os: 'Windows', random: true });
      profile.userAgent = generated.userAgent;
      profile.privacy.fingerprint = { ...profile.privacy.fingerprint, uaGenerated: true, uaReduced: false,
        uaPatchRandomized: generated.uaPatchRandomized };
    }
    const fp = buildFirefoxFingerprint(profile, version);
    const { env, useRegionalPrefs } = await firefoxLaunchEnvironment(profile, fp);
    if (generation === 1) assert.deepEqual(fp.languages, ['fr-CA', 'en-US']);
    if (shortVersion === true) assert.match(fp.userAgent, new RegExp('Firefox/' + version.split('.')[0] + '$'));
    if (shortVersion === 'random') assert.equal(fp.userAgent, profile.userAgent);
    await fs.writeFile(path.join(root, 'prefs.js'), 'user_pref("privacy.donottrackheader.enabled", true);\n');
    await fs.writeFile(path.join(root, 'user.js'), buildFirefoxUserJs({
      userAgent: fp.userAgent, acceptLanguages: fp.languages.join(','), locale: fp.languages[0],
      proxyEndpoint: 'http://127.0.0.1:9', noProxyHosts: '127.0.0.1, localhost',
      extraPrefs: [...firefoxExtraUserPrefs(profile, fp, useRegionalPrefs), ['network.dns.disablePrefetch', true], ['network.prefetch-next', false], ['network.captive-portal-service.enabled', false], ['network.connectivity-service.enabled', false]],
    }), { mode: 0o600 });
    child = spawn(binary, firefoxStartupArgs({ root, startUrl: 'about:blank', headless: true, remoteDebugging: true }), {
      stdio: ['ignore', 'pipe', 'pipe'], env,
    });
    child._startupDiagnostic = { stderr: '' };
    child.stderr.on('data', (chunk) => { child._startupDiagnostic.stderr = (child._startupDiagnostic.stderr + chunk).slice(-32768); });
    connection = await new BidiConnection(await waitForFirefoxEndpoint(child)).open();
    // Exercise the shipped combined extension and the standalone BiDi path.
    const withFilter = shortVersion !== 'random';
    const initialized = await initializeFirefoxFingerprint(connection, fp, profile, withFilter ? {
      installWorkerFilter: documentSource => installFirefoxWorkerFilter(connection, root, buildWorkerInjectionScript(fp),
        { allHttpOrigins: true, documentSource }),
    } : {});
    const extension = withFilter && Number.parseInt(version, 10) >= 159;
    assert.equal(initialized.capabilities.documentDelivery, extension ? 'extension' : 'bidi');
    assert.equal(Boolean(initialized.preload), !extension);
    const imageErrors = [];
    if (generation === 1) {
      // Stop after Firefox acknowledges the cache command, before installing
      // the extension. A new filter on the same live connection must work.
      const cancelled = new FirefoxImageFilter({ limit: images.limit });
      const calls = [];
      await assert.rejects(cancelled.install({ async command(method, params) {
        calls.push(method);
        const reply = await connection.command(method, params);
        await cancelled.close();
        return reply;
      } }, root), /已停止/);
      await cancelled.close();
      assert.deepEqual(calls, ['network.setCacheBehavior']);
      assert.equal(cancelled.server.listening, false);
      assert.equal(cancelled.sockets.size, 0);
      assert.equal(connection.closed, false);
      imageFilter = new FirefoxImageFilter({ limit: images.limit, onError: error => imageErrors.push(error.message) });
      await imageFilter.install(connection, root);
    }
    const origin = `http://127.0.0.1:${server.address().port}`;
    await navigateFirefoxStartup(connection, initialized.context, [origin + '/doc', origin + '/second']);
    if (useRegionalPrefs) {
      const nativeFormats = await evaluateBidi(connection, { context: initialized.context, sandbox: 'native-display' },
        regionalFormatSource);
      verifyRegionalFormats(nativeFormats, fp.languages[0], 'native Firefox');
    }
    const nativeDnt = await evaluateBidi(connection, { context: initialized.context, sandbox: 'native-dnt-reference' }, 'navigator.doNotTrack ?? null');
    assert.equal(nativeDnt === '1', dntMode === 'on');
    const delivered = await evaluateBidi(connection, { context: initialized.context }, `new Promise((resolve,reject)=>{const deadline=Date.now()+5000;const poll=()=>{const frame=document.querySelector('iframe');if(frame?.contentWindow?.firstFingerprint)resolve({main:window.firstFingerprint,frame:frame.contentWindow.firstFingerprint});else if(Date.now()>deadline)reject(new Error('iframe did not load'));else setTimeout(poll,25)};poll()})`);
    const contexts = (await connection.command('browsingContext.getTree', {})).contexts;
    const second = contexts.find(context => context.url === origin + '/second');
    assert.ok(second, 'second startup tab exists');
    const secondFirstRead = await evaluateBidi(connection, { context: second.context }, 'window.firstFingerprint');
    for (const realm of [delivered.main, delivered.frame, secondFirstRead]) {
      assert.equal(realm.ua, fp.userAgent);
      assert.equal(realm.platform, fp.platform);
      assert.equal(realm.vendor, '');
      assert.equal(realm.cores, 4);
      assert.equal(realm.memoryPresent, false);
      assert.equal(realm.chromePresent, false);
      assert.equal(realm.language, fp.languages[0]);
      assert.deepEqual(realm.languages, fp.languages);
      assert.equal(realm.rtc, shortVersion === true ? 'function' : 'undefined');
      if (generation === 1) assert.equal(realm.webgl, false);
      assert.equal(realm.timezone, fp.timezone);
      if (useRegionalPrefs) verifyRegionalFormats(realm.formats, fp.languages[0], 'Firefox');
      assert.equal(realm.width, fp.screen.width);
      assert.equal(realm.height, fp.screen.height);
      assert.deepEqual(realm.workArea, [40, 55, 1240, 665]);
      assert.equal(realm.dpr, fp.screen.devicePixelRatio);
      if (!initialized.warnings.some(warning => warning.includes('不支持原生屏幕覆盖'))) {
        assert.deepEqual(realm.css, ['yes', 'yes', 'yes'], 'native CSS device dimensions and resolution must agree at document start');
      }
      assert.equal(realm.dnt, nativeDnt, 'first script reads the native DNT setting');
    }
    const receivers = await evaluateBidi(connection, { context: initialized.context }, '(' + receiverShadowSnapshot.toString() + ')()');
    for (const [name, value] of Object.entries(receivers)) {
      assert.equal(value.reads, 0, name + ' does not read a page-writable constructor');
      assert.equal(value.applyReads, 0);
      assert.deepEqual(value.after, value.before);
      if (value.forgery) assert.deepEqual(value.forgery, { errorName: 'TypeError', reads: 0 });
    }
    assert.ok(requests.some((request) => request.path === '/doc' && request.ua === fp.userAgent));
    assert.ok(requests.some((request) => request.path === '/frame' && request.ua === fp.userAgent));
    for (const path of ['/doc', '/frame']) {
      const request = requests.find((request) => request.path === path);
      assert.equal(formatAcceptLanguage(request?.languages), fp.languages.join(','), path + ' language list');
      assert.equal(request?.dnt ?? null, fp.doNotTrack, path + ' native DNT request header');
    }
    if (imageFilter) {
      await images.check(expression => evaluateBidi(connection, { context: initialized.context }, expression),
        () => imageFilter.stats.active);
      assert.deepEqual(imageErrors, []);
      assert.equal(imageFilter.stats.buffered, 0);
    }
    if (generation === 1) {
      await assert.rejects(evaluateBidi(connection, { context: initialized.context }, "'x'.repeat(17 * 1024 * 1024)"),
        { code: 'BIDI_RESPONSE_TOO_LARGE', method: 'script.evaluate' });
      assert.equal(connection.closed, false);
      assert.equal((await connection.command('session.status')).ready, false);
      assert.equal(await evaluateBidi(connection, { context: initialized.context }, 'navigator.userAgent'), fp.userAgent);
    }
    if (extension && generation === 1) {
      const originalTabs = new Set(contexts.map(tab => tab.context));
      await checkContextIsolation(connection, origin, fp);
      const current = await connection.command('browsingContext.getTree', { maxDepth: 0 });
      assert.deepEqual(new Set(current.contexts.map(tab => tab.context)), originalTabs);
      assert.deepEqual(await evaluateBidi(connection, { context: second.context }, 'window.firstFingerprint'), secondFirstRead);
      assert.equal(connection.closed, false);
    }
    const routes = new ProfileRoutes({ engine: {
      profiles: new Map([[profile.id, profile]]),
      running: new Map([[profile.id, { engine: 'firefox', bidiConnection: connection, bidiContext: initialized.context }]]),
      start: async () => { throw new Error('an active Firefox must navigate without restarting'); },
    } });
    const navigation = await routes.routeBrowserOpenUrl({ input: { profile_id: profile.id, url: `http://127.0.0.1:${server.address().port}/api-navigation` } });
    assert.equal(navigation.code, 0); assert.equal(navigation.data.navigated, true);
    assert.ok(requests.some((request) => request.path === '/api-navigation'));
    const shot = await routes.routeBrowserScreenshot({ input: { profile_id: profile.id } });
    assert.equal(shot.code, 0);
    assert.equal(Buffer.from(shot.data.data, 'base64').subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    if (generation === 1) {
      const localPath = path.join(root, 'fixture.html');
      await fs.writeFile(localPath, `<!DOCTYPE html><script>window.firstFingerprint = ${probe};</script>`);
      await navigateFirefoxContext(connection, initialized.context, pathToFileURL(localPath).href);
      const local = await evaluateBidi(connection, { context: initialized.context }, 'window.firstFingerprint');
      assert.equal(local.ua, fp.userAgent);
      assert.equal(local.platform, fp.platform);
      assert.equal(local.cores, fp.hardwareConcurrency);
      const blank = await routes.routeBrowserOpenUrl({ input: { profile_id: profile.id, url: 'about:blank' } });
      assert.equal(blank.code, 0, blank.msg);
      assert.equal(await evaluateBidi(connection, { context: initialized.context }, 'location.href'), 'about:blank');
    }
    const exited = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Firefox did not exit after browser.close')), 10000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    await Promise.all([connection.command('browser.close', {}, 3000).catch(() => {}), exited]);
    assert.equal(child.exitCode, 0, 'Firefox did not exit cleanly (' + (child.signalCode || child.exitCode) + ')');
    const placesFile = path.join(root, 'places.sqlite');
    let places = new DatabaseSync(placesFile);
    const bookmarksBefore = places.prepare('SELECT count(*) AS n FROM moz_bookmarks').get().n;
    const historyBefore = places.prepare('SELECT count(*) AS n FROM moz_historyvisits').get().n;
    places.close();
    await clearFirefoxPlaces(root, { bookmarks: true });
    places = new DatabaseSync(placesFile);
    assert.equal(places.prepare('SELECT count(*) AS n FROM moz_historyvisits').get().n, historyBefore);
    const permanentRoots = places.prepare('SELECT count(*) AS n FROM moz_bookmarks').get().n;
    assert.ok(permanentRoots <= bookmarksBefore);
    places.close();
    await clearFirefoxPlaces(root, { history: true });
    places = new DatabaseSync(placesFile);
    assert.equal(places.prepare('SELECT count(*) AS n FROM moz_bookmarks').get().n, permanentRoots);
    assert.equal(places.prepare('SELECT count(*) AS n FROM moz_historyvisits').get().n, 0);
    assert.equal(places.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    places.close();
    console.log(`Firefox ${version} generation ${generation}: document-start, iframe first-script, work area, DPR=${fp.screen.devicePixelRatio}, timezone and HTTP UA verified`);
    console.log('Workers: not certified by this document/iframe gate; capability remains best-effort.');
  } finally {
    await imageFilter?.close();
    connection?.close();
    if (child && child.exitCode == null && child.signalCode == null) {
      child.kill();
      await new Promise((resolve) => { const timer = setTimeout(resolve, 3000); child.once('exit', () => { clearTimeout(timer); resolve(); }); });
    }
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
}
run(1).then(() => process.exitCode === 2 ? undefined : run(2))
  .then(() => process.exitCode === 2 ? undefined : run(2, true))
  .then(() => process.exitCode === 2 ? undefined : run(2, 'random'))
  .catch((error) => { console.error(error); process.exitCode = 1; });
