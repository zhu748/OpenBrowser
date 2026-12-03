#!/usr/bin/env node
'use strict';

/**
 * P1 real-desktop render measurement (10/100/1000 profile fleets).
 *
 * Runs the REAL app stack — real index.html + real preload (full window.ops
 * IPC surface), real BrowserEngine, real SQLite store, real sync IPC lane —
 * in a real Electron window. The only thing not loaded is main.js's
 * kernel/tray/auto-update surface, which this measurement deliberately does
 * not exercise (the P1 backlog item is profile-fleet load, not kernel boot).
 *
 * The renderer seeds a fleet through window.ops.syncProfiles (the same IPC the
 * UI uses), then measures the REAL DOM cost of the UI's own renderProfiles()
 * inside the renderer process, plus the renderer's own memory and the main
 * process's event-loop percentiles while re-rendering.
 *
 * Usage (display or Linux --headless):
 *   xvfb-run -a node_modules/.bin/electron scripts/benchmark-real-render.js [--sizes 10,100,1000] [--json]
 */

const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');

const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { LoopMonitor } = require('../automation/event-loop-monitor');
const os = require('node:os');

const { BrowserEngine } = require('../engine');
const { registerProfileIpc } = require('../main/profile-ipc');
const { ensureDataRootIsolationSecure } = require('../automation/isolation');

function argValue(name) { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : null; }
const SIZES = (argValue('--sizes') || '10,100,1000').split(',').map(Number);
const JSON_MODE = process.argv.includes('--json');
const HEADLESS = process.argv.includes('--headless');
const RENDER_BUDGET_MS = argValue('--render-budget-ms') === null ? null : Number(argValue('--render-budget-ms'));
const APP = path.resolve(__dirname, '..');
if (HEADLESS && process.platform === 'linux') app.commandLine.appendSwitch('ozone-platform', 'headless');



// Same trusted-sender contract as main.js (window + exact index.html URL).
let win = null;
let statusReads = null;
function assertTrustedIpcSender(event) {
  if (!win || win.isDestroyed() || event?.sender !== win.webContents) {
    throw new Error('untrusted IPC sender');
  }
  const senderUrl = String(event.sender.getURL?.() || '');
  const expected = pathToFileURL(path.join(APP, 'index.html')).href;
  if (senderUrl !== expected && !senderUrl.startsWith(expected + '?') && !senderUrl.startsWith(expected + '#')) {
    throw new Error('untrusted IPC document');
  }
}
function registerTrustedIpc(channel, handler) {
  const { ipcMain } = require('electron');
  if (!ipcMain?.handle) throw new Error('benchmark-real-render must run under the Electron runtime (electron cli.js), not plain node');
  ipcMain.handle(channel, (event, ...args) => {
    assertTrustedIpcSender(event);
    const capture = statusReads && (channel === 'profiles:status' || channel === 'profiles:status-delta');
    const start = capture ? performance.now() : 0;
    const result = handler(event, ...args);
    if (capture) {
      statusReads.push({ channel, handlerMs: performance.now() - start, bytes: Buffer.byteLength(JSON.stringify(result)) });
    }
    return result;
  });
}

// Minimal main-process surface the renderer boot path actually awaits:
// getInfo (initialize), getSyncState, profileStatus, syncProfiles, onEvent,
// plus lenient no-op stubs for channels the UI calls lazily later. Anything
// the benchmark does not model answers from real engine state where the real
// data path exists, and a safe default otherwise.
function registerBootIpc() {
  const { ipcMain } = require('electron');
  const guard = (channel, handler) => {
    ipcMain.handle(channel, (event, ...args) => {
      assertTrustedIpcSender(event);
      return handler(event, ...args);
    });
  };
  guard('system:info', () => ({
    appVersion: require('../package.json').version,
    platform: process.platform,
    closeAction: 'tray',
    kernel: { engine: 'chromium' },
    ready: true,
  }));
  guard('system:get-storage', () => ({ profileRoot: state._engine.getProfileDataRoot(),
    defaultProfileRoot: state.profileRoot, running: state._engine.running.size, warnings: [] }));
  guard('sync:state', () => ({ active: false, master: null, selected: [] }));
  guard('sync:sessions', () => state._engine ? state._engine.sessions() : []);
  guard('extensions:list', () => state._engine.listExtensions());
  guard('accounts:list', () => []);
  guard('transfers:list', () => []);
  guard('kernel:list-installed', () => state._engine.kernelManager.listInstalledKernels());
  // Lenient catch-all: the UI may probe optional surfaces on interaction;
  // those never run during the measurement and must not crash it.
  for (const channel of [
    'system:set-close-action', 'system:set-ui-chrome', 'sync:settings:get', 'sync:settings:set', 'app:update-check',
    'proxy:list', 'rpa:list', 'clipboard:read', 'client-settings:save',
    'ua:build', 'system:get-client-settings', 'system:choose-storage', 'system:reset-storage',
    'system:open-storage', 'sync:get-settings', 'sync:selection', 'automation:app-center',
  ]) {
    ipcMain.handle(channel, (event) => {
      assertTrustedIpcSender(event);
      return null;
    });
  }
}

const RENDERER_MEASURE = `(async (size) => {
  const known = new Map((await window.ops.profileStatus()).map((row) => [row.id, row.rev]));
  const fleet = Array.from({ length: size }, (_, i) => ({
    id: 'render-' + i, name: '环境 ' + i, number: i + 1,
    rev: known.get('render-' + i),
    os: 'Windows', language: 'en-US', width: 1280, height: 820,
    networkMode: 'direct', proxy: 'Direct',
    privacy: { cores: 8, memory: 8, customArgs: '' },
    platform: { type: 'social', name: 'Example', username: 'user' + i },
    cookies: '', startUrl: 'https://example.test/start',
    favorite: i % 7 === 0, tag: i % 5 === 0 ? 'work' : '',
  }));
  // Real IPC lane the UI uses on boot: renderer local state -> engine -> status.
  engineProfiles = await window.ops.syncProfiles(fleet);
  const fleetIds = new Set(fleet.map((row) => row.id));
  ui.profiles = engineProfiles.filter((row) => fleetIds.has(row.id)).map(normalizeProfileSettings);
  activeGroupFilter = 'all'; activeListTab = 'all'; profilePage = 1;
  document.getElementById('profile-search').value = '';
  invalidateViewCache(['profiles', 'groups', 'sync']);
  switchView('profiles');
  const p = (arr, q) => arr[Math.min(arr.length - 1, Math.ceil((q / 100) * arr.length) - 1)];
  const out = { size, pageSizes: {} };
  // The list view is paginated (10/20/50/100 rows). DOM cost is per-page and
  // fleet-independent; the fleet-scaled part is the filter+summarize pass that
  // runs over ALL rows on every render. Measure both, at every page size.
  for (const pageSize of [10, 100]) {
    // Set the page size through the UI's own change path (updates the live
    // profilePageSize variable, not just localStorage).
    const sel = document.getElementById('profile-page-size');
    if (sel) {
      sel.value = String(pageSize);
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }
    renderProfiles(); // warm-up with this page size
    const rows = [];
    const filterSamples = [];
    const stableIcon = document.querySelector('svg[data-lucide]');
    for (let r = 0; r < 20; r += 1) {
      const f0 = performance.now();
      const summary = window.OpenBrowserProfileList.summarizeProfiles(ui.profiles, () => false);
      const filtered = window.OpenBrowserProfileList.filterProfiles({ profiles: ui.profiles, summary, search: '', groupFilter: '', trash: 'active' });
      window.OpenBrowserProfileList.paginate(filtered, 1, pageSize);
      filterSamples.push(performance.now() - f0);
      const t0 = performance.now();
      renderProfiles();
      const renderMs = performance.now() - t0;
      const t1 = performance.now();
      document.querySelectorAll('#profile-list tr, [data-profile-id]').forEach((el) => void el.getBoundingClientRect());
      const layoutMs = performance.now() - t1;
      rows.push({ renderMs, layoutMs });
    }
    rows.sort((a, b) => a.renderMs - b.renderMs);
    filterSamples.sort((a, b) => a - b);
    out.pageSizes[pageSize] = {
      renderMedianMs: +p(rows.map((x) => x.renderMs), 50).toFixed(2),
      renderP95Ms: +p(rows.map((x) => x.renderMs), 95).toFixed(2),
      layoutMedianMs: +p(rows.map((x) => x.layoutMs), 50).toFixed(2),
      filterFleetP95Ms: +p(filterSamples, 95).toFixed(2),
      domNodes: document.querySelectorAll('*').length,
      profileRows: document.querySelectorAll('#profile-table tr[data-profile-id]').length,
    };
    if (stableIcon && !stableIcon.isConnected) throw new Error('No-op rendering replaced an existing icon');
    if (out.pageSizes[pageSize].profileRows !== Math.min(size, pageSize)) throw new Error('Benchmark fleet/page mismatch: ' + JSON.stringify({ size, pageSize, profilePageSize, uiRows: ui.profiles.length, actualRows: out.pageSizes[pageSize].profileRows, filtered: filteredProfilesForCurrentView().length }));
  }
  out.domNodes = out.pageSizes[100].domNodes;
  // Exercise the same cached query/sort path used by paging and selection.
  out.queryScenarios = {};
  const search = document.getElementById('profile-search');
  const oldQuery = search.value, oldSort = profileSort;
  try {
    for (const [name, query, sort] of [
      ['text', 'render-', { key: 'number', dir: 1 }],
      ['account', 'account::user', { key: 'name', dir: -1 }],
      ['tag', 'tag::work', { key: 'updated', dir: -1 }],
    ]) {
      search.value = query; profileSort = sort;
      const started = performance.now();
      const result = filteredProfilesForCurrentView();
      const coldFilterMs = performance.now() - started;
      const samples = [];
      for (let r = 0; r < 20; r++) {
        const start = performance.now(); renderProfiles(); samples.push(performance.now() - start);
        if (filteredProfilesForCurrentView() !== result) throw new Error('Unchanged query rebuilt the fleet projection');
      }
      samples.sort((a, b) => a - b);
      out.queryScenarios[name] = { coldFilterMs: +coldFilterMs.toFixed(2), count: result.length,
        renderP95Ms: +p(samples, 95).toFixed(2) };
    }
  } finally { search.value = oldQuery; profileSort = oldSort; renderProfiles(); }
  // Drive the actual renderer command helper and group action through preload,
  // trusted IPC, the engine and SQLite, rather than only timing their stubs.
  await commitProfilePatches([{ id: 'render-0', patch: { tag: 'desktop-tag', note: 'desktop-note' } }]);
  ui.groups = [{ id: 'desktop-group', name: 'Desktop group' }];
  selectedProfiles = new Set(['render-0', 'render-' + (size - 1)]);
  await assignSelectedToGroup('desktop-group');
  const verified = await window.ops.profileStatus();
  const selected = verified.find((row) => row.id === 'render-0');
  if (selected.tag !== 'desktop-tag' || selected.note !== 'desktop-note' || selected.groupId !== 'desktop-group'
    || ui.profiles[0].groupId !== 'desktop-group' || verified.find((row) => row.id === 'render-1').groupId === 'desktop-group') {
    throw new Error('Desktop metadata edits did not remain scoped to the selection');
  }
  out.metadataOperations = { tagged: true, noted: true, grouped: true, unselectedPreserved: true };
  const confirm = confirmAction;
  try {
    confirmAction = async () => true;
    document.getElementById('renumber-profiles').click();
    const deadline = performance.now() + 15000;
    for (;;) {
      const numbered = await window.ops.profileStatus();
      const byId = new Map(numbered.map((row) => [row.id, row]));
      if (ui.profiles.every((row, index) => byId.get(row.id)?.number === index + 1
        && byId.get(row.id)?.name === String(index + 1))) break;
      if (performance.now() > deadline) throw new Error('Desktop renumbering did not finish');
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    out.metadataOperations.renumbered = true;
  } finally { confirmAction = confirm; }
  // Editor save + conflict-retry path against the real engine (the P1-a
  // contract): open the real editor state, save via applyProfileCommands with
  // the row's real rev, force an engine-side write underneath, confirm the
  // stale save is rejected and a new edit based on the refreshed row lands.
  out.editorConflict = null;
  try {
    const row = await window.ops.profileStatus();
    const target = row.find((item) => item.id === 'render-0');
    if (!target) throw new Error('render-0 missing from status');
    // 1) clean save
    const clean = window.OpenBrowserIpcResult.unwrapIpcResult(await window.ops.applyProfileCommands([{
      kind: 'modify', id: 'render-0', baseRev: target.rev,
      profile: { ...target, name: '环境 0 (编辑保存)' },
    }]));
    const savedRev = clean.find((item) => item.id === 'render-0').rev;
    // 2) engine-side write the renderer never sees (stale base)
    const staleSave = await window.ops.applyProfileCommands([{
      kind: 'modify', id: 'render-0', baseRev: target.rev,
      profile: { ...target, name: '环境 0 (旧版本保存)' },
    }]).then((result) => {
      window.OpenBrowserIpcResult.unwrapIpcResult(result);
      return 'landed';
    }).catch((error) => error?.code || String(error));
    // 3) resync + retry against the fresh revision
    const fresh = await window.ops.profileStatus();
    const freshRow = fresh.find((item) => item.id === 'render-0');
    const retried = window.OpenBrowserIpcResult.unwrapIpcResult(await window.ops.applyProfileCommands([{
      kind: 'modify', id: 'render-0', baseRev: freshRow.rev,
      profile: { ...freshRow, name: '环境 0 (重试保存)' },
    }]));
    const finalName = retried.find((item) => item.id === 'render-0').name;
    out.editorConflict = { savedRev, staleSave, finalName };
  } catch (error) {
    out.editorConflict = { error: String(error?.message || error) };
  }
  // Delta poll lane vs full lane, measured in the real renderer over the real
  // IPC bridge: payload bytes per poll at this fleet size.
  out.pollLane = null;
  try {
    const fullBytes = new Blob([JSON.stringify(await window.ops.profileStatus())]).size;
    let rows = [];
    const responses = [];
    const controller = window.OpenBrowserStatusController.createStatusController({
      getRows: () => rows, setRows: (value) => { rows = value; },
      fetchFull: () => window.ops.profileStatus(),
      fetchDelta: async (watermark) => {
        const delta = await window.ops.profileStatusDelta(watermark);
        responses.push({ bytes: new Blob([JSON.stringify(delta)]).size, full: delta.full });
        return delta;
      },
    });
    await controller.refresh();
    await controller.refresh();
    if (responses.length !== 2 || responses[1].full !== false) throw new Error('steady poll did not use the incremental lane');
    out.pollLane = { fullBytes, deltaFirstBytes: responses[0].bytes, steadyBytes: responses[1].bytes };
  } catch (error) {
    out.pollLane = { error: String(error?.message || error) };
  }
  // Renderer has no node integration: approximate committed JS heap via the
  // Blink extension when present, else -1 (filled from app metrics in the
  // main process).
  out.rendererRssMb = (performance.memory ? +(performance.memory.usedJSHeapSize / 1048576).toFixed(1) : -1);
  return out;
})`;

async function measureLifecycleRefresh() {
  await win.webContents.executeJavaScript('refreshStatus()', true);
  statusReads = [];
  try {
    // Exercise both legacy UI actions against the synthetic SQLite fixture.
    await win.webContents.executeJavaScript(`(async () => {
      const id = 'render-0';
      const row = () => ui.profiles.find(profile => profile.id === id);
      const confirm = confirmAction;
      confirmAction = async () => true;
      try {
        await trashProfile(id);
        if (!row()?.trashed || !profileEngine(id).trashed) throw new Error('Trash state was not published');
        await restoreProfile(id);
        if (!row() || row().trashed || profileEngine(id).trashed) throw new Error('Restore state was not published');
      } finally { confirmAction = confirm; }
    })()`, true);
    return {
      fullReads: statusReads.filter(read => read.channel === 'profiles:status').length,
      deltaReads: statusReads.filter(read => read.channel === 'profiles:status-delta').length,
      responseBytes: statusReads.reduce((total, read) => total + read.bytes, 0),
      handlerMs: +statusReads.reduce((total, read) => total + read.handlerMs, 0).toFixed(3),
    };
  } finally {
    statusReads = null;
  }
}

async function measureSize(size) {
  const engine = state._engine;
  // Per-size isolation through distinct ids: the engine, store and caches are
  // real and shared (exactly like a live app whose fleet grows); each size
  // seeds its own rows so render cost reflects that fleet alone.
  const loop = new LoopMonitor().start();
  const result = await win.webContents.executeJavaScript(`(${RENDERER_MEASURE})(${size})`, true);
  const loopStats = loop.stop();
  const lifecycleRefresh = await measureLifecycleRefresh();
  await engine.flushPersistence();
  // Blink-side JS heap when available; otherwise the renderer process RSS from
  // the process metrics Electron exposes to the main process.
  const rendererMetrics = app.getAppMetrics?.().find((entry) => entry.type === 'Renderer' && !entry.webContents?.isDestroyed?.());
  result.rendererRssMb = result.rendererRssMb >= 0
    ? result.rendererRssMb
    : +((rendererMetrics?.memory?.workingSetSize || 0) / 1024).toFixed(1);
  return {
    ...result,
    lifecycleRefresh,
    mainLoop: loopStats,
  };
}

const state = { _engine: null, profileRoot: null, dbRoot: null, dataRoot: null };

/**
 * Real-kernel session phase (R2): spawn REAL Chrome Stable kernels (one per
 * profile — the engine auto-resolves Browserapp/kernels/chrome-stable, no
 * environment setup needed), wait for CDP readiness, then measure the
 * engine.sessions() inventory lane against the real kernel, and stop
 * everything with leak verification at the end.
 *
 * This complements the fake-kernel HTTP stand-in in benchmark-real-load.js:
 * there the transport is modeled; here the full spawn → CDP boot → /json/list
 * round-trip runs against the real binary the product ships.
 */
async function runRealKernelSessions(engine) {
  if (process.env.OPENBROWSER_CHROMIUM_BINARY) await engine.kernelManager.setCustomBinary(process.env.OPENBROWSER_CHROMIUM_BINARY);
  // Container-sane default: one real Chrome instance. Each extra instance
  // multiplies memory/thread pressure; in a constrained sandbox two
  // simultaneous spawns can crash in the zygote (verified — SIGABRT at N=2),
  // which is a container limit, not a product defect. Override with
  // REAL_KERNEL_SESSIONS=N on hosts that can afford it.
  const SESSIONS = Math.max(1, Math.min(10, Number(process.env.REAL_KERNEL_SESSIONS || 1)));
  const ids = Array.from({ length: SESSIONS }, (_, i) => `render-${i}`);
  const seeded = ids.map((id) => engine.profiles.get(id)).filter(Boolean);
  if (seeded.length < SESSIONS) throw new Error(`only ${seeded.length}/${SESSIONS} seed profiles present in the engine`);

  const report = { requested: SESSIONS, spawnMs: null, running: 0, rows: 0, failures: 0, wallSingleMs: null, wallDoubleMs: null, stopLeftovers: [] };

  // Spawn: real Chrome Stable per profile; about:blank keeps navigation noise
  // out of the measurement. The run itself is launched with OPENBROWSER_HEADLESS
  // (the app's own supported switch) plus --no-sandbox per profile via
  // privacy.customArgs — both are required in a container; a GUI launch here
  // dies in the zygote sandbox (verified: direct spawn probes).
  const spawnStart = performance.now();
  await Promise.all(seeded.map((profile) => engine.start({
    ...profile,
    platform: { ...profile.platform, startUrl: 'about:blank' },
    startUrl: 'about:blank',
    privacy: { ...(profile.privacy || {}), noSandbox: process.env.OPENBROWSER_NATIVE_NO_SANDBOX === '1' },
    // The engine's stored seed carries advanced.startUrls = "about:blank"
    // (mirrored by the sanitizer); headless Chrome rejects multiple CLI
    // targets, so keep exactly one startup URL.
    advanced: { ...(profile.advanced || {}), startUrls: '' },
  })));

  // Wait for CDP readiness (spawn returns after the start pipeline; poll the
  // running map until every instance exposes a CDP port).
  const deadline = Date.now() + 90000;
  for (;;) {
    const ready = engine.runningWithCdp([...engine.running.keys()]).length;
    if (ready >= SESSIONS) break;
    if (Date.now() > deadline) throw new Error(`only ${ready}/${SESSIONS} kernels reached CDP readiness`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  report.spawnMs = +(performance.now() - spawnStart).toFixed(0);
  report.running = engine.running.size;

  // Inventory lane, single caller.
  const t0 = performance.now();
  const rows = await engine.sessions();
  report.wallSingleMs = +(performance.now() - t0).toFixed(1);
  report.rows = rows.length;
  report.failures = rows.filter((row) => row.error).length;

  // Two concurrent callers: the shared-query dedup contract must converge to
  // one batch — wall time must not double versus the single call.
  const t1 = performance.now();
  const [againA, againB] = await Promise.all([engine.sessions(), engine.sessions()]);
  report.wallDoubleMs = +(performance.now() - t1).toFixed(1);
  if (againA.length !== againB.length) throw new Error('concurrent callers disagree on row count');

  // Teardown with leak verification: engine.stop runs the full process-tree
  // cleanup per profile; afterwards the running map must be empty.
  await Promise.allSettled(ids.map((id) => engine.stop(id).catch(() => {})));
  await new Promise((resolve) => setTimeout(resolve, 500));
  report.stopLeftovers = [...engine.running.keys()];
  return report;
}

/** Lazily built engine: the renderer's boot sequence fires its first
 * profiles:sync/profileStatus during initialize(), before any benchmark size
 * exists. Building on first IPC use gives those boot calls a real engine with
 * a real store, so the measured renderer is the fully booted real UI. */
async function ensureEngine() {
  if (state._engine) return state._engine;
  const engine = new BrowserEngine(app, { profileDataRoot: state.profileRoot, dbPath: path.join(state.dbRoot, 'boot.db') });
  await engine.init(path.join(APP, 'bundled-extension'));
  state._engine = engine;
  return engine;
}

async function main() {
  if (RENDER_BUDGET_MS !== null && (!Number.isFinite(RENDER_BUDGET_MS) || RENDER_BUDGET_MS <= 0)) {
    throw new Error('--render-budget-ms requires a finite positive number');
  }
  if (process.platform === 'linux' && !process.env.DISPLAY && !HEADLESS) {
    console.error('real-render benchmark needs a display (run under xvfb-run -a).');
    app.exit(2);
    return;
  }
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-real-render-'));
  state.dataRoot = dataRoot;
  app.setPath('userData', dataRoot);
  const profileDataRoot = path.join(dataRoot, 'profiles');
  fs.mkdirSync(profileDataRoot, { recursive: true });
  state.profileRoot = profileDataRoot;
  state.dbRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-real-render-db-'));
  const isolation = await ensureDataRootIsolationSecure(profileDataRoot);
  if (!isolation.ok) throw new Error(isolation.message);

  registerBootIpc();
  // Build the engine BEFORE registering profile IPC: registerProfileIpc
  // captures the engine value once (main/profile-ipc.js destructures it at
  // call time), so it must already exist here.
  await ensureEngine();
  registerProfileIpc({
    registerTrustedIpc,
    engine: state._engine,
    sanitizeIds: (ids) => ids,
    beforeRemove: () => {},
  });

  await app.whenReady();
  win = new BrowserWindow({
    width: 1440, height: 900, show: false,
    webPreferences: { preload: path.join(APP, 'preload.js'), contextIsolation: true },
  });
  await win.loadFile(path.join(APP, 'index.html'));
  await win.webContents.executeJavaScript('typeof window.renderProfiles', true); // renderer booted
  if (!await win.webContents.executeJavaScript('window.OpenBrowserApp.whenReady()', true)) {
    const logs = await win.webContents.executeJavaScript('window.OpenBrowserApp.ui.logs.slice(0, 5)', true);
    throw new Error('Renderer initialization failed before the desktop gate: ' + JSON.stringify(logs));
  }

  const reports = [];
  for (const size of SIZES) {
    const report = await measureSize(size);
    if (report.editorConflict?.error || report.editorConflict?.staleSave !== 'PROFILE_STALE_REV' || report.pollLane?.error) {
      throw new Error('Desktop behavior gate failed: ' + JSON.stringify({ editorConflict: report.editorConflict, pollLane: report.pollLane }));
    }
    for (const [pageSize, measurement] of Object.entries(report.pageSizes)) {
      if (RENDER_BUDGET_MS !== null && measurement.renderP95Ms > RENDER_BUDGET_MS) {
        throw new Error(`Render budget exceeded: N=${size}, page=${pageSize}, p95=${measurement.renderP95Ms}ms, budget=${RENDER_BUDGET_MS}ms`);
      }
    }
    for (const [name, measurement] of Object.entries(report.queryScenarios)) {
      if (RENDER_BUDGET_MS !== null && measurement.renderP95Ms > RENDER_BUDGET_MS) {
        throw new Error(`Query render budget exceeded: N=${size}, query=${name}, p95=${measurement.renderP95Ms}ms, budget=${RENDER_BUDGET_MS}ms`);
      }
    }
    reports.push(report);
  }

  // R2: real-kernel sessions against the shipped Chrome Stable binary.
  let kernel = null;
  if (process.argv.includes('--skip-kernel')) kernel = { skipped: true, reason: 'desktop-only gate requested' };
  else {
    try { kernel = await runRealKernelSessions(state._engine); }
    catch (error) { kernel = { error: String(error?.message || error) }; }
  }

  // Teardown: engine holds sqlite handles + a start-page server; flush both.
  await state._engine?.stopAll?.();
  await state._engine?.flushPersistence?.();
  try { await state._engine?.startPageServer?.stop?.(); } catch (_) {}
  if (process.argv.includes('--require-kernel') && kernel?.error) throw new Error('Real kernel gate failed: ' + kernel.error);

  if (JSON_MODE) {
    console.log(JSON.stringify({ node: process.version, electron: process.versions.electron, headless: HEADLESS, renderBudgetMs: RENDER_BUDGET_MS, reports, kernel }, null, 1));
  } else {
    console.log(`real-render benchmark — Electron ${process.versions.electron}, Chromium ${process.versions.chrome}, window 1440x900`);
    for (const r of reports) {
      for (const [pageSize, m] of Object.entries(r.pageSizes)) {
        console.log([
          `N=${String(r.size).padStart(4)}`,
          `page=${String(pageSize).padStart(3)}`,
          `render med ${String(m.renderMedianMs).padStart(7)}ms`,
          `p95 ${String(m.renderP95Ms).padStart(7)}ms`,
          `layout med ${String(m.layoutMedianMs).padStart(6)}ms`,
          `filter fleet p95 ${String(m.filterFleetP95Ms).padStart(7)}ms`,
          `DOM ${String(m.domNodes).padStart(6)}`,
          `rows ${String(m.profileRows).padStart(5)}`,
          `JSheap ${String(r.rendererRssMb).padStart(6)}MB`,
          `mainLoop p95 ${r.mainLoop.p95Ms.toFixed(2)}ms`,
          `p99 ${r.mainLoop.p99Ms.toFixed(2)}ms`,
        ].join('  '));
      }
      if (r.editorConflict) {
        const ec = r.editorConflict;
        console.log(`     editor-conflict: clean save rev=${ec.savedRev}, stale=${ec.staleSave}, retry name="${ec.finalName}"`);
      }
      if (r.pollLane) {
        const pl = r.pollLane;
        if (pl.error) console.log(`     poll-lane: ERROR ${pl.error}`);
        else console.log(`     poll-lane: full ${pl.fullBytes}B, delta-first ${pl.deltaFirstBytes}B, steady ${pl.steadyBytes}B`);
      }
      const refresh = r.lifecycleRefresh;
      console.log(`     trash and restore: ${refresh.responseBytes}B across ${refresh.fullReads} full and ${refresh.deltaReads} delta reads`);
    }
    if (kernel) {
      if (kernel.error) console.log(`kernel-sessions: ERROR ${kernel.error}`);
      else {
        console.log(`kernel-sessions: ${kernel.running}/${kernel.requested} real Chrome Stable, spawn ${kernel.spawnMs}ms, sessions single ${kernel.wallSingleMs}ms / double ${kernel.wallDoubleMs}ms, rows ${kernel.rows}, failures ${kernel.failures}, stop-leftovers ${kernel.stopLeftovers.length ? kernel.stopLeftovers.join(',') : 'none'}`);
      }
    }
  }
  state._engine?.sqliteStore?.close?.();
  win?.destroy();
  for (const root of [dataRoot, state.dbRoot]) { try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) {} }
  app.exit(0);
}

main().catch(async (error) => {
  console.error('REAL_RENDER_FAILED:', error);
  try { await state._engine?.stopAll?.(); } catch (_) {}
  try { await state._engine?.startPageServer?.stop?.(); } catch (_) {}
  try { state._engine?.sqliteStore?.close?.(); } catch (_) {}
  try { win?.destroy(); } catch (_) {}
  for (const root of [state.dataRoot, state.dbRoot]) {
    if (root) { try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) {} }
  }
  app.exit(1);
});
