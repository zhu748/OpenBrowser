'use strict';

// Opt-in, real-browser soak. Only disposable profiles and a loopback origin.
// Example: node scripts/fingerprint-soak.js --duration 3600 --tabs 12 --batch 4
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { parseArgs } = require('node:util');
const { monitorEventLoopDelay } = require('node:perf_hooks');
const native = require('../automation/selftests/native-gate-harness');
const cdp = require('../cdp');
const lifecycle = require('../engine/lifecycle-cleanup');
const runtime = require('../engine/runtime-settings');
const { regionalFormatSource, verifyRegionalFormats } = require('../automation/selftests/region-format-probe');
const { sanitizeProfile } = require('../engine/profile-sanitizer');
const { normalizeLanguageTags } = require('../automation/locale-from-country');
const { firefoxExtraUserPrefs } = require('../engine/start-firefox');
const { firefoxLaunchEnvironment } = require('../engine/firefox-locale');
const { buildFirefoxUserJs, firefoxStartupArgs } = require('../automation/kernel-versions');
const { buildFirefoxFingerprint, initializeFirefoxFingerprint, navigateFirefoxContext } = require('../automation/firefox-fingerprint');
const { BidiConnection, waitForFirefoxEndpoint, evaluateBidi } = require('../network/bidi-connection');
const { installFirefoxWorkerFilter } = require('../automation/firefox-local-workers');
const { buildWorkerInjectionScript } = require('../automation/fingerprint');
const { FirefoxImageFilter } = require('../automation/firefox-image-filter');

const { values } = parseArgs({ options: {
  firefox: { type: 'boolean' }, 'cross-site': { type: 'boolean' }, 'interrupt-resident': { type: 'boolean' },
  'close-during-load': { type: 'boolean' }, help: { type: 'boolean' },
  duration: { type: 'string', default: '60' }, tabs: { type: 'string', default: '8' },
  batch: { type: 'string', default: '4' }, workers: { type: 'string', default: '1' },
  'interval-ms': { type: 'string', default: '1000' },
  'max-pss-mib': { type: 'string' }, languages: { type: 'string' },
} });
if (values.help) {
  console.log('node scripts/fingerprint-soak.js [--firefox] [--cross-site] [--interrupt-resident] [--close-during-load] [--duration seconds] [--tabs resident] [--batch transient] [--workers per-tab] [--interval-ms delay] [--languages tags] [--max-pss-mib limit]');
  console.log('--interrupt-resident starts a delayed stylesheet and image before navigating a resident tab each round.');
  console.log('--close-during-load closes transient tabs at varying times during delayed image and Worker downloads.');
  console.log('--languages fr-CA,de-DE,en also verifies native date and number formats against the requested locale.');
  console.log('Linux only: --max-pss-mib 0 samples the browser tree. A positive limit also fails the run above that many MiB.');
  process.exit(0);
}
function integer(name, min, max) {
  const n = Number(values[name]);
  assert.ok(Number.isSafeInteger(n) && n >= min && n <= max, '--' + name + ' must be an integer in [' + min + ', ' + max + ']');
  return n;
}
const languages = values.languages === undefined ? undefined : normalizeLanguageTags(values.languages);
if (languages) {
  assert.ok(languages.length && languages.length === values.languages.split(',').length,
    '--languages expects distinct supported language tags separated by commas');
}
const duration = integer('duration', 1, 604800) * 1000;
const resident = integer('tabs', 1, 64);
const batch = integer('batch', 1, 48);
const workers = integer('workers', 0, 32);
const interval = integer('interval-ms', 0, 60000);
const pssLimit = values['max-pss-mib'] === undefined ? undefined : integer('max-pss-mib', 0, 2147483647);
if (pssLimit !== undefined) assert.equal(process.platform, 'linux', '--max-pss-mib needs Linux procfs');
assert.ok(batch * workers <= 192, 'At most 192 simultaneous Workers per batch');
const stop = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop.abort(new Error('Interrupted by ' + signal)));
const range = n => Array.from({ length: n }, (_, i) => i);
const stats = { rounds: 0, residentInterruptions: 0, commandTimeouts: 0, opened: 0, closed: 0, documents: 0, frames: 0, workers: 0, checks: 0, crashes: 0, observedClosures: 0, unexpectedClosures: 0, peakPending: 0 };
if (values['close-during-load']) stats.abortedLoads = { images: 0, workers: 0 };
const headerChecks = { documents: 0, frames: 0, workers: 0 };
let headerFailure;
function checkHeaders(resource, headers, fp) {
  const kind = resource.startsWith('/page/') ? 'documents' : resource === '/frame' ? 'frames'
    : resource === '/worker.js' ? 'workers' : null;
  if (!kind || !fp || headerFailure) return;
  const tags = (headers['accept-language'] || '').split(',').map(tag => tag.split(';')[0].trim());
  if (headers['user-agent'] !== fp.userAgent) headerFailure = new Error(kind + ' HTTP User-Agent mismatch');
  else if (tags.join(',') !== fp.languages.join(',')) headerFailure = new Error(kind + ' HTTP Accept-Language mismatch: ' + tags);
  else headerChecks[kind]++;
}
const image = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="8" height="8"/></svg>';
// Capture the first instruction independently in every realm. Comparing
// children only with their parent would pass if both used the host defaults.
const identity = `({ ...${native.entrySnapshotSource}, language: navigator.language,
  formats: ${languages ? regionalFormatSource : 'null'} })`;
const documentIdentity = `({ ...${identity}, width: screen.width, height: screen.height,
  availWidth: screen.availWidth, availHeight: screen.availHeight, devicePixelRatio })`;
const page = `<!doctype html><meta charset="utf-8"><script>
  window.first = ${documentIdentity};
  window.testId = location.pathname;
  if (window.testId === '/frame' && window.parent !== window) {
    window.addEventListener('load', () => {
      parent.postMessage(window.first, 'http://127.0.0.1:' + location.port);
    }, { once: true });
  }
  window.faults = [];
  window.onerror = message => window.faults.push(String(message));
</script><link rel="stylesheet" href="/test.css"><h1>Soak</h1><img src="/test.svg">
<canvas width="64" height="64"></canvas><script>
  const ctx = document.querySelector('canvas').getContext('2d');
  ctx.fillText('Soak', 5, 32);
  ctx.getImageData(0, 0, 64, 64);
</script>`;
const delayed = new Map();
let loadGate;
function serve(req, res, fp) {
  const resource = req.url.split('?')[0];
  checkHeaders(resource, req.headers, fp);
  res.setHeader('Cache-Control', 'no-store');
  if (resource === '/favicon.ico') { res.writeHead(204); res.end(); return; }
  const css = resource.endsWith('.css'), svg = resource.endsWith('.svg'), js = resource.endsWith('.js');
  res.setHeader('Content-Type', css ? 'text/css' : svg ? 'image/svg+xml' : js ? 'application/javascript' : 'text/html');
  const text = css ? 'h1{color:rgb(11,22,33);font-family:Arial,sans-serif}' : svg ? image :
    js ? `postMessage(${identity});` : page;
  if (resource.startsWith('/slow.')) {
    res.write(text.slice(0, 8));
    // Start the countdown for a proof pair only once both responses
    // are live, including on a slow controller or a saturated origin.
    let timer;
    const arm = () => {
      if (!res.destroyed) timer = setTimeout(() => res.end(text.slice(8)), 2500);
    };
    if (loadGate && req.url.endsWith('?' + loadGate.query)) loadGate.promise.then(arm);
    else arm();
    delayed.set(req.url, res);
    res.once('close', () => {
      clearTimeout(timer);
      if (delayed.get(req.url) === res) delayed.delete(req.url);
      if (stats.abortedLoads && !res.writableFinished && req.url.includes('?closing-')) {
        if (svg) stats.abortedLoads.images++;
        if (js) stats.abortedLoads.workers++;
      }
    });
  } else res.end(text);
}

async function launchChromium() {
  const browser = native.chooseChromiumBinary();
  const persona = native.buildPersona('soak', { languages, kernelVersion: browser.version, fontListMode: 'noise', timezone: 'America/New_York' });
  persona.profile.advanced.imageMaxBytes = 16384;
  const session = await native.launchPersonaBrowser(browser, persona, { gracefulClose: true });
  const { port, item, engine } = session;
  const connection = item.cdpConnection = item.workerFingerprintConnection;
  engine.applyRuntimeSettings = runtime.applyRuntimeSettings;
  return {
    ...session, version: browser.version, connection,
    async open(initial) {
      const target = initial ? await cdp.firstTab(port) : await cdp.newTab(port);
      const client = await cdp.connect(target.webSocketDebuggerUrl);
      return { id: target.id, client };
    },
    async closeTab(tab) {
      tab.client.close();
      await cdp.closeTab(port, tab.id, { timeoutMs: 15000 });
    },
    async navigate(tab, url) {
      const result = await tab.client.command('Page.navigate', { url }, { timeout: 30000 });
      assert.ok(!result.errorText, result.errorText);
    },
    evaluate: (tab, expression) => native.evaluate(tab.client, expression, 45000),
    count: async () => (await cdp.tabs(port)).length,
  };
}

async function launchFirefox() {
  const binary = process.env.OPENBROWSER_FIREFOX_BINARY;
  if (!binary) throw new native.Unavailable('Set OPENBROWSER_FIREFOX_BINARY to the Firefox executable.');
  const version = execFileSync(binary, ['--version'], { encoding: 'utf8', timeout: 5000 }).match(/Firefox\s+(\d+(?:\.\d+)+)/)?.[1];
  assert.ok(version, 'Unknown Firefox version');
  const profile = sanitizeProfile({
    id: 'soak', name: 'soak', engine: 'firefox', os: 'Windows', fingerprintVersion: 2,
    width: 1440, height: 900, advanced: { showInfoPage: false },
    privacy: { cores: 4, fontListMode: 'real', webrtc: 'disabled', timezoneMode: 'custom', timezone: 'America/New_York',
      fingerprint: { languages, screenWidth: 1280, screenHeight: 720, devicePixelRatio: 1.5 } },
  });
  const fingerprint = buildFirefoxFingerprint(profile, version);
  const events = [];
  const failure = stage => error => events.push({
    type: 'browser-error', stage, operation: error.method, code: error.code, message: error.message,
  });
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'openbrowser-soak-'));
  let child, connection, exited, images;
  async function close() {
    try {
      await images?.close();
      if (connection && !connection.closed) {
        connection.intentionalClose = true;
        await connection.command('browser.close', {}, 4000).catch(() => {});
      }
    } finally {
      connection?.close();
      if (child?.pid) {
        await Promise.race([exited, delay(5000, undefined, { ref: false })]);
        if (child.exitCode === null && !child.signalCode) { child.kill('SIGKILL'); await exited; }
      }
      await fs.rm(root, { recursive: true, force: true, maxRetries: 4 });
    }
  }
  try {
    const { env, useRegionalPrefs } = await firefoxLaunchEnvironment(profile, fingerprint);
    await fs.writeFile(path.join(root, 'user.js'), buildFirefoxUserJs({
      userAgent: fingerprint.userAgent, acceptLanguages: fingerprint.languages.join(','), locale: fingerprint.languages[0],
      proxyEndpoint: 'http://127.0.0.1:9', noProxyHosts: '127.0.0.1, localhost',
      extraPrefs: [...firefoxExtraUserPrefs(profile, fingerprint, useRegionalPrefs), ['network.dns.disablePrefetch', true],
        ['network.prefetch-next', false], ['network.captive-portal-service.enabled', false], ['network.connectivity-service.enabled', false]],
    }));
    child = spawn(binary, firefoxStartupArgs({ root, startUrl: 'about:blank', headless: true, remoteDebugging: true }),
      { stdio: ['ignore', 'ignore', 'pipe'], env });
    child.on('error', failure('process'));
    exited = new Promise(resolve => child.once('exit', resolve));
    child.stderr.resume();
    connection = await new BidiConnection(await waitForFirefoxEndpoint(child), { onDisconnect: failure('bidi') }).open();
    const setup = await initializeFirefoxFingerprint(connection, fingerprint, profile, {
      installWorkerFilter: documentSource => installFirefoxWorkerFilter(connection, root, buildWorkerInjectionScript(fingerprint), { allHttpOrigins: true, documentSource }),
      onWorkerError: failure('worker'),
    });
    images = new FirefoxImageFilter({ limit: 16384, onError: failure('image') });
    await images.install(connection, root);
    if (setup.capabilities.documentDelivery === 'extension') stats.workerRealmCommands = 0;
    const item = { engine: 'firefox', profile, fingerprint, bidiConnection: connection };
    const engine = { profiles: new Map([[profile.id, profile]]), emit: event => events.push(event),
      async handleBrowserGone(_id, _item, reason) { failure('watch')(new Error(reason)); } };
    // The test may await a full batch of Worker replies in a single page expression.
    const probe = { command: (method, params) => connection.command(method, params, 45000) };
    return {
      child, connection, version, item, engine, events, images, close, warnings: setup.warnings,
      async open(initial) {
        return initial ? setup.context : (await connection.command('browsingContext.create', { type: 'tab', background: true }, 30000)).context;
      },
      navigate: (context, url) => navigateFirefoxContext(connection, context, url, { timeout: 30000 }),
      closeTab: context => connection.command('browsingContext.close', { context }, 20000),
      evaluate: (context, expression) => evaluateBidi(probe, { context }, expression),
      count: async () => (await connection.command('browsingContext.getTree', { maxDepth: 0 })).contexts.length,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

async function parallel(items, run) {
  const results = await Promise.allSettled(items.map(run));
  const failure = results.find(r => r.status === 'rejected');
  if (failure) throw failure.reason;
}

// Use PPid even on kernels built without /proc/<pid>/task/<tid>/children.
// Read memory maps only for the disposable browser and its descendants.
async function browserPss(rootPid) {
  const families = new Map();
  const gone = error => error.code === 'ENOENT' || error.code === 'ESRCH';
  const pids = (await fs.readdir('/proc')).filter(pid => /^\d+$/.test(pid));
  for (let i = 0; i < pids.length; i += 32) {
    await parallel(pids.slice(i, i + 32), async pid => {
      try {
        const status = await fs.readFile('/proc/' + pid + '/status', 'utf8');
        const parent = /^PPid:\s+(\d+)/m.exec(status)?.[1];
        if (!parent) return;
        if (!families.has(parent)) families.set(parent, []);
        families.get(parent).push(pid);
      } catch (error) {
        if (!gone(error)) throw error;
      }
    });
  }
  const ids = new Set([String(rootPid)]);
  let kib = 0, browserProcesses = 0;
  for (const pid of ids) {
    for (const child of families.get(pid) || []) ids.add(child);
    try {
      const rollup = await fs.readFile('/proc/' + pid + '/smaps_rollup', 'utf8');
      const match = /^Pss:\s+(\d+)\s+kB$/m.exec(rollup);
      assert.ok(match, 'No PSS for browser process ' + pid);
      kib += Number(match[1]);
      browserProcesses++;
    } catch (error) {
      // Descendants can exit between enumeration and their memory read.
      if (pid === String(rootPid) || !gone(error)) throw error;
    }
  }
  return { browserPssMiB: Math.ceil(kib / 1024), browserProcesses };
}

async function until(check, reason, timeout = 20000) {
  const deadline = performance.now() + timeout;
  while (!await check()) {
    stop.signal.throwIfAborted();
    if (performance.now() >= deadline) throw new Error('Timeout waiting for ' + reason);
    await delay(50);
  }
}

// Run in a short-lived tab. The frame and worker must have finished before
// this page is torn down, while partial responses should be pending.
async function exercise(count, crossSite, startDelayedLoads, closing) {
  const frame = document.createElement('iframe');
  const url = new URL('/frame', location.href);
  if (crossSite) url.hostname = 'localhost';
  const loaded = new Promise((resolve, reject) => {
    function receive(event) {
      if (event.origin !== url.origin || event.source !== frame.contentWindow) return;
      window.removeEventListener('message', receive);
      resolve(event.data);
    }
    window.addEventListener('message', receive);
    frame.onerror = () => reject(new Error('frame failed'));
    frame.src = url.href;
    document.body.appendChild(frame);
  });
  const probes = Array.from({ length: count }, () => new Promise((resolve, reject) => {
    const worker = new Worker('/worker.js?' + Math.random());
    worker.onmessage = ({ data }) => {
      worker.terminate();
      resolve(data);
    };
    worker.onerror = () => { worker.terminate(); reject(new Error('worker failed')); };
  }));
  const observations = await Promise.all([loaded, ...probes]);
  frame.remove();
  // Count the probes above only after they reply. A separate Worker
  // can be interrupted before the response stream has even started.
  if (closing && count) window.pendingWorker = new Worker('/slow.js?' + closing);
  // Avoid queuing the image behind a blocking stylesheet in Firefox.
  if (closing) startDelayedLoads(closing, 'image', 4);
  else startDelayedLoads(Math.random());
  return observations;
}

function startDelayedLoads(query, kind = 'both', images = 1) {
  for (let i = 0; kind !== 'stylesheet' && i < images; i++) {
    const img = new Image();
    img.src = '/slow.svg?' + query + (i ? '&index=' + i : '');
    document.body.appendChild(img);
  }
  if (kind !== 'image') {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/slow.css?' + query;
    document.head.appendChild(link);
  }
}

function counters({ item, connection, images: firefoxImages }) {
  const css = item.cssFontResponseRewriter, scripts = item.workerScriptPrefixer, images = item.imageSizeFilter;
  return {
    pending: connection.pending.size, imageStats: firefoxImages?.stats,
    sessions: item.fingerprintTargetSessions?.size, applied: item.fpAppliedTargets?.size,
    responseWork: (css?.operations.size || 0) + (images?.operations.size || 0) + (scripts?.inFlight.size || 0)
      + (item.requestHeaderRewriter?.operations.size || 0),
    tracked: scripts?.requestStage.size,
    frameLoads: (css?.stylesheetLoads.size || 0) + (images?.loads.size || 0),
    bodyReads: [css?.documents, css?.stylesheets, scripts?.bodies].reduce((n, q) => n + (q ? q.active + q.waiting.size : 0), 0)
      + (images?.reading || 0) + (images?.queue.size || 0) + (firefoxImages?.stats.active || 0),
  };
}

async function run(session, origin) {
  const { item, engine, child, connection, events } = session;
  const fp = item.fingerprint;
  if (languages) assert.deepEqual(fp.languages.slice(0, languages.length), languages, 'requested languages');
  const openTabs = new Map();
  // Closing a page may return before its destruction notification. Keep
  // only the in-flight IDs so a missing subscription cannot pass silently.
  const closingTabs = new Set();
  const idOf = tab => values.firefox ? tab : tab.id;
  function observe({ method, params }) {
    if (method === 'Target.targetCrashed' || method === 'Inspector.targetCrashed') stats.crashes++;
    const id = method === 'Target.targetDestroyed' ? params.targetId :
      method === 'browsingContext.contextDestroyed' ? params.context : null;
    if (closingTabs.delete(id)) stats.observedClosures++;
    else if (openTabs.has(id)) stats.unexpectedClosures++;
  }
  const onEvent = connection.onEvent;
  const unsubscribe = values.firefox ? connection.observe(observe) : null;
  if (!values.firefox) connection.onEvent = (event, conn) => {
    observe(event);
    return onEvent(event, conn);
  };
  const loopDelay = monitorEventLoopDelay({ resolution: 100 });
  loopDelay.enable();
  let sequence = 0, start = performance.now(), lastReport = start;
  const snapshot = stage => {
    lastReport = performance.now();
    const memory = process.memoryUsage();
    return { stage, engine: values.firefox ? 'firefox' : 'chromium', version: session.version, pid: child.pid,
      seconds: Math.floor((lastReport - start) / 1000), crossSite: !!values['cross-site'], ...stats, headerChecks, ...counters(session),
      peakLoopLagMs: Math.max(0, Math.round(loopDelay.max / 1e6) - 100),
      heapMiB: Math.round(memory.heapUsed / 1048576), rssMiB: Math.round(memory.rss / 1048576), warnings: session.warnings };
  };
  const measureMemory = async () => {
    if (pssLimit !== undefined) {
      Object.assign(stats, await browserPss(child.pid));
      stats.peakSampledPssMiB = Math.max(stats.peakSampledPssMiB || 0, stats.browserPssMiB);
      assert.ok(!pssLimit || stats.browserPssMiB <= pssLimit,
        'Browser PSS ' + stats.browserPssMiB + ' MiB exceeds limit ' + pssLimit + ' MiB');
    }
  };
  const report = async stage => {
    await measureMemory();
    healthy();
    console.log(JSON.stringify(snapshot(stage)));
  };
  function healthy() {
    stop.signal.throwIfAborted();
    if (headerFailure) throw headerFailure;
    const failure = events.find(event => /failed|error|crash|stop/.test(event.type));
    if (failure) throw new Error(JSON.stringify(failure));
    events.length = 0;
    assert.equal(stats.crashes, 0);
    assert.equal(stats.unexpectedClosures, 0);
    assert.ok(!connection.closed && child.exitCode === null && !child.signalCode, 'browser exited or protocol disconnected');
  }
  const send = connection.command.bind(connection);
  connection.command = (...args) => {
    const began = performance.now();
    if (stats.workerRealmCommands != null && args[0] === 'script.evaluate' && args[1]?.target?.realm) {
      stats.workerRealmCommands++;
    }
    const request = send(...args);
    stats.peakPending = Math.max(stats.peakPending, connection.pending.size);
    return request.catch(error => {
      if (error?.code === 'CDP_COMMAND_TIMEOUT' || error?.code === 'BIDI_COMMAND_TIMEOUT') {
        stats.commandTimeouts++;
        stats.lastCommandTimeout = { method: args[0], round: stats.rounds + 1, elapsedMs: Math.round(performance.now() - began),
          ...(args[0] === 'Fetch.failRequest' && { reason: args[1].errorReason }) };
      }
      throw error;
    });
  };
  function verify(actual, label, worker = false) {
    assert.ok(actual, label + ' missing observation');
    if (values.firefox) {
      assert.equal(actual.ua, fp.userAgent, label + ' ua');
      assert.equal(actual.cores, fp.hardwareConcurrency, label + ' cores');
      assert.equal(actual.platform, fp.platform, label + ' platform');
      assert.equal(actual.timezone, fp.timezone, label + ' timezone');
      assert.equal(actual.memory, undefined, label + ' memory');
    } else native.verifyIdentity(actual, fp, label);
    assert.equal(actual.language, fp.languages[0], label + ' language');
    assert.deepEqual(actual.languages, fp.languages, label + ' languages');
    if (languages) {
      try { verifyRegionalFormats(actual.formats, languages[0], label); }
      catch (error) {
        stats.firstFormatFailure ??= { label, ...actual.formats };
        throw error;
      }
    }
    if (worker) return;
    assert.equal(actual.vendor, fp.vendor, label + ' vendor');
    for (const field of ['width', 'height', 'availWidth', 'availHeight', 'devicePixelRatio']) {
      assert.equal(actual[field], fp.screen[field], label + ' ' + field);
    }
  }
  async function visit(tab) {
    const id = '/page/' + ++sequence;
    await session.navigate(tab, origin + id);
    let result;
    await until(async () => {
      try {
        result = await session.evaluate(tab, `document.readyState === 'complete' && window.testId === '${id}' &&
          ({ first: window.first, faults: window.faults, image: document.images[0].naturalWidth, color: getComputedStyle(document.querySelector('h1')).color })`);
        return !!result;
      } catch (error) {
        if (!/context was destroyed|cannot find context/i.test(error.message)) throw error;
      }
    }, id);
    assert.deepEqual(result.faults, []);
    assert.equal(result.image, 16);
    assert.equal(result.color, 'rgb(11, 22, 33)');
    verify(result.first, 'document ' + id);
    stats.documents++;
  }
  async function open(initial = false) {
    const tab = await session.open(initial);
    openTabs.set(idOf(tab), tab);
    stats.opened++;
    await visit(tab);
    return tab;
  }
  async function close(tab) {
    const id = idOf(tab);
    assert.ok(openTabs.delete(id), 'closed a tab twice');
    closingTabs.add(id);
    await session.closeTab(tab);
    stats.closed++;
  }
  const kept = [];
  const sample = () => parallel(kept, async tab => {
    const info = await session.evaluate(tab, `window.first && ${documentIdentity}`);
    verify(info, 'resident ' + idOf(tab));
    stats.checks++;
  });
  item.pid = child.pid;
  engine.running = new Map([[item.profile.id, item]]);
  lifecycle.startRunningWatch.call(engine, item);
  try {
    kept.push(await open(true));
    while (kept.length < resident) {
      await parallel(range(Math.min(batch, resident - kept.length)), async () => kept.push(await open()));
    }
    await sample();
    healthy();
    start = performance.now();
    await report('ready');
    const end = start + duration;
    do {
      // Force periodic policy updates while the watcher is observing new targets.
      if (!values.firefox && stats.rounds % 4 === 0) {
        engine.profiles.set(item.profile.id, { ...item.profile,
          advanced: { ...item.profile.advanced, blockVideo: stats.rounds % 8 === 0 } });
      }
      const rotating = kept[stats.rounds % resident];
      if (values['interrupt-resident']) {
        const query = 'resident-' + stats.rounds;
        // Firefox may defer the image until the stylesheet finishes.
        // Confirm the image is on the wire before creating the stylesheet.
        const startLoad = kind => session.evaluate(rotating,
          `(${startDelayedLoads})(${JSON.stringify(query)}, ${JSON.stringify(kind)})`);
        loadGate = { query, ...Promise.withResolvers() };
        try {
          await startLoad('image');
          await until(() => delayed.has('/slow.svg?' + query), 'resident image response');
          await startLoad('stylesheet');
          await until(() => delayed.has('/slow.css?' + query) && delayed.has('/slow.svg?' + query),
            'partial responses in a resident tab');
        } finally {
          loadGate.resolve();
          loadGate = null;
        }
        stats.residentInterruptions++;
      }
      await parallel(range(batch + 1), async i => {
        if (i === batch) return visit(rotating);
        const tab = await open();
        const closing = stats.abortedLoads ? 'closing-' + stats.rounds + '-' + i : null;
        const proof = closing && !stats.rounds && i === 0;
        if (proof) loadGate = { query: closing, ...Promise.withResolvers() };
        try {
          const [frame, ...results] = await session.evaluate(tab,
            `(${exercise})(${workers},${!!values['cross-site']},${startDelayedLoads},${JSON.stringify(closing)})`);
          const label = 'round ' + (stats.rounds + 1) + ' tab ' + i;
          verify(frame, label + ' iframe');
          assert.equal(results.length, workers, label + ' worker count');
          results.forEach((result, index) => verify(result, label + ' worker ' + index, true));
          stats.frames++;
          stats.workers += workers;
          if (proof) {
            await until(() => delayed.has('/slow.svg?' + closing) && (!workers || delayed.has('/slow.js?' + closing)),
              'partial responses in a transient tab');
          } else await delay(closing ? [60, 0, 1, 5, 15][stats.rounds % 5] : 60);
        } finally {
          if (proof) {
            loadGate.resolve();
            loadGate = null;
          }
          await close(tab);
        }
      });
      // Bound diagnostic state even if the browser stops sending events.
      if (closingTabs.size > batch) await until(() => closingTabs.size <= batch, 'tab destruction events');
      stats.rounds++;
      if (stats.rounds % 3 === 0) await sample();
      healthy();
      if (performance.now() - lastReport > 30000) await report('running');
      if (interval) await delay(Math.min(interval, Math.max(0, end - performance.now())), undefined, { signal: stop.signal });
    } while (performance.now() < end);
    await sample();
    if (values['interrupt-resident']) assert.equal(stats.residentInterruptions, stats.rounds);
    if (values['interrupt-resident'] || stats.abortedLoads) {
      // Detaching resident tabs would also clear their frame metadata and
      // could hide a leak. Keep the sessions alive until responses drain.
      await until(() => {
        const c = counters(session);
        return !delayed.size && !c.frameLoads && !c.bodyReads && !c.responseWork;
      }, 'response cleanup before resident tab closure');
      if (stats.abortedLoads) {
        assert.ok(stats.abortedLoads.images, 'no interrupted image observed on the server');
        if (workers) assert.ok(stats.abortedLoads.workers, 'no interrupted Worker script observed on the server');
      }
    }
    if (pssLimit !== undefined) await report('drain');
    while (kept.length > 1) await parallel(kept.splice(1, batch), close);
    await until(async () => !closingTabs.size && await session.count() === 1, 'all transient tabs to close');
    assert.equal(stats.observedClosures, stats.closed);
    assert.equal(stats.opened, stats.closed + 1);
    await visit(kept[0]);
    await sample();
    lifecycle.clearRunningWatch.call(engine, item);
    // Reading procfs yields to the event loop. Confirm quiescence afterwards,
    // including any final subresource that started during the sample.
    await measureMemory();
    let quietSince;
    await until(() => {
      const c = counters(session);
      const idle = c.pending === 0 && c.responseWork === 0 && c.bodyReads === 0 && c.frameLoads === 0
        && (values.firefox ? c.imageStats.allowed > 0 && c.imageStats.buffered === 0 && c.imageStats.pendingErrors === 0 && c.imageStats.failures === 0
          : c.sessions === 1 && c.applied === 1 && !c.tracked);
      quietSince = idle ? quietSince ?? performance.now() : undefined;
      return idle && performance.now() - quietSince >= 100;
    }, 'one clean session with no outstanding responses');
    healthy();
    for (const key of Object.keys(headerChecks)) {
      assert.ok(headerChecks[key] >= stats[key], 'missing HTTP observations for ' + key);
    }
    if (stats.workerRealmCommands != null) assert.equal(stats.workerRealmCommands, 0, 'unexpected Firefox Worker realm evaluation');
    return snapshot('passed');
  } catch (error) {
    // A subsequent error closing a target can obscure the original failure.
    const failures = events.filter(event => /failed|error|crash|stop/.test(event.type)).slice(0, 8)
      .map(({ type, stage, operation, code, reason, message, setupTimeout }) => ({ type, stage, operation, code, reason, message, setupTimeout }));
    console.log(JSON.stringify({ ...snapshot('failed'), failures }));
    throw error;
  } finally {
    lifecycle.clearRunningWatch.call(engine, item);
    loopDelay.disable();
    unsubscribe?.();
    if (!values.firefox) {
      connection.onEvent = onEvent;
      for (const tab of openTabs.values()) tab.client.close();
    }
  }
}

async function main() {
  let fp;
  const server = http.createServer((req, res) => serve(req, res, fp));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const session = await (values.firefox ? launchFirefox() : launchChromium());
    let result;
    fp = session.item.fingerprint;
    try { result = await run(session, 'http://127.0.0.1:' + server.address().port); }
    finally { await session.close(); }
    stop.signal.throwIfAborted();
    assert.equal(session.child.exitCode, 0, 'browser did not exit cleanly (' + session.child.signalCode + ')');
    console.log(JSON.stringify({ ...result, exitCode: session.child.exitCode }));
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = error instanceof native.Unavailable ? 2 : 1;
});
