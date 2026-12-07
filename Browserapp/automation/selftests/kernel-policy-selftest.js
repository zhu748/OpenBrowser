'use strict';

const assert = require('assert');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const https = require('https');
const Module = require('module');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const {
  BrowserKernelManager,
  cftPlatformKey,
  downloadFile,
  validateArchiveMemberName,
  safeInstalledBinary,
  findOpenBrowserKernelBinary,
  findBundledWayfernKernel,
  findBundledChromeForTesting,
  findBundledChromeStable,
  isOpenBrowser148SupportedHost,
  isMacX64Host,
  isWayfernKernel,
  isIntegratedKernelCdpReady,
  termsAcceptanceArgsForKernel,
  SOURCE_OPENBROWSER,
  SOURCE_WAYFERN,
  SOURCE_CFT,
  SOURCE_CHROME_STABLE,
} = require('../browser-kernel');
const { BrowserEngine, systemBrowserCandidatesForPlatform } = require('../../engine');
const { Downloader } = require('../downloader');
const { createKernelCatalog } = require('../kernel/catalog');
const { CHROMIUM_CATALOG_URL, FIREFOX_RELEASES_URL, FIREFOX_VERSIONS_URL, firefoxPlatformDir } = require('../kernel-versions');
const { ensureManifest } = require('../asset-integrity');

function cftBinary(root) {
  const platform = process.platform === 'darwin'
    ? (process.arch === 'arm64' ? 'chrome-mac-arm64' : 'chrome-mac-x64')
    : process.platform === 'win32'
      ? 'chrome-win64'
      : 'chrome-linux64';
  if (process.platform === 'darwin') {
    return path.join(root, 'kernels', 'chrome-for-testing', platform, 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing');
  }
  return path.join(root, 'kernels', 'chrome-for-testing', platform, process.platform === 'win32' ? 'chrome.exe' : 'chrome');
}

async function checkWindowsBrowserProbe(root) {
  const binary = path.join(root, 'Chrome for Testing', 'chrome.exe');
  await fsp.mkdir(path.dirname(binary), { recursive: true });
  await fsp.writeFile(binary, 'fixture');
  const version = '148.0.7778.178';
  const child = Object.assign(new EventEmitter(), { pid: 1, exitCode: null, signalCode: null });
  child.kill = () => setImmediate(() => { child.exitCode = 0; child.emit('exit', 0); });
  const filename = require.resolve('../browser-kernel');
  const compiled = new Module(filename, module);
  const originalRequire = Module.createRequire(filename);
  const childProcess = {
    execFile(command, args, options, callback) {
      assert.equal(command, 'powershell.exe', 'Windows should read EXE metadata without launching Chrome');
      assert.match(args.at(-1), /-LiteralPath.*\.VersionInfo/);
      assert.equal(options.env.OPENBROWSER_KERNEL_VERSION_PATH, binary);
      callback(null, { stdout: `Google Chrome for Testing ${version}\r\n`, stderr: '' });
    },
    spawn(executable, args) {
      assert.equal(executable, binary);
      assert.ok(args.includes('--headless=new'));
      const profile = args.find(arg => arg.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);
      fs.writeFileSync(path.join(profile, 'DevToolsActivePort'), '12345\n');
      return child;
    },
  };
  const http = { get(url, _options, callback) {
    assert.equal(url, 'http://127.0.0.1:12345/json/version');
    const response = new PassThrough();
    response.statusCode = 200;
    callback(response);
    response.end(JSON.stringify({ Browser: `Chrome/${version}`, 'Protocol-Version': '1.3' }));
    return new EventEmitter();
  } };
  compiled.filename = filename;
  compiled.require = name => name === 'child_process' ? childProcess : name === 'http' ? http : originalRequire(name);
  compiled._compile(fs.readFileSync(filename, 'utf8'), filename);

  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...descriptor, value: 'win32' });
  try {
    const manager = new compiled.exports.BrowserKernelManager(root);
    const result = await manager.probeBrowserBinary(binary);
    assert.deepEqual(result, { path: binary, version, browser: `Chrome/${version}`, protocolVersion: '1.3' });
    assert.equal(await manager.readInstalledVersion({ path: binary, version: 'custom', engine: 'chromium' }), version);
    assert.deepEqual(await fsp.readdir(manager.kernelsRoot), [], 'isolated probe directory was removed');
  } finally { Object.defineProperty(process, 'platform', descriptor); }
  console.log('  PASS  Windows reads PE version metadata and verifies Chrome through its isolated CDP probe');
}

async function checkVersionedInstall(root) {
  const engine = new BrowserEngine({ getPath: () => path.join(root, 'versioned') });
  const manager = engine.kernelManager;
  manager.resolveInstalled = () => null;
  const version = '160.0.8157.0';
  const parent = path.join(manager.kernelsRoot, 'chromium-versions');
  const target = path.join(parent, version);
  const executable = process.platform === 'win32' ? 'chrome.exe' : 'chrome';
  const binary = path.join(target, executable);
  await fsp.mkdir(target, { recursive: true });
  await fsp.writeFile(binary, 'previous');
  const prepare = async staged => {
    const file = path.join(staged, executable);
    await fsp.writeFile(file, 'replacement');
    assert.equal((await manager.baselineTree(staged)).status, 'baselined');
    assert.equal(await fsp.readFile(binary, 'utf8'), 'previous');
    return { path: file };
  };
  const stage = callback => manager.stageVersionedKernel(target, 'chromium', version, callback);
  await assert.rejects(stage(async staged => {
    await prepare(staged);
    throw Error('fixture validation failed');
  }), /fixture validation failed/);
  await assert.rejects(stage(async staged => {
    const result = await prepare(staged);
    await fsp.rm(staged, { recursive: true });
    return result;
  }), { code: 'ENOENT' });
  assert.equal(await fsp.readFile(binary, 'utf8'), 'previous', 'failed install keeps the old binary');
  const profile = { id: 'opening', engineVersion: version };
  engine.candidates = () => [{ engine: 'chromium', independent: true, path: binary, version }];
  await assert.rejects(stage(async staged => {
    const result = await prepare(staged);
    engine.starting.set(profile.id, { lifecycleGeneration: 1 });
    engine.chooseBrowser(profile, 'chromium', 1);
    return result;
  }), /正在使用中/);
  await assert.rejects(manager.deleteKernel({ engine: 'chromium', version }), /正在使用中/);
  assert.equal(await fsp.readFile(binary, 'utf8'), 'previous');
  engine.starting.clear();
  engine.running.set(profile.id, { browser: { path: binary } });
  await assert.rejects(manager.deleteKernel({ engine: 'chromium', version }), /正在使用中/);
  engine.running.clear();
  assert.deepEqual(await stage(prepare), { path: binary });
  assert.equal(await fsp.readFile(binary, 'utf8'), 'replacement');
  assert.equal((await ensureManifest(target)).status, 'ok', 'the staged manifest remains valid in the final directory');
  assert.deepEqual(await fsp.readdir(parent), [version]);
  await manager.deleteKernel({ engine: 'chromium', version });
  assert.deepEqual(await fsp.readdir(parent), []);
  console.log('  PASS  versioned kernel staging preserves old installs and protects starting/running profiles');
}

async function checkConcurrentKernelRequests(root) {
  const progress = [];
  const manager = new BrowserKernelManager(root, { onProgress: event => progress.push(event) });
  const platform = cftPlatformKey();
  const version = '160.0.8157.0';
  const firefoxVersion = '159.0.1';
  let fetches = 0;
  let fail = false;
  let installed = [];
  const catalog = createKernelCatalog({
    root: path.join(root, 'catalog'),
    fetchJson: async (url) => {
      if (url === FIREFOX_RELEASES_URL) return { releases: { stable: { category: 'stability', version: firefoxVersion } } };
      if (url === FIREFOX_VERSIONS_URL) return { FIREFOX_ESR: '153.6.0esr' };
      assert.equal(url, CHROMIUM_CATALOG_URL);
      fetches += 1;
      if (fail) throw Error('failed');
      return { versions: [{ version, downloads: { chrome: [{ platform, url: 'https://storage.googleapis.com/test/chrome.zip' }] } }] };
    },
    listInstalledKernels: () => installed,
  });
  const refresh = () => catalog.listChromiumVersions({ refresh: true });
  const responses = await Promise.all([refresh(), refresh(), refresh()]);
  assert.deepEqual(responses, [responses[0], responses[0], responses[0]]);
  assert.equal(fetches, 1);
  assert.equal(responses[0].versions[0].installed, false);
  installed = [{ engine: 'chromium', version }, { engine: 'firefox', version: firefoxVersion }];
  assert.equal((await catalog.listChromiumVersions()).versions[0].installed, true);
  assert.equal(fetches, 1, 'a valid catalog is reused from disk');
  if (firefoxPlatformDir()) {
    const firefox = await catalog.listFirefoxVersions();
    assert.deepEqual(firefox.versions, [
      { version: firefoxVersion, channel: 'release', installed: true },
      { version: '153.6.0esr', channel: 'esr', installed: false },
    ]);
    assert.deepEqual(await catalog.listFirefoxVersions(), firefox);
  }
  fail = true;
  await assert.rejects(refresh(), /failed/);
  fail = false;
  assert.equal((await refresh()).versions[0].version, version);
  assert.equal(fetches, 3, 'a rejected catalog refresh can be retried');

  const transfers = [];
  const start = Downloader.prototype.start;
  Downloader.prototype.start = function () {
    return new Promise(resolve => transfers.push({ downloader: this, resolve }));
  };
  try {
    const download = (engine, version) => manager.downloadVersionedKernel({ engine, version,
      url: 'https://storage.googleapis.com/test/chrome.zip', archivePath: path.join(root, version + '.zip') });
    const first = download('chromium', '160');
    const second = download('firefox', '161');
    transfers[0].resolve({});
    await first;
    assert.deepEqual(manager.status().downloading, { engine: 'firefox', version: '161', phase: 'download' });
    assert.deepEqual(manager.cancelKernelDownload(), { canceled: true, engine: 'firefox', version: '161' });
    assert.equal(transfers[0].downloader.canceled, false);
    assert.equal(transfers[1].downloader.canceled, true);
    transfers[1].resolve({});
    await second;
    assert.equal(manager.status().downloading, null);
    assert.deepEqual(progress.map(({ phase, engine }) => [phase, engine]),
      [['download', 'chromium'], ['download', 'firefox'], ['canceled', 'firefox']]);
  } finally { Downloader.prototype.start = start; }
  console.log('  PASS  catalog requests share one refresh and downloads retain their own cancellation handles');
}

async function main() {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'openbrowser-kernel-'));
  // Windows 下 SQLite WAL 的 -shm/-wal 被打开的连接锁定，清理前必须显式关闭全部引擎
  const openEngines = [];
  try {
    await checkWindowsBrowserProbe(path.join(root, 'windows-probe'));
    await checkVersionedInstall(root);
    await checkConcurrentKernelRequests(path.join(root, 'network'));
    const binary = cftBinary(root);
    await fsp.mkdir(path.dirname(binary), { recursive: true });
    await fsp.writeFile(binary, '', 'utf8');
    await fsp.writeFile(path.join(root, 'kernels', 'kernel-meta.json'), JSON.stringify({
      binary: path.join(root, 'old-app-name', 'kernels', 'missing-browser'),
      source: 'chrome-for-testing',
      version: '123.0.0.0',
    }), 'utf8');

    // Manager without resourceRoots: only scans this temp userData.
    const manager = new BrowserKernelManager(root);
    await manager.loadMeta();
    assert.strictEqual(manager.status().kernel.path, binary);
    assert.strictEqual(manager.meta.binary, binary);
    console.log('  PASS  stale kernel metadata repaired to current data root');

    const bundledRoot = path.join(root, 'bundled-kernels', 'wayfern');
    const bundledBinary = path.join(bundledRoot, process.platform === 'win32' ? 'wayfern.exe' : 'wayfern');
    await fsp.mkdir(bundledRoot, { recursive: true });
    await fsp.writeFile(bundledBinary, '', 'utf8');
    await fsp.writeFile(path.join(bundledRoot, 'kernel.json'), JSON.stringify({ version: '149.0.0.0' }), 'utf8');
    const bundled = findBundledWayfernKernel([root]);
    assert.strictEqual(path.resolve(bundled.binary), path.resolve(bundledBinary));
    assert.strictEqual(isWayfernKernel({ path: bundledBinary }), true);
    assert.deepStrictEqual(termsAcceptanceArgsForKernel({ path: bundledBinary }), ['--accept-terms-and-conditions']);
    assert.deepStrictEqual(termsAcceptanceArgsForKernel({ path: binary, source: 'chrome-for-testing' }), []);
    console.log('  PASS  bundled Wayfern kernel discovered from packaged resource root');

    const cftResourceRoot = path.join(root, 'cft-resource');
    const packagedCft = cftBinary(cftResourceRoot);
    await fsp.mkdir(path.dirname(packagedCft), { recursive: true });
    await fsp.writeFile(packagedCft, '', 'utf8');
    await fsp.writeFile(path.join(cftResourceRoot, 'kernels', 'chrome-for-testing', 'kernel.json'), JSON.stringify({ version: '123.0.0.0' }), 'utf8');
    const bundledCft = findBundledChromeForTesting([cftResourceRoot]);
    assert.strictEqual(path.resolve(bundledCft.binary), path.resolve(packagedCft));
    const packagedManager = new BrowserKernelManager(path.join(root, 'packaged-user-data'), { resourceRoot: cftResourceRoot });
    await packagedManager.loadMeta();
    assert.strictEqual(packagedManager.status().kernel.source, SOURCE_CFT);
    assert.strictEqual(path.resolve(packagedManager.status().kernel.path), path.resolve(packagedCft));
    console.log('  PASS  bundled Chrome for Testing discovered from packaged resource root');

    const stableOverrideUserData = path.join(root, 'stable-override-user-data');
    const stableOverrideBinary = path.join(stableOverrideUserData, 'kernels', 'chrome-stable', 'opt', 'google', 'chrome', 'chrome');
    await fsp.mkdir(path.dirname(stableOverrideBinary), { recursive: true });
    await fsp.writeFile(stableOverrideBinary, '', 'utf8');
    await fsp.writeFile(path.join(stableOverrideUserData, 'kernels', 'kernel-meta.json'), JSON.stringify({
      binary: stableOverrideBinary,
      source: SOURCE_CHROME_STABLE,
      version: '151.0.0.0',
    }), 'utf8');
    const stableOverrideManager = new BrowserKernelManager(stableOverrideUserData, { resourceRoot: cftResourceRoot });
    await stableOverrideManager.loadMeta();
    assert.strictEqual(stableOverrideManager.status().kernel.source, SOURCE_CHROME_STABLE);
    assert.strictEqual(path.resolve(stableOverrideManager.status().kernel.path), path.resolve(stableOverrideBinary));
    console.log('  PASS  user-downloaded Chrome Stable overrides a legacy bundled CFT kernel');

    if (process.platform !== 'win32') {
      const unversioned = path.join(root, 'unversioned-chrome');
      const candidate = { path: unversioned, engine: 'chromium', version: 'bundled' };
      await fsp.writeFile(unversioned, '#!/bin/sh\nprintf "Google Chrome 158.0.8127.36\\n"\n', { mode: 0o700 });
      assert.deepStrictEqual(await Promise.all([manager.readInstalledVersion(candidate), manager.readInstalledVersion(candidate)]),
        ['158.0.8127.36', '158.0.8127.36']);
      await fsp.writeFile(unversioned, '#!/bin/sh\nprintf "Chromium 159.0.0.1\\n"\n');
      assert.strictEqual(await manager.readInstalledVersion(candidate), '159.0.0.1');
      console.log('  PASS  unversioned kernel uses binary version and updates after replacement');
    }

    const downloadManager = new BrowserKernelManager(path.join(root, 'download-user-data'));
    let requestedRelease = null;
    downloadManager.fetchChromeStableRelease = async () => ({
      version: 'stable',
      url: 'https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb',
      kind: 'deb',
      platform: 'linux-x64',
      source: SOURCE_CHROME_STABLE,
    });
    downloadManager.installChromeStable = async (release) => {
      requestedRelease = release;
      return { name: 'Google Chrome Stable', path: 'downloaded-chrome', version: '152.0.0.0', source: SOURCE_CHROME_STABLE, independent: true };
    };
    const downloaded = await downloadManager.ensureIntegrated();
    assert.strictEqual(requestedRelease.source, SOURCE_CHROME_STABLE);
    assert.strictEqual(downloaded.version, '152.0.0.0');
    console.log('  PASS  missing kernel dispatches to the Google Chrome Stable downloader');

    let forcedStableDownload = false;
    manager.fetchChromeStableRelease = async () => ({
      version: 'stable',
      url: 'https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb',
      kind: 'deb',
      platform: 'linux-x64',
      source: SOURCE_CHROME_STABLE,
    });
    manager.installChromeStable = async () => {
      forcedStableDownload = true;
      return { name: 'Google Chrome Stable', path: 'stable-chrome', version: '152.0.0.0', source: SOURCE_CHROME_STABLE, independent: true };
    };
    await manager.ensureIntegrated(true);
    assert.strictEqual(forcedStableDownload, true);
    console.log('  PASS  forced kernel download replaces the legacy Chrome for Testing package');

    const windowsManager = new BrowserKernelManager(path.join(root, 'windows-stable'));
    const version = '158.0.8127.88';
    const url = `https://storage.googleapis.com/chrome-for-testing-public/${version}/win64/chrome-win64.zip`;
    const tree = path.join(windowsManager.kernelsRoot, 'chromium-versions', version);
    const installedStable = { source: SOURCE_CFT, engine: 'chromium', version, tree };
    const downloads = [];
    windowsManager.fetchChromeForTestingRelease = async () => ({ source: SOURCE_CFT, version, url });
    windowsManager.resolveInstalled = () => ({ source: SOURCE_CFT, engine: 'chromium', version: '160.0.8157.0' });
    windowsManager.listInstalledKernels = () => [windowsManager.resolveInstalled(), installedStable];
    windowsManager.installChromeStable = () => assert.fail('Windows Stable must not use the enterprise MSI');
    windowsManager.installChromiumVersion = async (wanted, sourceUrl) => {
      downloads.push([wanted, sourceUrl]);
      await fsp.mkdir(tree, { recursive: true });
      await fsp.writeFile(path.join(tree, 'kernel.json'), JSON.stringify({ version, source: SOURCE_CFT }));
      return { ...installedStable, independent: true };
    };
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { ...platformDescriptor, value: 'win32' });
    try {
      // An extracted tree without a completed install receipt must retry.
      const stable = await windowsManager.downloadChromeStable();
      assert.strictEqual(stable.version, version);
      assert.deepStrictEqual(downloads, [[version, url]]);
      assert.deepStrictEqual(await windowsManager.downloadChromeStable(), stable);
      assert.strictEqual(downloads.length, 1);
      assert.strictEqual((await windowsManager.checkUpdate()).needsUpdate, false);
      windowsManager.fetchChromeForTestingRelease = async () => { throw Error('Stable catalog unavailable'); };
      await assert.rejects(windowsManager.downloadChromeStable(), /Stable catalog unavailable/);
    } finally {
      Object.defineProperty(process, 'platform', platformDescriptor);
    }
    console.log('  PASS  Windows Stable uses the official versioned ZIP, retries incomplete installs, and reuses completed ones');

    assert.throws(() => validateArchiveMemberName('../outside/chrome'));
    assert.throws(() => validateArchiveMemberName('/tmp/chrome'));
    assert.throws(() => validateArchiveMemberName('C:\\Windows\\chrome.exe'));
    assert.throws(() => validateArchiveMemberName('chrome.exe:payload'));
    assert.throws(() => validateArchiveMemberName('NUL.txt'));
    assert.strictEqual(validateArchiveMemberName('chrome dir/chrome'), 'chrome dir/chrome');
    console.log('  PASS  kernel archive path traversal rejected');

    const existingArchive = path.join(root, 'kernels', 'existing-wayfern.zip');
    await fsp.mkdir(path.dirname(existingArchive), { recursive: true });
    await fsp.writeFile(existingArchive, 'stale archive', 'utf8');
    const originalGet = https.get;
    https.get = (_url, _options, callback) => {
      const req = new EventEmitter();
      req.destroy = (error) => { if (error) req.emit('error', error); };
      // A real ClientRequest exposes setTimeout; the double has to as well or
      // the downloader's timeout handling cannot be exercised here.
      req.setTimeout = () => req;
      process.nextTick(() => {
        const res = new PassThrough();
        res.statusCode = 200;
        res.headers = { 'content-length': '11' };
        callback(res);
        res.end(Buffer.from('fresh bytes'));
      });
      return req;
    };
    try {
      await downloadFile('https://download.wayfern.com/test/wayfern.zip', existingArchive);
    } finally {
      https.get = originalGet;
    }
    assert.strictEqual(await fsp.readFile(existingArchive, 'utf8'), 'fresh bytes');
    console.log('  PASS  kernel download overwrites stale archive files');

    if (process.platform !== 'win32') {
      const link = path.join(root, 'kernels', 'chrome-for-testing', 'linked-chrome');
      await fsp.symlink(binary, link);
      assert.strictEqual(safeInstalledBinary(link, path.join(root, 'kernels')), null);
      console.log('  PASS  linked kernel binary rejected');
    }

    // Platform gate: openbrowser-148 is macOS x86_64 only
    assert.strictEqual(isOpenBrowser148SupportedHost('darwin', 'x64'), true);
    assert.strictEqual(isOpenBrowser148SupportedHost('darwin', 'x86_64'), true);
    assert.strictEqual(isOpenBrowser148SupportedHost('darwin', 'arm64'), false);
    assert.strictEqual(isOpenBrowser148SupportedHost('win32', 'x64'), false);
    assert.strictEqual(isOpenBrowser148SupportedHost('win32', 'x86_64'), false);
    assert.strictEqual(isOpenBrowser148SupportedHost('linux', 'x64'), false);
    assert.strictEqual(isMacX64Host(), process.platform === 'darwin' && process.arch === 'x64');
    console.log('  PASS  openbrowser-148 supported only on macOS x86_64');

    const windowsCandidates = systemBrowserCandidatesForPlatform('win32', {
      PROGRAMFILES: 'C:\\Program Files',
      'PROGRAMFILES(X86)': 'C:\\Program Files (x86)',
      PROGRAMW6432: 'C:\\Program Files',
      LOCALAPPDATA: 'C:\\Users\\Test\\AppData\\Local',
    });
    assert.ok(windowsCandidates.some((item) => item.name === 'Google Chrome' && item.path === 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'));
    assert.ok(windowsCandidates.some((item) => item.name === 'Google Chrome' && item.path === 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'));
    assert.ok(windowsCandidates.some((item) => item.name === 'Google Chrome' && item.path === 'C:\\Users\\Test\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe'));
    assert.ok(windowsCandidates.some((item) => item.name === 'Microsoft Edge' && item.path === 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'));
    assert.ok(windowsCandidates.some((item) => item.name === 'Microsoft Edge' && item.path === 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'));
    assert.ok(windowsCandidates.some((item) => item.name === 'Microsoft Edge' && item.path === 'C:\\Users\\Test\\AppData\\Local\\Microsoft\\Edge\\Application\\msedge.exe'));
    assert.ok(windowsCandidates.every((item) => item.name === 'Google Chrome' || item.name === 'Microsoft Edge'));
    console.log('  PASS  Windows system-browser choices include Chrome and Edge install locations');

    // Source-tree discovery: Browserapp/kernels/macos-x64 (or compat openbrowser/)
    const appRoot = path.join(__dirname, '..', '..');
    const repoKernel = findOpenBrowserKernelBinary(path.join(root, 'kernels'), [appRoot, path.join(appRoot, 'kernels')]);
    if (!isOpenBrowser148SupportedHost()) {
      assert.strictEqual(repoKernel, null);
      console.log('  PASS  non-mac-x64 host never discovers openbrowser-148');
    } else if (repoKernel) {
      assert.ok(fs.existsSync(repoKernel));
      const norm = String(repoKernel);
      assert.ok(
        norm.includes(`${path.sep}kernels${path.sep}macos-x64${path.sep}`)
        || norm.includes(`${path.sep}kernels${path.sep}openbrowser${path.sep}`),
        `unexpected kernel path: ${norm}`
      );
      console.log('  PASS  source-tree OpenBrowser 148 binary discovered');
    } else {
      console.log('  SKIP  source-tree OpenBrowser 148 not present');
    }

    // Stale meta pointing at openbrowser-148 must not win on non-mac-x64 hosts.
    if (!isOpenBrowser148SupportedHost()) {
      const fakeBin = path.join(root, 'kernels', 'openbrowser', 'fake-openbrowser');
      await fsp.mkdir(path.dirname(fakeBin), { recursive: true });
      await fsp.writeFile(fakeBin, '', 'utf8');
      await fsp.writeFile(path.join(root, 'kernels', 'kernel-meta.json'), JSON.stringify({
        binary: fakeBin,
        source: SOURCE_OPENBROWSER,
        version: '148.0.0.0',
      }), 'utf8');
      const mgr = new BrowserKernelManager(root);
      await mgr.loadMeta();
      const st = mgr.status();
      assert.notStrictEqual(st.kernel && st.kernel.source, SOURCE_OPENBROWSER);
      assert.strictEqual(st.kernel.path, binary);
      console.log('  PASS  non-mac-x64 rejects stale openbrowser-148 meta');
    }

    const app = { getPath: (name) => name === 'userData' ? root : '' };
    await fsp.writeFile(path.join(root, 'openbrowser-engine.json'), JSON.stringify({
      kernelPolicyVersion: 1,
      preferIndependentKernel: true,
      allowSystemBrowserFallback: true,
    }), 'utf8');
    const engine = new BrowserEngine(app);
    openEngines.push(engine);
    await engine.init(null);
    assert.strictEqual(engine.allowSystemBrowserFallback, false);
    assert.strictEqual(engine.browserSelection().mode, 'independent');
    const chosen = engine.chooseBrowser();
    // Prefer integrated product kernels over temporary Chrome-for-Testing fixtures.
    if (repoKernel && isOpenBrowser148SupportedHost()) {
      assert.strictEqual(chosen.path, path.resolve(repoKernel));
      assert.strictEqual(chosen.source, SOURCE_OPENBROWSER);
      console.log('  PASS  engine prefers source OpenBrowser 148 on mac x64');
    } else {
      assert.notStrictEqual(chosen.source, SOURCE_OPENBROWSER);
      const appRoot = path.join(__dirname, '..', '..');
      const integrated = findBundledWayfernKernel([appRoot, path.join(appRoot, 'kernels')]);
      const integratedStable = findBundledChromeStable([appRoot, path.join(appRoot, 'kernels')]);
      const integratedCft = findBundledChromeForTesting([appRoot, path.join(appRoot, 'kernels')]);
      if (integrated && integrated.binary && isIntegratedKernelCdpReady({ path: integrated.binary, source: SOURCE_WAYFERN })) {
        assert.strictEqual(path.resolve(chosen.path), path.resolve(integrated.binary));
        assert.strictEqual(chosen.source, SOURCE_WAYFERN);
        console.log('  PASS  engine prefers integrated independent kernel over temporary CfT');
      } else if (integratedStable && integratedStable.binary) {
        assert.strictEqual(path.resolve(chosen.path), path.resolve(integratedStable.binary));
        assert.strictEqual(chosen.source, SOURCE_CHROME_STABLE);
        console.log('  PASS  engine prefers integrated Chrome Stable over temporary CfT');
      } else if (integratedCft && integratedCft.binary) {
        assert.strictEqual(path.resolve(chosen.path), path.resolve(integratedCft.binary));
        assert.strictEqual(chosen.source, SOURCE_CFT);
        console.log('  PASS  engine prefers integrated Chrome for Testing over temporary CfT');
      } else {
        assert.strictEqual(chosen.path, binary);
        console.log('  PASS  legacy fallback policy migrates to independent-only');
      }
    }

    await engine.setKernelPolicy({ allowSystemBrowserFallback: true });
    assert.strictEqual(engine.allowSystemBrowserFallback, true);
    assert.strictEqual(engine.systemBrowserPath, null);
    const resolveInstalled = engine.kernelManager.resolveInstalled;
    engine.kernelManager.resolveInstalled = () => null;
    assert.strictEqual(engine.browserSelection().mode, 'blocked');
    const manualBrowser = path.join(root, 'manual-system-browser');
    await fsp.writeFile(manualBrowser, '', 'utf8');
    engine.systemBrowserCandidates = () => [{ name: 'Test system browser', path: manualBrowser }];
    await engine.setKernelPolicy({ systemBrowserPath: manualBrowser });
    assert.strictEqual(engine.browserSelection().mode, 'system-manual');
    assert.strictEqual(engine.browserSelection().browser.path, manualBrowser);
    engine.kernelManager.resolveInstalled = resolveInstalled;
    const reloaded = new BrowserEngine(app);
    openEngines.push(reloaded);
    await reloaded.init(null);
    assert.strictEqual(reloaded.allowSystemBrowserFallback, true);
    console.log('  PASS  system-browser fallback requires explicit manual selection');
  } finally {
    for (const eng of openEngines) {
      try { eng.sqliteStore?.close?.(); } catch (_) {}
    }
    for (let attempt = 0; ; attempt += 1) {
      try {
        await fsp.rm(root, { recursive: true, force: true });
        break;
      } catch (error) {
        const retriable = error?.code === 'EBUSY' || error?.code === 'ENOTEMPTY' || error?.code === 'EPERM';
        if (!retriable || attempt >= 4) throw error;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
