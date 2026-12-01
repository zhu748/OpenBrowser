'use strict';

const { writeFileAtomic, isVersionedArchiveUrl, buildVersionFromUrl, pinnedArchiveSha256, pinArchiveSha256, extractFeedDigest } = require('./kernel/archive-trust');

/**
 * Independent Chromium kernel manager.
 *
 * Runtime policy: prefer integrated seeds under Browserapp/kernels/ and use
 * Google's Stable channel when a download is requested.
 * Custom user-selected Chromium binaries remain allowed.
 */

const { Downloader } = require('./downloader');
const { cftPlatformKey, chromeStableBinaryRelative, chromeForTestingBinaryRelative, findExecutable, findExecutableSync, resolveWayfernBinary, wayfernSeedDirNames, findWayfernKernelBinary, findBundledWayfernKernel, findBundledChromeForTesting, findBundledChromeStable, bundledKernelVersion } = require('./kernel/discovery');
const { createKernelMetadataClient } = require('./kernel/metadata');
const {
  validateArchiveMemberName,
  assertSafeExtractedTree,
  isPathInsideRoot,
  safeInstalledBinary,
  extractZip,
  extractDeb,
  extractMsi,
  extractTarXz,
  extractTarGz,
  extractDmg,
  archiveKindFromUrl
} = require('./kernel/archive');
const { compareVersions } = require('./version-compare');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const http = require('http');
const { randomUUID } = require('node:crypto');
const { execFile, spawn } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);
const { isSystemBrowserExecutable } = require('./isolation');
const { ensureManifest, readManifest, verifyManifest, verifyManifestSeal, MANIFEST_FILENAME } = require('./asset-integrity');
const {
  assertChromeForTestingVersion,
  CHROMIUM_CATALOG_URL,
  CHROMIUM_CATALOG_MAX_BYTES,
  CHROMIUM_CATALOG_TTL_MS,
  CHROMIUM_CATALOG_MAJOR_LIMIT,
  FIREFOX_RELEASES_URL,
  FIREFOX_VERSIONS_URL,
  FIREFOX_CATALOG_TTL_MS,
  FIREFOX_LOCALE,
  chromiumUrlForVersion,
  filterChromiumCatalog,
  filterFirefoxCatalog,
  firefoxPlatformDir,
  parseSha256Sums,
  firefoxArtifactFor,
  firefoxCdnUrl,
  firefoxSumsUrl,
  firefoxBinaryRelative,
  compareKernelVersions,
} = require('./kernel-versions');

/** Optional remote kernel feed URL (unused when integrated seeds are present). */
const WAYFERN_META = 'https://donutbrowser.com/wayfern.json';
/** Google Chrome for Testing stable channel (legacy/package fallback). */
const CFT_META = 'https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json';
const CHROME_STABLE_PACKAGES = Object.freeze({
  'linux:x64': { url: 'https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb', kind: 'deb' },
  'darwin:x64': { url: 'https://dl.google.com/chrome/mac/universal/stable/GGRO/googlechrome.dmg', kind: 'dmg' },
  'darwin:arm64': { url: 'https://dl.google.com/chrome/mac/universal/stable/GGRO/googlechrome.dmg', kind: 'dmg' },
});

const SOURCE_WAYFERN = 'donut-wayfern';
const SOURCE_CFT = 'chrome-for-testing';
const SOURCE_CHROME_STABLE = 'chrome-stable';
const SOURCE_CUSTOM = 'custom';
/** Mozilla release archive (per-version Firefox kernels). */
const SOURCE_MOZILLA = 'mozilla';
const FIREFOX_ESR_VERSION = /^\d+(?:\.\d+){0,3}esr$/;
const FIREFOX_NUMERIC_VERSION = /^\d+(?:\.\d+){0,3}$/;

function isLegacyFirefoxEsrLabel(esrVersion, label) {
  return FIREFOX_ESR_VERSION.test(esrVersion) && FIREFOX_NUMERIC_VERSION.test(label)
    && compareVersions(esrVersion.slice(0, -3), label) === 0;
}

/** Bundled / userData OpenBrowser 148 independent kernel. Default on macOS x64. */
const { SOURCE_OPENBROWSER, OPENBROWSER_KERNEL_VERSION } = require('./versions');
const WAYFERN_ACCEPT_TERMS_ARG = '--accept-terms-and-conditions';
const MAX_META_BYTES = 2 * 1024 * 1024;
const MAX_KERNEL_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_REDIRECTS = 6;
// A full browser tree is a few thousand files; the cap only guards against a
// pathological tree, and a truncated listing still cannot hide a missing file.
const MAX_INTEGRITY_ENTRIES = 60000;
const KERNEL_HOSTS = new Set([
  'donutbrowser.com',
  'download.wayfern.com',
  'googlechromelabs.github.io',
  'storage.googleapis.com',
  'dl.google.com',
  // Firefox kernels: release metadata and the CDN that serves archives + SHA256SUMS.
  'product-details.mozilla.org',
  'download-installer.cdn.mozilla.net',
]);
const acceptedWayfernTerms = new Set();

function trustedKernelUrl(value) {
  const parsed = new URL(value);
  if (parsed.protocol !== 'https:' || !KERNEL_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`Untrusted kernel download URL: ${parsed.origin}`);
  }
  return parsed;
}

const { fetchJson, fetchText } = createKernelMetadataClient({
  validateUrl: trustedKernelUrl, maxRedirects: MAX_REDIRECTS, maxBytes: MAX_META_BYTES,
});

function donutPlatformKey() {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  if (process.platform === 'darwin') return `macos-${arch}`;
  if (process.platform === 'win32') return `windows-${arch}`;
  return `linux-${arch}`;
}

function chromeStablePackage() {
  return CHROME_STABLE_PACKAGES[`${process.platform}:${process.arch}`] || null;
}

/** Relative path of the OpenBrowser 148 launcher (shell wrapper → OpenBrowser.bin). */
function openBrowserKernelBinaryRelative() {
  // Flat integrated layout: Browserapp/kernels/macos-x64/...
  // Compat: kernels/openbrowser -> macos-x64 symlink still works via candidates.
  return path.join(
    'macos-x64',
    'chrome_148',
    'openbrowser_148',
    'OpenBrowser.app',
    'Contents',
    'MacOS',
    'OpenBrowser'
  );
}

function isMacX64Host() {
  return process.platform === 'darwin' && process.arch === 'x64';
}

/**
 * openbrowser-148 is a macOS Intel (x86_64) kernel only.
 * Never package it for other platforms; never auto-select it at runtime elsewhere.
 * @param {string} [platform=process.platform]
 * @param {string} [arch=process.arch] node arch (x64/arm64) or package arch (x86_64/arm64)
 */
function isOpenBrowser148SupportedHost(platform = process.platform, arch = process.arch) {
  const p = String(platform || '').toLowerCase();
  const a = String(arch || '').toLowerCase();
  const isX64 = a === 'x64' || a === 'x86_64' || a === 'amd64';
  return p === 'darwin' && isX64;
}

/**
 * Locate OpenBrowser 148 kernel under kernelsRoot or optional resource roots.
 * Preferred layout: kernels/macos-x64/chrome_148/openbrowser_148/OpenBrowser.app/Contents/MacOS/OpenBrowser
 * Compat layout:   kernels/openbrowser/... (symlink or legacy tree)
 * Returns null on non-macOS-x64 hosts so a stray kernels tree cannot be selected.
 */
function findOpenBrowserKernelBinary(kernelsRoot, extraRoots = []) {
  if (!isOpenBrowser148SupportedHost()) return null;
  const rel = openBrowserKernelBinaryRelative();
  const legacyRel = path.join(
    'openbrowser',
    'chrome_148',
    'openbrowser_148',
    'OpenBrowser.app',
    'Contents',
    'MacOS',
    'OpenBrowser'
  );
  const roots = [];
  const push = (r) => {
    if (!r) return;
    const s = String(r).trim();
    if (s && !roots.includes(s)) roots.push(s);
  };
  push(kernelsRoot);
  for (const r of extraRoots || []) push(r);
  try {
    push(process.env.OPENBROWSER_KERNEL_ROOT);
  } catch (_) {}

  const candidates = [];
  for (const root of roots) {
    // root is .../kernels → flat seed
    candidates.push(path.join(root, rel));
    // legacy kernels/openbrowser/...
    candidates.push(path.join(root, legacyRel));
    // root is the seed dir itself (macos-x64 or openbrowser)
    candidates.push(path.join(root, 'chrome_148', 'openbrowser_148', 'OpenBrowser.app', 'Contents', 'MacOS', 'OpenBrowser'));
    // root is app/source dir
    candidates.push(path.join(root, 'kernels', rel));
    candidates.push(path.join(root, 'kernels', legacyRel));
    // process.resourcesPath / resources/app
    candidates.push(path.join(root, 'app', 'kernels', rel));
    candidates.push(path.join(root, 'app', 'kernels', legacyRel));
  }
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return path.resolve(candidate);
    } catch (_) {}
  }
  return null;
}

function kernelDisplayName(source) {
  if (source === SOURCE_OPENBROWSER) return 'OpenBrowser 148';
  if (source === SOURCE_WAYFERN) return '独立内核';
  if (source === SOURCE_CHROME_STABLE) return 'Google Chrome Stable';
  if (source === SOURCE_CUSTOM) return 'Custom Chromium';
  if (source === SOURCE_CFT) return 'Chrome for Testing';
  if (source === SOURCE_MOZILLA) return 'Firefox';
  return 'Independent Chromium';
}

// resolveInstalled() 的每个候选分支返回同一形状；集中在这一处构造，
// 分支里只保留优先级注释与信任校验。extra 可覆盖默认 name（如 pin 分支
// 用已安装列表里的名称）并附加 engine 字段。
function kernelCandidate(source, candidatePath, version, extra = {}) {
  return { name: kernelDisplayName(source), path: candidatePath, version, independent: true, source, ...extra };
}

function isWayfernKernel(candidate = {}, versionOutput = '') {
  const source = String(candidate.source || '').toLowerCase();
  const binaryPath = String(candidate.path || candidate.binary || candidate || '').toLowerCase().replace(/\\/g, '/');
  const version = String(versionOutput || candidate.versionOutput || '').toLowerCase();
  return source === SOURCE_WAYFERN
    || /(?:^|\/)wayfern(?:\/|$)/.test(binaryPath)
    // Flat integrated seeds (no "wayfern" segment in path)
    || /(?:^|\/)kernels\/(?:windows-x64|macos-arm64)(?:\/|$)/.test(binaryPath)
    || /(?:^|\/)(?:windows-x64|macos-arm64)\/(?:chrome\.exe|wayfern(?:\.exe)?|chromium(?:\.exe)?)$/.test(binaryPath)
    || /\bwayfern\b/.test(version);
}

/**
 * Locate companion library that hosts CDP session policy for integrated kernels.
 * Windows: chrome.dll next to chrome.exe
 * macOS arm64: Wayfern Framework inside .app
 */
function companionLibraryForKernelBinary(binaryPath = '') {
  const binary = path.resolve(String(binaryPath || ''));
  if (!binary || !fs.existsSync(binary)) return null;
  const dir = path.dirname(binary);
  const base = path.basename(binary).toLowerCase();
  if (process.platform === 'win32' || /\.exe$/i.test(binary)) {
    const dll = path.join(dir, 'chrome.dll');
    return fs.existsSync(dll) ? dll : null;
  }
  // .../Wayfern.app/Contents/MacOS/Wayfern → Frameworks/.../Wayfern Framework
  if (/\/Contents\/MacOS\//i.test(binary.replace(/\\/g, '/'))) {
    const contents = path.resolve(dir, '..');
    const versions = path.join(contents, 'Frameworks', 'Wayfern Framework.framework', 'Versions');
    if (fs.existsSync(versions)) {
      let ver = 'Current';
      try {
        const names = fs.readdirSync(versions).filter((n) => n !== 'Current');
        if (names.length) ver = names.sort().reverse()[0];
      } catch (_) {}
      const fw = path.join(versions, ver, 'Wayfern Framework');
      if (fs.existsSync(fw)) return fw;
      const cur = path.join(versions, 'Current', 'Wayfern Framework');
      if (fs.existsSync(cur)) return cur;
    }
  }
  // binary is already the framework dylib
  if (/Wayfern Framework$/i.test(base) || /Chromium Framework$/i.test(base)) return binary;
  return null;
}

/** Byte markers that must be present for local CDP session policy on integrated kernels. */
const INTEGRATED_KERNEL_CDP_MARKERS = Object.freeze({
  // chrome.dll 149.0.7827.114 (windows-x64 seed)
  'win-chrome-dll-149': [
    { fo: 0x37e6551, bytes: Buffer.from('909090909090', 'hex') },
    { fo: 0x41fddd0, bytes: Buffer.from('b001c3', 'hex') },
  ],
  // Wayfern Framework 149.0.7827.114 (macos-arm64 seed)
  'mac-framework-149': [
    { fo: 0x2d0c2d4, bytes: Buffer.from('1f2003d5', 'hex') },
    { fo: 0x3504df8, bytes: Buffer.from('20008052c0035fd6', 'hex') },
  ],
});

function readFileSlice(filePath, offset, length) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(length);
    const n = fs.readSync(fd, buf, 0, length, offset);
    return n === length ? buf : null;
  } finally {
    try { fs.closeSync(fd); } catch (_) {}
  }
}

function markersMatch(filePath, markers) {
  if (!filePath || !fs.existsSync(filePath) || !Array.isArray(markers) || !markers.length) return false;
  try {
    const st = fs.statSync(filePath);
    for (const m of markers) {
      const fo = Number(m.fo);
      const expect = Buffer.isBuffer(m.bytes) ? m.bytes : Buffer.from(String(m.bytes || ''), 'hex');
      if (!Number.isFinite(fo) || fo < 0 || !expect.length) return false;
      if (st.size < fo + expect.length) return false;
      const got = readFileSlice(filePath, fo, expect.length);
      if (!got || !got.equals(expect)) return false;
    }
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * True when the integrated kernel binary is ready for local CDP / RPA.
 * openbrowser-148 and custom Chromium are treated as ready (no companion markers).
 * Windows/macOS-arm integrated seeds require companion library markers.
 */
function isIntegratedKernelCdpReady(candidate = {}) {
  const binary = String(candidate.path || candidate.binary || candidate || '').trim();
  if (!binary || !fs.existsSync(binary)) return false;
  const source = String(candidate.source || '').toLowerCase();
  if (source === SOURCE_OPENBROWSER || source === SOURCE_CUSTOM || source === SOURCE_CFT || source === SOURCE_CHROME_STABLE) return true;
  if (isOpenBrowser148SupportedHost() && /openbrowser_148|kernels[/\\](macos-x64|openbrowser)[/\\]/i.test(binary)) {
    return true;
  }
  if (!isWayfernKernel({ path: binary, source })) {
    // Unknown independent Chromium — allow (custom-like)
    return true;
  }
  const lib = companionLibraryForKernelBinary(binary);
  if (!lib) return false;
  const lower = lib.toLowerCase().replace(/\\/g, '/');
  if (lower.endsWith('chrome.dll')) {
    return markersMatch(lib, INTEGRATED_KERNEL_CDP_MARKERS['win-chrome-dll-149']);
  }
  if (/wayfern framework$|chromium framework$/i.test(path.basename(lib))) {
    return markersMatch(lib, INTEGRATED_KERNEL_CDP_MARKERS['mac-framework-149']);
  }
  return false;
}

function termsAcceptanceArgsForKernel(candidate = {}, versionOutput = '') {
  return isWayfernKernel(candidate, versionOutput) ? [WAYFERN_ACCEPT_TERMS_ARG] : [];
}

function wayfernLicenseAcceptedPath() {
  if (process.platform === 'win32') {
    const base = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(base, 'Wayfern', 'license-accepted');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Wayfern', 'license-accepted');
  }
  return path.join(os.homedir(), '.config', 'Wayfern', 'license-accepted');
}

function wayfernTermsAlreadyAccepted() {
  try {
    return fs.existsSync(wayfernLicenseAcceptedPath());
  } catch (_) {
    return false;
  }
}

function looksLikeTermsAcceptedOutput(text = '') {
  return /Terms and Conditions accepted|License recorded|You can now run Wayfern normally/i.test(String(text || ''));
}

async function ensureKernelReadyForLaunch(candidate = {}, versionOutput = '') {
  const binary = String(candidate.path || candidate.binary || candidate || '').trim();
  if (!binary) throw new Error('内核不可用：缺少内核路径');

  // Integrated Windows/mac-arm seeds must be CDP-ready before spawn (RPA / Local API).
  if (isWayfernKernel({ ...candidate, path: binary }, versionOutput)
    && !isIntegratedKernelCdpReady({ ...candidate, path: binary })) {
    throw new Error(
      '独立内核未就绪（CDP 会话策略不匹配）。请使用安装包内 kernels/windows-x64 或 kernels/macos-arm64 的完整内核，'
      + '并删除 userData 下过期的 kernels 副本后重试。'
      + ` binary=${binary}`
    );
  }

  const args = termsAcceptanceArgsForKernel(candidate, versionOutput);
  if (!args.length) return false;

  const cacheKey = [path.resolve(binary), process.env.APPDATA || process.env.HOME || ''].join('\0');
  if (acceptedWayfernTerms.has(cacheKey) || wayfernTermsAlreadyAccepted()) {
    acceptedWayfernTerms.add(cacheKey);
    return true;
  }

  try {
    // One-shot accept process: it is expected to exit after writing license-accepted.
    // Do NOT pass this flag to the long-lived browser spawn.
    const {  } = await execFileAsync(binary, args, {
      timeout: 20000,
      windowsHide: true,
      maxBuffer: 256 * 1024,
    });
    acceptedWayfernTerms.add(cacheKey);
    return true;
  } catch (error) {
    const output = [error.stdout, error.stderr, error.message]
      .map((value) => String(value || '').trim())
      .filter(Boolean)
      .join(' | ');
    // Some builds exit non-zero after successfully recording the license.
    if (looksLikeTermsAcceptedOutput(output) || wayfernTermsAlreadyAccepted()) {
      acceptedWayfernTerms.add(cacheKey);
      return true;
    }
    throw new Error('内核条款初始化失败：' + (output || 'accept-terms command failed'));
  }
}

/**
 * Fetch a kernel archive.
 *
 * Behaviour that matters for a payload this size, and that a bare
 * `https.get` does not give:
 *   - the transfer resumes from a leftover partial file when the server
 *     supports range requests, so a dropped connection does not restart a
 *     multi-hundred-megabyte download;
 *   - the archive lands in a sibling partial file and is only moved into place
 *     once it is complete, so an interrupted run never leaves a truncated file
 *     where the extractor expects a whole one;
 *   - a response that announces more bytes than it delivers is rejected as
 *     truncated, and a supplied SHA-256/MD5 digest is enforced before the file
 *     is promoted (fail closed);
 *   - the byte ceiling is enforced on the announced length *and* while the
 *     body streams, because a chunked response announces nothing;
 *   - `trustedKernelUrl` vets every hop, not just the first, so a redirect
 *     cannot move the transfer off the allowed hosts.
 *
 * @param {{expectedSha256?:string, expectedMd5?:string}} [options] Digests to
 *   enforce; the SHA-256 of the transfer is always computed and returned so the
 *   caller can pin it for later downloads.
 * @returns {Promise<{path:string, bytes:number, sha256:string|null}>}
 */
function downloadFile(url, dest, onProgress, options = {}) {
  const downloader = new Downloader(url, {
    destPath: dest,
    resume: true,
    retries: 2,
    timeoutMs: 60000,
    headers: { 'User-Agent': 'OpenBrowser/1.0 (kernel)' },
    maxBytes: MAX_KERNEL_BYTES,
    validateUrl: (target) => { trustedKernelUrl(target); },
    expectedSha256: options.expectedSha256 || '',
    expectedMd5: options.expectedMd5 || '',
    computeSha256: true,
    environmentProxy: true,
  });

  if (typeof options.register === 'function') options.register(downloader);

  if (typeof onProgress === 'function') {
    downloader.on('progress', ({ received, total, speed }) => {
      if (!total) return;
      onProgress({ received, total, percent: Math.floor((received / total) * 100), speed });
    });
  }

  return downloader.start().then((result) => ({
    path: result.path,
    bytes: result.bytes,
    sha256: result.sha256 || null,
  }));
}

function requestJson(url, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
        try { resolve(JSON.parse(body)); } catch (error) { reject(error); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('CDP probe timed out')));
    req.on('error', reject);
  });
}

async function waitForDevToolsPort(root, child, state, timeout = 12000) {
  const file = path.join(root, 'DevToolsActivePort');
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (state.spawnError) throw state.spawnError;
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error('浏览器在提供 CDP 调试端口之前退出');
    }
    try {
      const value = await fsp.readFile(file, 'utf8');
      const port = Number(value.split(/\r?\n/)[0]);
      if (Number.isInteger(port) && port > 0) return port;
    } catch (_) {}
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error('浏览器未在限定时间内提供 CDP 调试端口');
}

function startupOutput(child) {
  return [child?._startupStdout, child?._startupStderr]
    .map((value) => String(value || '').trim())
    .filter(Boolean)
    .join(' | ');
}

async function stopProbeProcess(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  // POSIX: the probe spawns detached in its own process group; killing only
  // the direct child orphaned renderer/gpu children, which kept the probe
  // user-data dir busy and made the trailing fsp.rm(probeRoot, {force:true})
  // silently fail. Negative-pid signals reach the whole group; ESRCH just
  // means it is already gone. Windows keeps the direct-child kill (this file
  // has no Windows process-tree helper and job objects are out of scope).
  if (process.platform !== 'win32') {
    try { process.kill(-child.pid, 'SIGTERM'); } catch (_) { try { child.kill('SIGTERM'); } catch (_) {} }
  } else {
    child.kill('SIGTERM');
  }
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 3000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
  if (child.exitCode === null && child.signalCode === null) {
    if (process.platform !== 'win32') {
      try { process.kill(-child.pid, 'SIGKILL'); } catch (_) { try { child.kill('SIGKILL'); } catch (_) {} }
    } else {
      child.kill('SIGKILL');
    }
  }
}

class BrowserKernelManager {
  constructor(userDataPath, options = {}) {
    this.userData = userDataPath;
    this.kernelsRoot = path.join(userDataPath, 'kernels');
    this.metaFile = path.join(this.kernelsRoot, 'kernel-meta.json');
    this.onProgress = options.onProgress || (() => {});
    this.isKernelTreeInUse = options.isKernelTreeInUse || (() => false);
    this.installPromise = null;
    // Single-flight guards for per-version installs. The integrated installer
    // already had this shape (this.installPromise); the per-version methods
    // lacked it, so two concurrent installs of the same version wrote the same
    // archive/partial file and raced on the same install tree.
    this.versionInstalls = new Map();
    this.catalogRequests = new Map();
    // Result of the most recent install-tree check; surfaced through status().
    this.integritySummary = null;
    // Process-local cache for listInstalledKernels(). Keyed on the mtimeMs of
    // the two version roots and kernelsRoot itself: installing/removing a
    // per-version tree rewrites the parent directory entry, which busts the
    // cache; an unchanged tree reuses the last scan instead of walking every
    // kernel.json + binary again on each status()/resolveInstalled() call.
    this.installedListCache = null;
    // Optional extra roots (e.g. process.resourcesPath) for bundled mac x64 kernel seed
    this.resourceRoots = Array.isArray(options.resourceRoots)
      ? options.resourceRoots.filter(Boolean)
      : (options.resourceRoot ? [options.resourceRoot] : []);
    this.activeDownloads = new Set();
    this.meta = {
      version: null,
      platform: donutPlatformKey(),
      binary: null,
      updatedAt: null,
      source: null,
      remoteVersion: null,
      downloadUrl: null,
      autoUpdateKernel: true,
    };
  }

  async loadMeta() {
    try {
      this.meta = { ...this.meta, ...JSON.parse(await fsp.readFile(this.metaFile, 'utf8')) };
    } catch (error) {
      // A missing file is the normal first run; anything else means the pin
      // or install root recorded in it may be silently lost.
      if (error.code !== 'ENOENT') {
        console.warn('[kernel] kernel-meta.json unreadable, continuing with defaults:', error.message);
      }
    }
    // The integrated metadata belongs to Chromium. Firefox pins have their
    // own record and must not replace the path to an existing Chromium kernel.
    const installed = this.resolveInstalled({ includeFirefoxPin: false });
    if (installed && (this.meta.binary !== installed.path || this.meta.source !== installed.source)) {
      this.meta.binary = installed.path;
      this.meta.source = installed.source;
      if (installed.version) this.meta.version = installed.version;
      this.meta.updatedAt = new Date().toISOString();
      await this.saveMeta();
    }
    return this.meta;
  }

  async saveMeta() {
    await writeFileAtomic(this.metaFile, JSON.stringify(this.meta, null, 2));
  }

  /**
   * Resolve the tree the integrity record covers.
   *
   * Only a tree this manager installed is covered, and only when it still sits
   * inside the data root: an arbitrary path carried in the metadata must never
   * make the manager describe somebody else's directory.
   */
  kernelIntegrityRoot() {
    const recorded = String(this.meta.installRoot || '');
    if (!recorded) return null;
    const root = path.resolve(recorded);
    const base = path.resolve(this.kernelsRoot);
    const inside = root === base || root.startsWith(base + path.sep);
    if (!inside || root === base) return null;
    return root;
  }

  /**
   * Write the integrity manifest for a tree WITHOUT pointing the active-kernel
   * record at it. Used by per-version installs that stay dormant until pinned.
   */
  async baselineTree(target) {
    const resolved = path.resolve(String(target || ''));
    const base = path.resolve(this.kernelsRoot);
    if (!resolved || (resolved !== base && !resolved.startsWith(base + path.sep))) {
      return { status: 'skipped', reason: 'outside-data-root' };
    }
    try {
      const result = await ensureManifest(resolved, {
        exclude: [MANIFEST_FILENAME],
        maxEntries: MAX_INTEGRITY_ENTRIES,
        checkMtime: false,
      });
      let files = result.report?.checked ?? null;
      if (files === null) {
        try {
          const recorded = await readManifest(resolved);
          files = Array.isArray(recorded?.files) ? recorded.files.length : null;
        } catch (_) { files = null; }
      }
      return { status: result.status === 'created' ? 'baselined' : result.status, files };
    } catch (error) {
      return { status: 'skipped', reason: String(error?.message || error) };
    }
  }

  /** Point the active-kernel integrity record at an installed tree. */
  async pointIntegrityAt(root) {
    const target = path.resolve(String(root || ''));
    const base = path.resolve(this.kernelsRoot);
    if (!target.startsWith(base + path.sep) || target === base) return false;
    this.meta.installRoot = target;
    await this.saveMeta();
    return true;
  }

  /**
   * Record the freshly installed tree so a later run can tell whether files
   * disappeared or were truncated.
   *
   * Sizes are compared rather than timestamps: the tree may legitimately be
   * copied into place by an installer, which rewrites every mtime.
   * Bookkeeping must never fail an install, so every error is swallowed.
   */
  async recordInstallBaseline(root) {
    const target = path.resolve(String(root || ''));
    const base = path.resolve(this.kernelsRoot);
    if (!target || (target !== base && !target.startsWith(base + path.sep))) {
      this.integritySummary = { status: 'skipped', reason: 'outside-data-root', checkedAt: new Date().toISOString() };
      return this.integritySummary;
    }
    const summary = await this.baselineTree(target);
    this.integritySummary = { ...summary, checkedAt: new Date().toISOString() };
    await this.pointIntegrityAt(target);
    return this.integritySummary;
  }

  /**
   * Compare the installed tree against its recorded baseline.
   *
   * Reports a truncated or removed file as a warning instead of letting the
   * launch fail later with a message that says nothing about the cause.
   */
  async checkInstalledKernelIntegrity() {
    const root = this.kernelIntegrityRoot();
    const checkedAt = new Date().toISOString();
    if (!root) {
      this.integritySummary = { status: 'unbaselined', checkedAt };
      return this.integritySummary;
    }
    let manifest = null;
    try {
      manifest = await readManifest(root);
    } catch (_) {
      manifest = null;
    }
    if (!manifest) {
      this.integritySummary = { status: 'unbaselined', root, checkedAt };
      return this.integritySummary;
    }
    // Seal gate: the manifest sits beside the files it describes, so it must
    // carry a valid HMAC to be trusted at all. An invalid seal means someone
    // rewrote it without the machine-derived key — treat as tampered, never
    // silently rebuild. Legacy (unsealed) manifests keep the stat-only rules;
    // recordInstallBaseline upgrades them to the sealed+hashed form.
    const seal = verifyManifestSeal(manifest, root);
    if (seal === 'invalid') {
      this.integritySummary = {
        status: 'mismatch',
        reason: 'manifest-seal-invalid',
        root,
        checkedAt,
      };
      this.onProgress({
        phase: 'integrity',
        code: 'KERNEL_INTEGRITY_MANIFEST_TAMPERED',
        level: 'warning',
        message: '内核完整性清单校验失败：清单被重写且无法重新封签，内核文件可能被篡改。建议重新安装内核。',
      });
      return this.integritySummary;
    }
    let report;
    try {
      report = await verifyManifest(root, manifest, { checkMtime: false, maxEntries: MAX_INTEGRITY_ENTRIES });
    } catch (error) {
      this.integritySummary = { status: 'error', reason: String(error?.message || error), root, checkedAt };
      return this.integritySummary;
    }
    this.integritySummary = {
      status: report.ok ? 'ok' : 'mismatch',
      root,
      checked: report.checked,
      missing: report.missing.length,
      changed: report.changed.length,
      missingPaths: report.missing.slice(0, 5),
      changedPaths: report.changed.slice(0, 5),
      hashed: report.hashed || 0,
      sealed: seal === 'valid',
      checkedAt,
    };
    if (!report.ok) {
      this.onProgress({
        phase: 'integrity',
        code: 'KERNEL_INTEGRITY_MISMATCH',
        level: 'warning',
        message: `内核文件与安装记录不一致：缺失 ${report.missing.length} 个、被改动 ${report.changed.length} 个文件。建议重新安装内核。`,
        missing: this.integritySummary.missingPaths,
        changed: this.integritySummary.changedPaths,
      });
    }
    return this.integritySummary;
  }

  resolveInstalled({ includeFirefoxPin = true } = {}) {
    // 1) Explicit user pin (kernel panel "设为默认") — highest priority, and the
    //    only branch that may return a Firefox kernel as the global default.
    if (this.meta.pin?.path && (includeFirefoxPin || this.meta.pin.engine !== 'firefox')) {
      const pin = this.meta.pin;
      const list = this.listInstalledKernels();
      const firefoxRoot = path.join(this.kernelsRoot, 'firefox');
      const firefoxFolder = pin.engine === 'firefox' && isPathInsideRoot(pin.path, firefoxRoot)
        ? path.relative(firefoxRoot, pin.path).split(path.sep)[0] : '';
      // Older pins could save a plain reported version for an ESR download.
      // Anchor migration to the persisted archive path even if it was removed;
      // the same-numbered normal release must not take over an old ESR pin.
      const wanted = isLegacyFirefoxEsrLabel(firefoxFolder, pin.version) ? firefoxFolder : pin.version;
      const trustedPin = safeInstalledBinary(pin.path, this.kernelsRoot);
      const recordedFirefox = trustedPin && pin.engine === 'firefox'
        ? list.find((k) => k.engine === 'firefox' && (process.platform === 'win32'
          ? k.path.toLowerCase() === trustedPin.toLowerCase() : k.path === trustedPin)) : null;
      const fresh = recordedFirefox?.version === wanted ? recordedFirefox
        : list.find((k) => k.engine === pin.engine && k.version === wanted);
      const trusted = fresh?.path || (recordedFirefox || FIREFOX_ESR_VERSION.test(firefoxFolder) ? null : trustedPin);
      if (trusted && fs.existsSync(trusted)) {
        const version = fresh?.version || wanted;
        return kernelCandidate(pin.source || (pin.engine === 'firefox' ? SOURCE_MOZILLA : SOURCE_CFT), trusted, version, {
          name: fresh ? fresh.name : (pin.engine === 'firefox' ? `Firefox ${version}` : `Chrome for Testing ${version}`),
          engine: pin.engine,
          ...(fresh?.reportedVersion ? { reportedVersion: fresh.reportedVersion } : {}),
        });
      }
    }

    // 2) A user-requested Stable download overrides legacy kernels bundled by an
    // older package. Otherwise the old CFT resource would win forever.
    if (this.meta.source === SOURCE_CHROME_STABLE && this.meta.binary) {
      const stable = safeInstalledBinary(this.meta.binary, this.kernelsRoot);
      if (stable) return kernelCandidate(SOURCE_CHROME_STABLE, stable, this.meta.version || 'stable');
    }

    // macOS x64 default only: OpenBrowser 148 under kernels/macos-x64/ (wrapper binary).
    // Other hosts must never auto-select this kernel even if a stray tree exists.
    if (isOpenBrowser148SupportedHost()) {
      const openBrowserBin = findOpenBrowserKernelBinary(this.kernelsRoot, this.resourceRoots);
      const trustedOb = openBrowserBin ? this.safeCustomBinary(openBrowserBin) : null;
      if (trustedOb) return kernelCandidate(SOURCE_OPENBROWSER, trustedOb, this.meta.version || OPENBROWSER_KERNEL_VERSION);
    }

    // Prefer install-tree / resource integrated seeds that are CDP-ready.
    // Stale userData kernels (unpatched companion libs) must not win over the package seed.
    const bundled = findBundledWayfernKernel(this.resourceRoots);
    if (bundled) {
      const trustedBundled = safeInstalledBinary(bundled.binary, bundled.root);
      if (trustedBundled && isIntegratedKernelCdpReady({ path: trustedBundled, source: SOURCE_WAYFERN })) {
        return kernelCandidate(SOURCE_WAYFERN, trustedBundled, bundledKernelVersion(bundled.root));
      }
    }

    const bundledStable = findBundledChromeStable(this.resourceRoots);
    if (bundledStable) {
      return kernelCandidate(SOURCE_CHROME_STABLE, bundledStable.binary, this.meta.version || bundledKernelVersion(bundledStable.root));
    }

    // Chrome for Testing is the integrated Ubuntu x86_64 kernel. Search
    // resource roots so a portable package works without copying a kernel to
    // userData first.
    const bundledCft = findBundledChromeForTesting(this.resourceRoots);
    if (bundledCft) {
      return kernelCandidate(SOURCE_CFT, bundledCft.binary, bundledKernelVersion(bundledCft.root));
    }

    if (this.meta.source !== SOURCE_MOZILLA && this.meta.binary && fs.existsSync(this.meta.binary)) {
      const src = this.meta.source || SOURCE_WAYFERN;
      // Refuse stale openbrowser-148 meta on non-mac-x64 hosts.
      if (!(src === SOURCE_OPENBROWSER && !isOpenBrowser148SupportedHost())) {
        const trusted = (src === SOURCE_CUSTOM || src === SOURCE_OPENBROWSER)
          ? this.safeCustomBinary(this.meta.binary)
          : safeInstalledBinary(this.meta.binary, this.kernelsRoot);
        if (trusted) {
          // Skip userData / meta binaries that fail CDP readiness when a better seed exists.
          const ready = isIntegratedKernelCdpReady({ path: trusted, source: src });
          if (ready || src === SOURCE_CUSTOM || src === SOURCE_CFT || src === SOURCE_CHROME_STABLE || src === SOURCE_OPENBROWSER) {
            return kernelCandidate(src, trusted, this.meta.version || 'unknown');
          }
        }
      }
    }

    // Fall back to bundled even if marker check failed (still better than nothing; launch will re-check).
    if (bundled) {
      const trustedBundled = safeInstalledBinary(bundled.binary, bundled.root);
      if (trustedBundled) {
        return kernelCandidate(SOURCE_WAYFERN, trustedBundled, bundledKernelVersion(bundled.root));
      }
    }

    // Scan integrated seeds under userData/kernels/{platform} (+ legacy compat paths)
    try {
      let found = null;
      let foundRoot = null;
      for (const seed of wayfernSeedDirNames()) {
        const seedRoot = path.join(this.kernelsRoot, seed);
        found = findWayfernKernelBinary(seedRoot);
        if (found) { foundRoot = seedRoot; break; }
        const compat = path.join(this.kernelsRoot, 'wayfern', seed);
        found = findWayfernKernelBinary(compat);
        if (found) { foundRoot = compat; break; }
      }
      if (!found) {
        const wayfernDir = path.join(this.kernelsRoot, 'wayfern');
        found = findWayfernKernelBinary(wayfernDir);
        if (found) foundRoot = wayfernDir;
      }
      const trusted = safeInstalledBinary(found, foundRoot || this.kernelsRoot);
      if (trusted && isIntegratedKernelCdpReady({ path: trusted, source: SOURCE_WAYFERN })) {
        return kernelCandidate(SOURCE_WAYFERN, trusted, this.meta.version || bundledKernelVersion(foundRoot || this.kernelsRoot));
      }
    } catch (_) {}

    const localStable = findBundledChromeStable([this.userData, this.kernelsRoot]);
    if (localStable) {
      const version = this.meta.source === SOURCE_CHROME_STABLE && this.meta.version;
      return kernelCandidate(SOURCE_CHROME_STABLE, localStable.binary, version || bundledKernelVersion(localStable.root));
    }

    // User-data Chrome for Testing path (legacy and explicit local installs).
    const localCft = findBundledChromeForTesting([this.userData, this.kernelsRoot]);
    if (localCft) {
      return kernelCandidate(SOURCE_CFT, localCft.binary, this.meta.version || bundledKernelVersion(localCft.root));
    }

    const trustedCustom = this.safeCustomBinary(path.join(this.kernelsRoot, 'custom', 'chrome'));
    if (trustedCustom) return kernelCandidate(SOURCE_CUSTOM, trustedCustom, this.meta.version || 'custom');
    return null;
  }

  safeCustomBinary(candidate) {
    const resolved = path.resolve(String(candidate || ''));
    try {
      const stat = fs.lstatSync(resolved);
      if (stat.isSymbolicLink() || !stat.isFile() || isSystemBrowserExecutable(resolved)) return null;
      const real = fs.realpathSync.native(resolved);
      return isSystemBrowserExecutable(real) ? null : resolved;
    } catch (_) {
      return null;
    }
  }

  status() {
    const installed = this.resolveInstalled();
    const activeDownload = this.activeDownload;
    // Channel label only claims openbrowser-148 default when that kernel is present.
    const openBrowserDefault = isOpenBrowser148SupportedHost()
      && Boolean(installed && installed.source === SOURCE_OPENBROWSER);
    const wayfernIntegrated = !openBrowserDefault
      && Boolean(installed && installed.source === SOURCE_WAYFERN);
    const stableIntegrated = !openBrowserDefault
      && Boolean(installed && installed.source === SOURCE_CHROME_STABLE);
    const cftIntegrated = !openBrowserDefault
      && Boolean(installed && installed.source === SOURCE_CFT);
    const windows = process.platform === 'win32';
    const stableDownload = windows ? 'Chrome for Testing Stable' : 'Google Chrome Stable 正式包';
    const stableMetaUrl = windows ? CFT_META : chromeStablePackage()?.url || null;
    return {
      platform: donutPlatformKey(),
      cftPlatform: cftPlatformKey(),
      kernelsRoot: this.kernelsRoot,
      installed: Boolean(installed),
      kernel: installed,
      meta: this.meta,
      integrity: this.integritySummary,
      autoDownload: true,
      autoUpdateKernel: this.meta.autoUpdateKernel !== false,
      downloading: activeDownload
        ? { engine: activeDownload.engine, version: activeDownload.version, phase: activeDownload.phase }
        : null,
      channel: openBrowserDefault
        ? {
          name: 'OpenBrowser 148（macOS x86 内置）',
          metaUrl: null,
          site: null,
          engineSite: null,
        }
        : wayfernIntegrated
          ? {
            name: 'Wayfern（安装包内置）',
            metaUrl: WAYFERN_META,
            site: 'https://donutbrowser.com',
            engineSite: 'https://wayfern.com',
          }
        : stableIntegrated
          ? {
            name: 'Google Chrome Stable',
            metaUrl: chromeStablePackage()?.url || null,
            site: 'https://www.google.com/chrome/',
            engineSite: 'https://www.google.com/chrome/',
          }
          : {
            name: cftIntegrated ? 'Google Chrome for Testing' : !installed ? stableDownload : '独立内核（安装包内置）',
            metaUrl: cftIntegrated ? CFT_META : stableMetaUrl,
            site: cftIntegrated || windows ? 'https://googlechromelabs.github.io/chrome-for-testing/' : 'https://www.google.com/chrome/',
            engineSite: 'https://www.google.com/chrome/',
          },
      note: openBrowserDefault
        ? `macOS x86 优先使用内置的 OpenBrowser 148（kernels/macos-x64/）。可下载 ${stableDownload}。`
        : wayfernIntegrated
          ? `当前使用内置 Wayfern。可下载 ${stableDownload}。`
          : cftIntegrated
            ? `当前使用 Chrome for Testing。可下载 ${stableDownload}。`
            : stableIntegrated
              ? '使用 Google Chrome Stable 正式包，已解压到 OpenBrowser 独立内核目录。'
            : installed?.source === SOURCE_CUSTOM
              ? `正在使用自定义 Chromium。可下载 ${stableDownload}。`
              : `可从内核管理下载 ${stableDownload}。`,
    };
  }

  /**
   * Fetch optional remote kernel feed and resolve download for this platform.
   * @returns {{ version, url, platform, source }}
   */
  async fetchOfficialRelease() {
    this.onProgress({ phase: 'meta', message: '查询远程内核版本…' });
    let data;
    try {
      data = await fetchJson(WAYFERN_META);
    } catch (err) {
      throw new Error('无法访问远程内核源：' + (err.message || err));
    }
    const feedVersion = String(data.version || '').trim();
    if (!feedVersion) throw new Error('远程内核元数据缺少 version 字段');

    const platform = donutPlatformKey();
    const downloads = data.downloads || {};
    const url = downloads[platform] || null;

    if (url) {
      // Enforce a digest when the feed publishes one; today it does not, but
      // the moment it does every install becomes verifiable end to end.
      const digest = extractFeedDigest(data, platform);
      // The feed headline has run ahead of the shipped build before
      // (156.0.8078.81 announced vs 156.0.8078.80 in every URL). What the
      // URL serves is what gets installed, so the build parsed from the URL
      // is the version of record; the announced value stays as feedVersion.
      const buildVersion = buildVersionFromUrl(url);
      if (buildVersion && buildVersion !== feedVersion) {
        this.onProgress({
          phase: 'meta',
          message: `远程内核元数据版本 ${feedVersion} 与实际构建 ${buildVersion} 不一致，以构建号 ${buildVersion} 为准`,
        });
      }
      return {
        version: buildVersion || feedVersion,
        feedVersion,
        url,
        platform,
        source: SOURCE_WAYFERN,
        raw: data,
        ...digest,
      };
    }

    // Platform missing (e.g. macos-x64 null) → Chrome for Testing fallback
    this.onProgress({ phase: 'meta', message: `当前平台无专用内核包，回退 Chrome for Testing…` });
    const cft = await fetchJson(CFT_META);
    const stable = cft.channels?.Stable;
    if (!stable) throw new Error('无法获取 Chrome for Testing 稳定版信息');
    const cftPlat = cftPlatformKey();
    const entry = (stable.downloads?.chrome || []).find((d) => d.platform === cftPlat);
    if (!entry?.url) {
      throw new Error(
        `当前平台无可用内核：Wayfern 无 ${platform} 下载，Chrome for Testing 也无 ${cftPlat}。`
      );
    }
    return {
      version: stable.version,
      url: entry.url,
      platform: cftPlat,
      source: SOURCE_CFT,
      raw: { wayfern: data, cft: stable },
    };
  }

  /** Fetch the stable Chrome for Testing archive for the current platform. */
  async fetchChromeForTestingRelease() {
    this.onProgress({ phase: 'meta', message: '查询 Google Chrome for Testing 稳定版…' });
    let data;
    try {
      data = await fetchJson(CFT_META);
    } catch (error) {
      throw new Error('无法访问 Chrome for Testing 官方源：' + (error.message || error));
    }
    const stable = data.channels?.Stable;
    const version = String(stable?.version || '').trim();
    const platform = cftPlatformKey();
    const entry = (stable?.downloads?.chrome || []).find((item) => item.platform === platform);
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(version) || !entry?.url) {
      throw new Error(`当前平台无可用 Chrome for Testing 内核：${platform}`);
    }
    return { version, url: entry.url, platform, source: SOURCE_CFT, raw: stable };
  }

  /** Resolve the Stable channel package we can unpack into OpenBrowser. */
  async fetchChromeStableRelease() {
    // The Windows enterprise MSI wraps an installer; an administrative
    // extraction does not produce a runnable Chrome tree.
    if (process.platform === 'win32' && (process.arch === 'x64' || process.arch === 'arm64')) {
      return this.fetchChromeForTestingRelease();
    }
    const packageInfo = chromeStablePackage();
    if (!packageInfo) throw new Error(`当前平台没有可用的 Google Chrome Stable 包：${process.platform}/${process.arch}`);
    this.onProgress({ phase: 'meta', message: '准备 Google Chrome Stable 正式包…' });
    return {
      version: 'stable',
      url: packageInfo.url,
      kind: packageInfo.kind,
      platform: donutPlatformKey(),
      source: SOURCE_CHROME_STABLE,
    };
  }

  // -------------------------------------------------------------------------
  // Multi-version kernel catalogs (Chrome for Testing) and Firefox kernels.
  //
  // Per-version installs live in their own tree (kernels/chromium-versions/<v>,
  // kernels/firefox/<v>) and coexist; the active one is chosen either by an
  // explicit pin (pinKernel) or per-profile in the engine layer. Installs are
  // dormant until pinned, so they never disturb the active kernel's integrity
  // record.
  // -------------------------------------------------------------------------

  chromiumCatalogPath() { return path.join(this.kernelsRoot, 'chromium-versions.json'); }
  firefoxCatalogPath() { return path.join(this.kernelsRoot, 'firefox-versions.json'); }

  async loadCatalogCache(file, platformKey, ttlMs) {
    try {
      const raw = JSON.parse(await fsp.readFile(file, 'utf8'));
      if (!raw || typeof raw !== 'object') return null;
      if (String(raw.platform || '') !== String(platformKey)) return null;
      const fetchedAt = Date.parse(raw.fetchedAt || '');
      if (!Number.isFinite(fetchedAt) || Date.now() - fetchedAt > ttlMs) return null;
      if (!Array.isArray(raw.versions) || !raw.versions.length) return null;
      return raw;
    } catch (_) {
      return null;
    }
  }

  async saveCatalogCache(file, payload) {
    try {
      await fsp.mkdir(this.kernelsRoot, { recursive: true });
      await writeFileAtomic(file, JSON.stringify(payload, null, 2) + '\n');
    } catch (_) { /* cache write is best-effort */ }
  }

  installedVersionSet(engine) {
    return new Set(this.listInstalledKernels().filter(item => item.engine === engine).map(item => item.version));
  }

  refreshKernelCatalog(engine, fetchCatalog) {
    const existing = this.catalogRequests.get(engine);
    if (existing) return existing;
    const pending = Promise.resolve().then(fetchCatalog).finally(() => this.catalogRequests.delete(engine));
    this.catalogRequests.set(engine, pending);
    return pending;
  }

  /** One Chrome for Testing build per major for this platform (cached 24h). */
  async listChromiumVersions({ refresh = false } = {}) {
    const plat = cftPlatformKey();
    const file = this.chromiumCatalogPath();
    let payload = refresh ? null : await this.loadCatalogCache(file, plat, CHROMIUM_CATALOG_TTL_MS);
    // Older caches only contain the recent group. Refresh them from the full feed.
    if (!Array.isArray(payload?.historicalVersions)) {
      payload = await this.refreshKernelCatalog('chromium', async () => {
        const feed = await fetchJson(CHROMIUM_CATALOG_URL, 0, CHROMIUM_CATALOG_MAX_BYTES);
        const versions = filterChromiumCatalog(feed, plat, Infinity);
        if (!versions.length) throw new Error(`当前平台无可用 Chrome for Testing 版本：${plat}`);
        const fresh = {
          platform: plat,
          fetchedAt: new Date().toISOString(),
          versions: versions.slice(0, CHROMIUM_CATALOG_MAJOR_LIMIT),
          historicalVersions: versions.slice(CHROMIUM_CATALOG_MAJOR_LIMIT),
        };
        await this.saveCatalogCache(file, fresh);
        return fresh;
      });
    }
    const installed = this.installedVersionSet('chromium');
    const decorate = rows => rows.map(item => ({ ...item, installed: installed.has(item.version) }));
    return {
      ...payload,
      versions: decorate(payload.versions),
      historicalVersions: decorate(payload.historicalVersions),
    };
  }

  /** Firefox versions for this platform: newest release per major + current ESR. */
  async listFirefoxVersions({ refresh = false } = {}) {
    const plat = firefoxPlatformDir();
    if (!plat) throw new Error(`当前平台无可用 Firefox 包：${process.platform}/${process.arch}`);
    const file = this.firefoxCatalogPath();
    const cached = refresh ? null : await this.loadCatalogCache(file, plat, FIREFOX_CATALOG_TTL_MS);
    const payload = cached || await this.refreshKernelCatalog('firefox', async () => {
      const [releases, current] = await Promise.all([
        fetchJson(FIREFOX_RELEASES_URL),
        fetchJson(FIREFOX_VERSIONS_URL),
      ]);
      const versions = filterFirefoxCatalog(releases, current);
      if (!versions.length) throw new Error('Firefox 版本目录为空');
      const fresh = { platform: plat, fetchedAt: new Date().toISOString(), versions };
      await this.saveCatalogCache(file, fresh);
      return fresh;
    });
    const installed = this.installedVersionSet('firefox');
    return { ...payload, versions: payload.versions.map(item => ({ ...item, installed: installed.has(item.version) })) };
  }

  /**
   * Single-flight wrappers for per-version installs.
   *
   * Two concurrent installs of the same version would both derive the same
   * archivePath (URL/version-derived, no random component), so one Downloader
   * could truncate the partial file the other is resuming, and the failure
   * path of one call would rm the install tree the other is extracting into.
   * The second caller now joins the first in-flight promise instead.
   */
  _withVersionInstallGuard(key, run) {
    const existing = this.versionInstalls.get(key);
    if (existing) return existing;
    const created = (async () => {
      try {
        return await run();
      } finally {
        this.versionInstalls.delete(key);
      }
    })();
    this.versionInstalls.set(key, created);
    return created;
  }

  get activeDownload() {
    return [...this.activeDownloads].at(-1);
  }

  async downloadVersionedKernel({ engine, version, url, archivePath, expectedSha256, message }) {
    const active = { engine, version, phase: 'download', downloader: null };
    this.activeDownloads.add(active);
    const emit = progress => this.onProgress({ ...progress, phase: 'download', engine, version });
    try {
      return await downloadFile(url, archivePath, emit, {
        expectedSha256,
        register: downloader => {
          active.downloader = downloader;
          emit({ message, url });
        },
      });
    } finally {
      this.activeDownloads.delete(active);
    }
  }

  async stageVersionedKernel(work, engine, version, prepare) {
    const parent = path.dirname(work);
    await fsp.mkdir(parent, { recursive: true });
    const staging = await fsp.mkdtemp(path.join(parent, '.install-'));
    // The integrity manifest is sealed with the basename of its directory.
    const next = path.join(staging, path.basename(work));
    const previous = path.join(staging, 'previous');
    let preservePrevious = false;
    try {
      await fsp.mkdir(next);
      const prepared = await prepare(next);
      // A launch or pin can become active while the new tree is being validated.
      if (this.isKernelInUse(engine, version, work)) throw new Error('当前内核正在使用中，无法重新安装');
      const relativeBinary = path.relative(next, prepared.path);
      const hadPrevious = fs.existsSync(work);
      // Keep selection and the two renames in one main-process turn so a
      // profile cannot choose a kernel while its directory is between names.
      if (hadPrevious) fs.renameSync(work, previous);
      try { fs.renameSync(next, work); }
      catch (error) {
        if (hadPrevious) {
          try { fs.renameSync(previous, work); }
          catch (restoreError) {
            preservePrevious = true;
            throw new AggregateError([error, restoreError], '内核安装失败且无法恢复旧内核：' + previous);
          }
        }
        throw error;
      }
      this.installedListCache = null;
      return { ...prepared, path: path.join(work, relativeBinary) };
    } finally {
      if (!preservePrevious) await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** Download a specific Chrome for Testing version into kernels/chromium-versions/<version>. */
  installChromiumVersion(version, releaseUrl) {
    const wanted = String(version || '').trim();
    if (!/^\d+(?:\.\d+){0,3}$/.test(wanted)) throw new Error('无效的 Chromium 版本号: ' + wanted);
    return this._withVersionInstallGuard(`chromium:${wanted}`, () => this.installChromiumVersionInternal(wanted, releaseUrl));
  }

  async installChromiumVersionInternal(wanted, releaseUrl) {
    const plat = cftPlatformKey();
    await fsp.mkdir(this.kernelsRoot, { recursive: true });
    const work = path.join(this.kernelsRoot, 'chromium-versions', wanted);
    // deleteKernel refuses to remove a tree the running kernel resolves from
    // (isKernelInUse); reinstalls used to rm it anyway. Reinstalling the same
    // version under a live profile left Windows unable to delete the locked
    // exe (force:true swallowed it → corrupt mixed tree after extraction) and
    // on POSIX let running processes keep executing deleted files, diverging
    // from the kernel.json/digest baseline.
    if (this.isKernelInUse('chromium', wanted, work)) {
      throw new Error('当前内核正在使用中，无法重新安装');
    }

    // Prefer a catalog URL (known-good list); the official URL pattern is the
    // offline fallback. Both embed the version, so digest pinning applies either way.
    let url = releaseUrl || chromiumUrlForVersion(wanted, plat);
    if (!releaseUrl) {
      try {
        const { versions, historicalVersions } = await this.listChromiumVersions({ refresh: false });
        const hit = [...versions, ...historicalVersions].find((item) => item.version === wanted);
        if (hit?.url) url = hit.url;
      } catch (_) { /* offline: pattern URL still versioned + pinnable */ }
    }

    const archivePath = path.join(this.kernelsRoot, `chromium-${wanted}-${plat}.zip`);
    const pinned = await pinnedArchiveSha256(this.kernelsRoot, url);
    const download = await this.downloadVersionedKernel({
      engine: 'chromium', version: wanted, url, archivePath, expectedSha256: pinned,
      message: `下载 Chrome for Testing ${wanted}${pinned ? '（校验摘要）' : ''}…`,
    });

    const { path: binary } = await this.stageVersionedKernel(work, 'chromium', wanted, async (staged) => {
      this.onProgress({ phase: 'extract', message: `解压 Chrome for Testing ${wanted}…`, version: wanted });
      await extractZip(archivePath, staged);
      let executable = path.join(staged, chromeForTestingBinaryRelative(plat));
      if (!fs.existsSync(executable)) {
        executable = findExecutableSync(staged, process.platform === 'win32' ? ['chrome.exe', 'chrome'] : ['Google Chrome for Testing', 'chrome', 'chromium']);
      }
      executable = safeInstalledBinary(executable, staged);
      if (!executable) throw new Error('解压后未找到 Chrome for Testing 可执行文件');
      if (process.platform !== 'win32') await fsp.chmod(executable, 0o755);

      this.onProgress({ phase: 'validate', message: `验证 Chrome for Testing ${wanted} 兼容性…`, version: wanted });
      const { version: reported } = await this.probeBrowserBinary(executable, { reportProgress: false });
      assertChromeForTestingVersion(wanted, reported);
      await writeFileAtomic(path.join(staged, 'kernel.json'), JSON.stringify({
        engine: 'chromium', source: SOURCE_CFT, version: wanted, platform: plat,
        downloadUrl: url, installedAt: new Date().toISOString(),
      }, null, 2) + '\n');
      await this.baselineTree(staged);
      return { path: executable };
    });
    if (isVersionedArchiveUrl(url, wanted) && download.sha256) {
      await pinArchiveSha256(this.kernelsRoot, url, download.sha256);
    }
    await fsp.rm(archivePath, { force: true }).catch(() => {});

    this.onProgress({ phase: 'done', message: `Chrome for Testing ${wanted} 已就绪`, version: wanted, binary });
    return {
      name: `Chrome for Testing ${wanted}`,
      path: binary,
      version: wanted,
      engine: 'chromium',
      independent: true,
      source: SOURCE_CFT,
    };
  }

  /** Download a Firefox release into kernels/firefox/<version> (esr suffix kept). */
  installFirefoxVersion(version) {
    const wanted = String(version || '').trim();
    if (!/^\d+(?:\.\d+){0,3}(?:esr)?$/.test(wanted)) throw new Error('无效的 Firefox 版本号: ' + wanted);
    return this._withVersionInstallGuard(`firefox:${wanted}`, () => this.installFirefoxVersionInternal(wanted));
  }

  async installFirefoxVersionInternal(wanted) {
    if (!/^\d+(?:\.\d+){0,3}(?:esr)?$/.test(wanted)) throw new Error('无效的 Firefox 版本号: ' + wanted);
    const platformDir = firefoxPlatformDir();
    if (!platformDir) throw new Error(`当前平台无可用 Firefox 包：${process.platform}/${process.arch}`);
    await fsp.mkdir(this.kernelsRoot, { recursive: true });
    // Same in-use invariant as the Chromium per-version install above.
    const work = path.join(this.kernelsRoot, 'firefox', wanted);
    if (this.isKernelInUse('firefox', wanted, work)) {
      throw new Error('当前内核正在使用中，无法重新安装');
    }

    // SHA256SUMS is the authoritative artifact list AND the digest source.
    this.onProgress({ phase: 'meta', message: `获取 Firefox ${wanted} 校验清单…`, version: wanted });
    const sumsText = await fetchText(firefoxSumsUrl(wanted), { maxBytes: 2 * 1024 * 1024 });
    const sums = parseSha256Sums(sumsText);
    if (!sums.size) throw new Error('Firefox SHA256SUMS 为空或格式无效');
    const artifact = firefoxArtifactFor(platformDir, wanted, sums, FIREFOX_LOCALE);
    if (!artifact) throw new Error(`Firefox ${wanted} 在 ${platformDir} 平台没有可用安装包`);

    const url = firefoxCdnUrl(wanted, artifact.relPath);
    const ext = artifact.kind === 'tar.xz' ? 'tar.xz' : artifact.kind === 'dmg' ? 'dmg' : artifact.kind === 'msi' ? 'msi' : 'exe';
    const archivePath = path.join(this.kernelsRoot, `firefox-${wanted}-${platformDir}.${ext}`);

    // The CDN digest is authoritative from the first download on; a prior pin
    // only matters when the feed digest is somehow missing.
    const pinned = await pinnedArchiveSha256(this.kernelsRoot, url);
    const expectedSha256 = artifact.sha256 || pinned || '';
    const download = await this.downloadVersionedKernel({
      engine: 'firefox', version: wanted, url, archivePath, expectedSha256,
      message: `下载 Firefox ${wanted}（校验摘要）…`,
    });

    const { path: binary, reportedVersion } = await this.stageVersionedKernel(work, 'firefox', wanted, async (staged) => {
      this.onProgress({ phase: 'extract', message: `解压 Firefox ${wanted}…`, version: wanted });
      if (artifact.kind === 'tar.xz') {
        await extractTarXz(archivePath, staged);
      } else if (artifact.kind === 'dmg') {
        await extractDmg(archivePath, staged);
      } else if (artifact.kind === 'msi') {
        await extractMsi(archivePath, staged);
        await this.ensureWindowsFirefoxTree(staged);
      } else {
        await this.runFirefoxSetupExe(archivePath, staged);
      }
      await assertSafeExtractedTree(staged).catch((error) => {
        throw new Error('Firefox 安装树校验失败：' + (error.message || error));
      });

      const executable = safeInstalledBinary(path.join(staged, firefoxBinaryRelative(platformDir)), staged)
        || safeInstalledBinary(findExecutableSync(staged, ['firefox.exe', 'firefox']), staged);
      if (!executable) throw new Error('解压后未找到 Firefox 可执行文件');
      if (process.platform !== 'win32') await fsp.chmod(executable, 0o755);

      this.onProgress({ phase: 'validate', message: `验证 Firefox ${wanted} 兼容性…`, version: wanted });
      const probe = await this.probeFirefoxBinary(executable);
      const reported = probe.version || null;
      // Keep the catalog identity for ESR builds whose executable omits the suffix.
      await writeFileAtomic(path.join(staged, 'kernel.json'), JSON.stringify({
        engine: 'firefox', source: SOURCE_MOZILLA, version: wanted, reportedVersion: reported,
        platform: platformDir, downloadUrl: url, installedAt: new Date().toISOString(),
      }, null, 2) + '\n');
      await this.baselineTree(staged);
      return { path: executable, reportedVersion: reported };
    });
    if (isVersionedArchiveUrl(url, wanted) && download.sha256) {
      await pinArchiveSha256(this.kernelsRoot, url, download.sha256);
    }
    await fsp.rm(archivePath, { force: true }).catch(() => {});

    this.installedListCache = null;
    this.onProgress({ phase: 'done', message: `Firefox ${wanted} 已就绪`, version: wanted, binary });
    return {
      name: `Firefox ${wanted}`,
      path: binary,
      version: wanted,
      reportedVersion,
      engine: 'firefox',
      independent: true,
      source: SOURCE_MOZILLA,
    };
  }

  /**
   * Windows: after msiexec /a, a WiX-wrapper MSI yields the embedded full
   * installer instead of a tree. Run it silently into work (/D must be the
   * last argument and unquoted, so the directory must not contain spaces).
   */
  async ensureWindowsFirefoxTree(work) {
    if (process.platform !== 'win32') return;
    const direct = path.join(work, 'firefox.exe');
    if (fs.existsSync(direct)) return;
    const setup = findExecutableSync(work, ['FullInstaller', 'Firefox Setup']);
    if (!setup) throw new Error('MSI 解包后未找到 firefox.exe，也未找到可静默执行的完整安装器');
    await this.runFirefoxSetupExe(setup, work);
    if (!fs.existsSync(direct)) throw new Error('Firefox 静默安装后仍未找到 firefox.exe');
  }

  async runFirefoxSetupExe(setupPath, work) {
    if (process.platform !== 'win32') throw new Error('Firefox 安装器仅支持 Windows');
    const target = path.resolve(String(work || ''));
    if (!target || !fs.existsSync(setupPath)) throw new Error('Firefox 安装器不存在: ' + setupPath);
    if (/\s/.test(target)) throw new Error('Windows 静默安装目录不能包含空格: ' + target);
    this.onProgress({ phase: 'extract', message: '正在静默安装 Firefox…' });
    await new Promise((resolve, reject) => {
      const child = spawn(setupPath, ['/S', `/D=${target}`], { windowsHide: true, stdio: 'ignore' });
      const timer = setTimeout(() => {
        try { child.kill(); } catch (_) {}
        reject(new Error('Firefox 静默安装超时'));
      }, 240000);
      child.once('error', (error) => { clearTimeout(timer); reject(error); });
      child.once('exit', (code) => {
        clearTimeout(timer);
        // NSIS setup may exit non-zero after a successful per-user install; verify by file.
        if (fs.existsSync(path.join(target, 'firefox.exe'))) return resolve();
        if (code === 0) return resolve();
        reject(new Error('Firefox 静默安装失败 exitCode=' + code));
      });
    });
  }

  /** application.ini fallback (Windows GUI binaries print nothing for --version). */
  readFirefoxApplicationIni(binaryPath) {
    const binary = path.resolve(String(binaryPath || ''));
    const dir = path.dirname(binary);
    const candidates = [
      path.join(dir, 'application.ini'),
      path.join(dir, 'firefox', 'application.ini'),
      path.join(dir, '..', 'Resources', 'application.ini'),
    ];
    for (const file of candidates) {
      try {
        const text = fs.readFileSync(file, 'utf8');
        const app = {};
        let inApp = false;
        for (const line of text.split(/\r?\n/)) {
          const s = line.trim();
          if (s.startsWith('[')) { inApp = /^\[App\]$/i.test(s); continue; }
          if (!inApp || !s.includes('=')) continue;
          const eq = s.indexOf('=');
          const key = s.slice(0, eq).trim();
          if (key === 'Version' || key === 'Name' || key === 'Vendor') app[key] = s.slice(eq + 1).trim();
        }
        if (app.Version) return app;
      } catch (_) {}
    }
    return null;
  }

  /** Firefox counterpart of probeBrowserBinary (no CDP: only the binary is verified). */
  async probeFirefoxBinary(binaryPath) {
    const resolved = path.resolve(String(binaryPath || ''));
    let stat;
    try { stat = await fsp.stat(resolved); } catch (_) { throw new Error('文件不存在: ' + resolved); }
    if (!stat.isFile()) throw new Error('内核路径必须是可执行文件: ' + resolved);
    if (process.platform !== 'win32') {
      try { await fsp.access(resolved, fs.constants.X_OK); } catch (_) { throw new Error('内核文件没有执行权限: ' + resolved); }
    }
    let versionOutput = '';
    try {
      const result = await execFileAsync(resolved, ['--version'], { timeout: 8000, windowsHide: true, maxBuffer: 64 * 1024 });
      versionOutput = String(result.stdout || result.stderr || '').trim();
    } catch (_) { versionOutput = ''; }
    let version = (versionOutput.match(/(\d+(?:\.\d+){1,3}(?:esr)?)/) || [])[1] || '';
    if (!/firefox/i.test(versionOutput)) {
      const ini = this.readFirefoxApplicationIni(resolved);
      if (!ini || !/firefox/i.test(String(ini.Name || ''))) {
        throw new Error('所选文件不是受支持的 Firefox 内核: ' + (versionOutput || '未返回版本信息'));
      }
      version = String(ini.Version || '') || version;
    }
    return { path: resolved, version: version || 'unknown', browser: `Firefox ${version || '?'}` };
  }

  /** All per-version installs across both engines, newest first within each. */
  listInstalledKernels() {
    const fingerprint = this.installedListFingerprint();
    if (this.installedListCache && this.installedListCache.fingerprint === fingerprint) {
      return this.installedListCache.list;
    }
    const list = this.listInstalledKernelsUncached();
    this.installedListCache = { fingerprint, list };
    return list;
  }

  /**
   * Cheap invalidation key for the installed-list cache: the mtimeMs of the
   * version roots plus kernelsRoot. Any install/uninstall under a version
   * root updates that root's directory mtime; touches deeper inside one tree
   * (e.g. a patched binary) do NOT, but callers that mutate trees go through
   * this manager, whose installs always rewrite the parent entry. External
   * edits inside an existing tree are outside this cache's contract — the
   * integrity check is the layer that notices those.
   */
  installedListFingerprint() {
    const parts = [];
    for (const dir of [
      this.kernelsRoot,
      path.join(this.kernelsRoot, 'chromium-versions'),
      path.join(this.kernelsRoot, 'firefox'),
    ]) {
      try { parts.push(String(fs.statSync(dir).mtimeMs)); } catch (_) { parts.push('x'); }
    }
    return parts.join('|');
  }

  listInstalledKernelsUncached() {
    const readTree = (base, engine) => {
      const out = [];
      let entries = [];
      try { entries = fs.readdirSync(base, { withFileTypes: true }); } catch (_) { return out; }
      for (const ent of entries) {
        if (!ent.isDirectory() || ent.name.startsWith('.') || ent.name === '_dmg_mount') continue;
        const tree = path.join(base, ent.name);
        let meta = {};
        try { meta = JSON.parse(fs.readFileSync(path.join(tree, 'kernel.json'), 'utf8')); } catch (_) {}
        const declared = String(meta.version || ent.name);
        const legacyEsr = engine === 'firefox' && (isLegacyFirefoxEsrLabel(ent.name, declared)
          || (declared === 'unknown' && FIREFOX_ESR_VERSION.test(ent.name)));
        const version = legacyEsr ? ent.name : declared;
        const reported = typeof meta.reportedVersion === 'string' ? meta.reportedVersion : '';
        const reportedVersion = engine === 'firefox' ? reported || (legacyEsr ? declared : null) : null;
        let binary = null;
        if (engine === 'firefox') {
          binary = safeInstalledBinary(path.join(tree, firefoxBinaryRelative(firefoxPlatformDir())), tree)
            || safeInstalledBinary(findExecutableSync(tree, ['firefox.exe', 'firefox']), tree);
        } else {
          binary = safeInstalledBinary(path.join(tree, chromeForTestingBinaryRelative(cftPlatformKey())), tree)
            || safeInstalledBinary(findExecutableSync(tree, ['chrome.exe', 'Google Chrome for Testing', 'chrome']), tree);
        }
        if (!binary) continue;
        const source = String(meta.source || (engine === 'firefox' ? SOURCE_MOZILLA : SOURCE_CFT));
        out.push({
          id: `${engine}:${ent.name}`,
          engine,
          version,
          ...(reportedVersion ? { reportedVersion } : {}),
          source,
          path: binary,
          tree,
          binaryExists: true,
          name: engine === 'firefox' ? `Firefox ${version}` : `Chrome for Testing ${version}`,
        });
      }
      return out;
    };
    const chromium = readTree(path.join(this.kernelsRoot, 'chromium-versions'), 'chromium');
    const firefox = readTree(path.join(this.kernelsRoot, 'firefox'), 'firefox');
    chromium.sort((a, b) => compareKernelVersions(String(b.version), String(a.version)));
    firefox.sort((a, b) => compareKernelVersions(String(b.version), String(a.version)));
    return [...chromium, ...firefox];
  }

  /** Make an installed kernel the default for every profile (explicit pin). */
  async pinKernel({ engine, version } = {}) {
    await this.loadMeta();
    const wantedEngine = engine === 'firefox' ? 'firefox' : 'chromium';
    const wantedVersion = String(version || '').trim();
    const list = this.listInstalledKernels();
    const hit = list.find((k) => k.engine === wantedEngine && (!wantedVersion || k.version === wantedVersion));
    if (!hit || !hit.binaryExists) {
      throw new Error(`未找到已安装的 ${wantedEngine === 'firefox' ? 'Firefox' : 'Chromium'} ${wantedVersion || ''} 内核`);
    }
    this.meta.pin = { engine: hit.engine, version: hit.version, source: hit.source, path: hit.path };
    this.meta.updatedAt = new Date().toISOString();
    await this.saveMeta();
    await this.pointIntegrityAt(hit.tree);
    return this.resolveInstalled();
  }

  /** Drop the explicit pin; bundled/default resolution takes over again. */
  async clearPin() {
    await this.loadMeta();
    this.meta.pin = null;
    this.meta.updatedAt = new Date().toISOString();
    await this.saveMeta();
    return this.resolveInstalled();
  }

  /**
   * Cancel the in-flight per-version download. Rejects quietly when nothing is
   * downloading; the UI only surfaces the canceled error thrown by the install
   * promise ("已取消内核下载").
   */
  cancelKernelDownload() {
    const active = this.activeDownload;
    if (!active) return { canceled: false };
    active.downloader?.cancel();
    this.onProgress({ phase: 'canceled', message: '已取消内核下载', version: active.version, engine: active.engine });
    return { canceled: true, engine: active.engine, version: active.version };
  }

  /** Protect the default kernel and any kernel already chosen by a profile. */
  isKernelInUse(engine, version, tree) {
    if (tree && this.isKernelTreeInUse(tree)) return true;
    const resolved = this.resolveInstalled();
    if (!resolved) return false;
    return resolved.engine === engine && String(resolved.version) === String(version);
  }

  /** Delete an installed per-version kernel tree (Roxy: 确定删除该内核吗？). */
  async deleteKernel({ engine, version } = {}) {
    await this.loadMeta();
    const wantedEngine = engine === 'firefox' ? 'firefox' : 'chromium';
    const wantedVersion = String(version || '').trim();
    const key = `${wantedEngine}:${wantedVersion}`;
    if (this.versionInstalls.has(key)) throw new Error('该内核正在下载中，无法删除');
    const list = this.listInstalledKernels();
    const hit = list.find((k) => k.engine === wantedEngine && k.version === wantedVersion);
    if (!hit) throw new Error(`未找到已安装的 ${wantedEngine === 'firefox' ? 'Firefox' : 'Chromium'} ${wantedVersion} 内核`);
    // Bundled/integrated kernels (stable/wayfern/openbrowser/custom) are not per-version trees.
    if (hit.source && hit.source !== SOURCE_CFT && hit.source !== SOURCE_MOZILLA) {
      throw new Error('内置内核不支持在此删除；点击「下载 Chrome Stable」可切换内核');
    }
    if (this.isKernelInUse(wantedEngine, wantedVersion, hit.tree)) {
      throw new Error('当前内核正在使用中，无法删除');
    }
    const treeRoot = path.resolve(hit.tree);
    const roots = [path.resolve(this.kernelsRoot)];
    if (!roots.some((root) => treeRoot === root || treeRoot.startsWith(root + path.sep))) {
      throw new Error('内核目录异常，拒绝删除');
    }
    const retired = path.join(path.dirname(treeRoot), `.delete-${randomUUID()}`);
    // Detach synchronously while the in-use check is still current. Removing
    // unpacked files one by one leaves a half-deleted kernel visible to launch.
    fs.renameSync(treeRoot, retired);
    this.installedListCache = null;
    if (this.meta.pin && this.meta.pin.engine === wantedEngine && this.meta.pin.version === wantedVersion) {
      this.meta.pin = null;
    }
    this.meta.updatedAt = new Date().toISOString();
    try { await this.saveMeta(); }
    finally { await fsp.rm(retired, { recursive: true, force: true }); }
    this.onProgress({ phase: 'deleted', message: `已删除 ${hit.name}`, engine: wantedEngine, version: wantedVersion });
    return { deleted: true, name: hit.name };
  }

  /** Run an on-demand probe and return the version reported by the binary. */
  async checkKernel({ engine, version } = {}) {
    const wantedEngine = engine === 'firefox' ? 'firefox' : 'chromium';
    const list = this.listInstalledKernels();
    const hit = list.find((k) => k.engine === wantedEngine && (!version || k.version === String(version)));
    if (!hit || !hit.binaryExists) {
      throw new Error(`未找到已安装的 ${wantedEngine === 'firefox' ? 'Firefox' : 'Chromium'} ${version || ''} 内核`);
    }
    this.onProgress({ phase: 'check', message: `正在检测 ${hit.name}…`, engine: wantedEngine, version: hit.version });
    if (wantedEngine === 'firefox') {
      const probe = await this.probeFirefoxBinary(hit.path);
      return { name: hit.name, version: hit.version, reportedVersion: probe.version || hit.reportedVersion || null, path: hit.path, ok: true };
    }
    // The manual check already has its own phase and completion is returned by IPC.
    const probe = await this.probeBrowserBinary(hit.path, { reportProgress: false });
    if (hit.source === SOURCE_CFT) assertChromeForTestingVersion(hit.version, probe.version);
    return { name: hit.name, version: hit.version, reportedVersion: probe.version, path: hit.path, ok: true };
  }

  async readInstalledVersion(browser) {
    const declared = String(browser.version || '');
    if (/^\d+(?:\.\d+){1,3}(?:esr)?$/i.test(declared)) return declared;
    const stat = await fsp.stat(browser.path);
    const stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    const cache = this.installedVersionProbes ||= new Map();
    const previous = cache.get(browser.path);
    if (previous?.stamp === stamp) return previous.pending;
    const pending = (async () => {
      if (browser.engine === 'firefox') return (await this.probeFirefoxBinary(browser.path)).version;
      const timeoutOptions = { timeout: 8000, windowsHide: true, maxBuffer: 64 * 1024 };
      const { stdout, stderr } = process.platform === 'win32' && browser.independent === false
        ? await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
          '(Get-Item -LiteralPath $env:OPENBROWSER_KERNEL_VERSION_PATH).VersionInfo.ProductVersion'], {
          ...timeoutOptions, env: { ...process.env, OPENBROWSER_KERNEL_VERSION_PATH: browser.path },
        })
        : await execFileAsync(browser.path, ['--version'], timeoutOptions);
      const version = stdout.trim().match(/^(\d+(?:\.\d+){1,3})$/)?.[1]
        || `${stdout}\n${stderr}`.match(/\b(?:chrome|chromium|wayfern|microsoft edge)\b[^\d\r\n]*(\d+(?:\.\d+){1,3})/i)?.[1];
      if (!version) throw Error('无法读取浏览器内核版本，请在内核管理中重新检测或安装内核');
      return version;
    })();
    cache.set(browser.path, { stamp, pending });
    if (cache.size > 32) cache.delete(cache.keys().next().value);
    try { return await pending; }
    catch (error) {
      if (cache.get(browser.path)?.pending === pending) cache.delete(browser.path);
      throw error;
    }
  }

  /** Roxy: 已下载的内核在未使用时将会自动更新 (default on, persisted in meta). */
  async setAutoUpdateKernel(enabled) {
    await this.loadMeta();
    this.meta.autoUpdateKernel = Boolean(enabled);
    this.meta.updatedAt = new Date().toISOString();
    await this.saveMeta();
    return this.meta.autoUpdateKernel;
  }

  /** Install the Stable channel without changing the user's explicit pin. */
  async downloadChromeStable(force = false) {
    const release = await this.fetchChromeStableRelease();
    if (release.source === SOURCE_CFT) {
      const installed = this.listInstalledKernels().find((kernel) =>
        kernel.engine === 'chromium' && kernel.source === SOURCE_CFT && kernel.version === release.version);
      if (!force && installed && fs.existsSync(path.join(installed.tree, 'kernel.json'))
        && !this.versionInstalls.has(`chromium:${release.version}`)) {
        this.onProgress({ phase: 'done', message: `Chrome for Testing Stable ${installed.version} 已安装`, version: installed.version });
        return { ...installed, independent: true };
      }
      return this.installChromiumVersion(release.version, release.url);
    }
    const existing = this.resolveInstalled({ includeFirefoxPin: false });
    if (!force && existing?.source === SOURCE_CHROME_STABLE) return existing;
    return this.installChromeStable(release);
  }

  /** Resolve an integrated kernel, or download Chrome Stable for the host. */
  async ensureIntegrated(force = false) {
    if (!this.installPromise) {
      this.installPromise = this.ensureIntegratedInternal(force).finally(() => { this.installPromise = null; });
    }
    return this.installPromise;
  }

  async ensureIntegratedInternal(force = false) {
    await this.loadMeta();
    const existing = this.resolveInstalled();
    if (existing && !force && existing.source !== SOURCE_CFT) {
      this.meta.binary = existing.path;
      this.meta.version = existing.version || this.meta.version || null;
      this.meta.source = existing.source || this.meta.source || SOURCE_WAYFERN;
      this.meta.platform = donutPlatformKey();
      this.meta.downloadUrl = null;
      this.meta.updatedAt = new Date().toISOString();
      await this.saveMeta();
      this.onProgress({
        phase: 'done',
        message: `使用内置独立内核 ${existing.version || ''}`.trim(),
        version: existing.version,
        binary: existing.path,
      });
      return existing;
    }

    // Windows/macOS integrated Wayfern seed.
    const bundled = findBundledWayfernKernel(this.resourceRoots);
    if (!force && bundled) {
      const trusted = safeInstalledBinary(bundled.binary, bundled.root);
      if (trusted) {
        const version = bundledKernelVersion(bundled.root);
        this.meta.binary = trusted;
        this.meta.version = version;
        this.meta.source = SOURCE_WAYFERN;
        this.meta.platform = donutPlatformKey();
        this.meta.downloadUrl = null;
        this.meta.updatedAt = new Date().toISOString();
        await this.saveMeta();
        const resolved = {
          name: kernelDisplayName(SOURCE_WAYFERN),
          path: trusted,
          version,
          independent: true,
          source: SOURCE_WAYFERN,
        };
        this.onProgress({
          phase: 'done',
          message: `使用内置 Wayfern 内核 ${version}`,
          version,
          binary: trusted,
        });
        return resolved;
      }
    }

    try {
      return await this.downloadChromeStable(force);
    } catch (error) {
      if (!force && existing?.source === SOURCE_CFT) {
        this.onProgress({ phase: 'done', message: 'Chrome Stable 下载失败，继续使用已安装的内核', version: existing.version, binary: existing.path });
        return existing;
      }
      throw error;
    }
  }

  /** @deprecated Use ensureIntegrated. */
  async ensureLatest(force = false) {
    return this.ensureIntegrated(force);
  }

  async ensureLatestInternal(force = false) {
    return this.ensureIntegrated(force);
  }

  installWayfern(release) {
    // The three default-source installs share one fixed work dir + archive
    // path with no in-flight guard — the exact hazard the per-version comment
    // above documents (concurrent installs truncating each other's .partial
    // and rm-ing each other's extract trees). Keyed per version like
    // _withVersionInstallGuard's per-version keys.
    const version = String(release?.version || '').trim() || 'unknown';
    return this._withVersionInstallGuard(`wayfern:${version}`, () => this.installWayfernInternal(release));
  }

  async installWayfernInternal(release) {
    const { version, url, platform } = release;
    const work = path.join(this.kernelsRoot, 'wayfern');
    await fsp.mkdir(this.kernelsRoot, { recursive: true });
    // Reinstalling over the tree the running kernel resolves from used to rm
    // it with no in-use check (deleteKernel refuses exactly this). A profile
    // running from this tree keeps executing deleted files on POSIX; on
    // Windows the locked exe makes force:true leave a corrupt mixed tree.
    const resolvedNow = this.resolveInstalled();
    if (resolvedNow && resolvedNow.source === SOURCE_WAYFERN && isPathInsideRoot(resolvedNow.path, work)) {
      throw new Error('当前内核正在使用中，无法重新安装');
    }

    const kind = archiveKindFromUrl(url);
    const ext = kind === 'dmg' ? 'dmg' : kind === 'tar.xz' ? 'tar.xz' : kind === 'tar.gz' ? 'tar.gz' : 'zip';
    const archivePath = path.join(this.kernelsRoot, `wayfern-${version}-${platform}.${ext}`);

    // A previously pinned digest for this exact URL turns a re-download into
    // a byte-exact comparison; the feed digest (when published) takes
    // precedence because it is the fresher statement from the source.
    const pinned = isVersionedArchiveUrl(url, version) ? await pinnedArchiveSha256(this.kernelsRoot, url) : null;
    const expectedSha256 = release.sha256 || pinned || '';
    const expectedMd5 = release.md5 || '';

    this.onProgress({
      phase: 'download',
      message: `下载独立内核 ${version}${expectedSha256 ? '（校验摘要）' : ''}…`,
      version,
      url,
    });
    const download = await downloadFile(url, archivePath, (p) => this.onProgress({ phase: 'download', ...p, version }), {
      expectedSha256,
      expectedMd5,
    });

    this.onProgress({ phase: 'extract', message: '解压独立内核…', version });
    await fsp.rm(work, { recursive: true, force: true });
    await fsp.mkdir(work, { recursive: true });

    try {
      if (kind === 'dmg') await extractDmg(archivePath, work);
      else if (kind === 'tar.xz') await extractTarXz(archivePath, work);
      else if (kind === 'tar.gz') await extractTarGz(archivePath, work);
      else await extractZip(archivePath, work);
    } catch (err) {
      throw new Error('解压独立内核失败：' + (err.message || err));
    }

    const binary = await resolveWayfernBinary(work);
    const trustedBinary = safeInstalledBinary(binary, work);
    if (!trustedBinary) {
      throw new Error('解压后未找到独立内核可执行文件，请检查平台包是否完整');
    }

    if (process.platform !== 'win32') {
      try { await fsp.chmod(trustedBinary, 0o755); } catch (_) {}
    }

    this.onProgress({ phase: 'validate', message: '验证已下载内核兼容性…', version, binary: trustedBinary });
    await this.probeBrowserBinary(trustedBinary);

    this.meta.binary = trustedBinary;
    this.meta.version = version;
    this.meta.platform = platform;
    this.meta.updatedAt = new Date().toISOString();
    this.meta.source = SOURCE_WAYFERN;
    this.meta.downloadUrl = url;
    this.meta.remoteVersion = version;
    this.meta.archiveSha256 = download.sha256 || null;
    await this.saveMeta();

    await this.recordInstallBaseline(work);
    // The archive passed extraction, the escape-proof path check and the launch
    // probe — pin its digest so the next download of this URL must match.
    if (isVersionedArchiveUrl(url, version) && download.sha256) {
      await pinArchiveSha256(this.kernelsRoot, url, download.sha256);
    }

    await fsp.rm(archivePath, { force: true }).catch(() => {});

    this.onProgress({ phase: 'done', message: '独立内核就绪', version, binary: trustedBinary });
    return this.resolveInstalled();
  }

  installChromeStable(release) {
    // See installWayfern: shared fixed work/archive paths need the single-
    // flight guard the per-version installs already have.
    return this._withVersionInstallGuard('chrome-stable:stable', () => this.installChromeStableInternal(release));
  }

  async installChromeStableInternal(release) {
    const { url, kind = archiveKindFromUrl(url) } = release;
    const work = path.join(this.kernelsRoot, 'chrome-stable');
    await fsp.mkdir(this.kernelsRoot, { recursive: true });
    const archivePath = path.join(this.kernelsRoot, `google-chrome-stable-${donutPlatformKey()}.${kind}`);
    // Same in-use invariant as installWayfern: never rm the tree the running
    // kernel is executing from.
    const resolvedNow = this.resolveInstalled();
    if (resolvedNow && resolvedNow.source === SOURCE_CHROME_STABLE && isPathInsideRoot(resolvedNow.path, work)) {
      throw new Error('当前内核正在使用中，无法重新安装');
    }

    const expectedSha256 = await pinnedArchiveSha256(this.kernelsRoot, url);
    this.onProgress({ phase: 'download', message: '下载 Google Chrome Stable 正式包…', version: 'stable', url });
    if (!expectedSha256) {
      // First download of this URL has no known-good digest to enforce; the
      // host allow-list and TLS are the only guards. Surface that instead of
      // letting the progress UI imply a verified download. (The URL is
      // version-less, so a pin is only enforced once a versioned URL exists.)
      this.onProgress({ phase: 'download', message: '首次下载未附带摘要校验（仅 HTTPS 与官方域名白名单保护）', version: 'stable' });
      console.warn('[kernel] Chrome Stable download has no pinned SHA-256; trusting TLS + host allow-list only:', url);
    }
    const download = await downloadFile(url, archivePath, (p) => this.onProgress({ phase: 'download', ...p, version: 'stable' }), {
      expectedSha256: expectedSha256 || '',
    });

    this.onProgress({ phase: 'extract', message: '解压 Google Chrome Stable…', version: 'stable' });
    const staging = await fsp.mkdtemp(path.join(this.kernelsRoot, '.chrome-stable-'));
    const stagedRoot = path.join(staging, 'tree');
    const previous = path.join(staging, 'previous');
    let binary, version, preservePrevious = false;
    try {
      await fsp.mkdir(stagedRoot);
      try {
        if (kind === 'deb') await extractDeb(archivePath, stagedRoot);
        else if (kind === 'dmg') await extractDmg(archivePath, stagedRoot);
        else throw new Error(`不支持的 Chrome Stable 包格式：${kind}`);
      } catch (error) {
        throw new Error('解压 Google Chrome Stable 失败：' + (error.message || error));
      }

      let stagedBinary = path.join(stagedRoot, chromeStableBinaryRelative());
      if (!fs.existsSync(stagedBinary)) {
        stagedBinary = await findExecutable(stagedRoot, process.platform === 'win32' ? ['chrome.exe'] : ['Google Chrome', 'chrome']);
      }
      stagedBinary = safeInstalledBinary(stagedBinary, stagedRoot);
      if (!stagedBinary) throw new Error('解压后未找到 Google Chrome Stable 可执行文件');
      if (process.platform !== 'win32') await fsp.chmod(stagedBinary, 0o755);

      this.onProgress({ phase: 'validate', message: '验证 Google Chrome Stable 兼容性…', version: 'stable', binary: stagedBinary });
      const probe = await this.probeBrowserBinary(stagedBinary);
      version = probe.version;
      await writeFileAtomic(path.join(stagedRoot, 'kernel.json'), JSON.stringify({
        version, source: SOURCE_CHROME_STABLE, platform: donutPlatformKey(), downloadUrl: url,
      }, null, 2) + '\n');

      const relativeBinary = path.relative(stagedRoot, stagedBinary);
      const hadPrevious = fs.existsSync(work);
      if (hadPrevious) await fsp.rename(work, previous);
      try { await fsp.rename(stagedRoot, work); }
      catch (error) {
        if (hadPrevious) {
          try { await fsp.rename(previous, work); }
          catch (restoreError) {
            preservePrevious = true;
            throw new AggregateError([error, restoreError], 'Chrome Stable 安装失败且无法恢复旧内核：' + previous);
          }
        }
        throw error;
      }
      binary = path.join(work, relativeBinary);
      this.installedListCache = null;
    } finally {
      if (!preservePrevious) await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
    }

    this.meta.binary = binary;
    this.meta.version = version;
    this.meta.platform = donutPlatformKey();
    this.meta.updatedAt = new Date().toISOString();
    this.meta.source = SOURCE_CHROME_STABLE;
    this.meta.downloadUrl = url;
    this.meta.remoteVersion = version;
    this.meta.archiveSha256 = download.sha256 || null;
    await this.saveMeta();
    // Rolling "current" URL: content legitimately changes, so the digest is
    // recorded for provenance but deliberately not pinned.
    await fsp.rm(archivePath, { force: true }).catch(() => {});
    await this.recordInstallBaseline(work);

    this.onProgress({ phase: 'done', message: 'Google Chrome Stable 已就绪', version, binary });
    return kernelCandidate(SOURCE_CHROME_STABLE, binary, version);
  }

  installChromeForTesting(release) {
    // See installWayfern: shared fixed work/archive paths need the per-version
    // single-flight guard.
    const version = String(release?.version || '').trim() || 'unknown';
    return this._withVersionInstallGuard(`cft:${version}`, () => this.installChromeForTestingInternal(release));
  }

  async installChromeForTestingInternal(release) {
    const { version, url } = release;
    const plat = cftPlatformKey();
    const work = path.join(this.kernelsRoot, 'chrome-for-testing');
    await fsp.mkdir(this.kernelsRoot, { recursive: true });
    const zipPath = path.join(this.kernelsRoot, `chrome-${version}-${plat}.zip`);
    // Same in-use invariant as installWayfern.
    const resolvedNow = this.resolveInstalled();
    if (resolvedNow && resolvedNow.source === SOURCE_CFT && isPathInsideRoot(resolvedNow.path, work)) {
      throw new Error('当前内核正在使用中，无法重新安装');
    }

    // CfT URLs embed the exact version, so a pinned digest is a strict
    // byte-exact guarantee on every re-download of the same version.
    const pinned = isVersionedArchiveUrl(url, version) ? await pinnedArchiveSha256(this.kernelsRoot, url) : null;

    this.onProgress({ phase: 'download', message: `下载 Chrome for Testing ${version}${pinned ? '（校验摘要）' : ''}`, version, url });
    const download = await downloadFile(url, zipPath, (p) => this.onProgress({ phase: 'download', ...p, version }), {
      expectedSha256: pinned || '',
    });

    this.onProgress({ phase: 'extract', message: '解压内核…', version });
    await fsp.rm(work, { recursive: true, force: true });
    await fsp.mkdir(work, { recursive: true });
    await extractZip(zipPath, work);

    let binary = path.join(work, chromeForTestingBinaryRelative(plat));
    if (!fs.existsSync(binary)) {
      const found = await findExecutable(work, process.platform === 'win32' ? ['chrome.exe'] : ['Google Chrome for Testing', 'chrome']);
      if (!found) throw new Error('解压后未找到浏览器可执行文件');
      binary = found;
    }
    binary = safeInstalledBinary(binary, work);
    if (!binary) throw new Error('内核可执行文件逃逸出安装目录或是符号链接');

    if (process.platform !== 'win32') {
      try { await fsp.chmod(binary, 0o755); } catch (_) {}
    }

    this.onProgress({ phase: 'validate', message: '验证已下载内核兼容性…', version, binary });
    await this.probeBrowserBinary(binary);

    this.meta.binary = binary;
    this.meta.version = version;
    this.meta.platform = plat;
    this.meta.updatedAt = new Date().toISOString();
    this.meta.source = SOURCE_CFT;
    this.meta.downloadUrl = url;
    this.meta.remoteVersion = version;
    this.meta.archiveSha256 = download.sha256 || null;
    await this.saveMeta();
    await this.recordInstallBaseline(work);
    if (isVersionedArchiveUrl(url, version) && download.sha256) {
      await pinArchiveSha256(this.kernelsRoot, url, download.sha256);
    }

    await fsp.rm(zipPath, { force: true }).catch(() => {});

    this.onProgress({ phase: 'done', message: 'Chrome for Testing 就绪', version, binary });
    return this.resolveInstalled();
  }

  async probeBrowserBinary(binaryPath, { reportProgress = true } = {}) {
    const resolved = path.resolve(String(binaryPath || ''));
    if (isSystemBrowserExecutable(resolved)) throw new Error('不能选择本机已安装的 Chrome、Edge 或 Chromium 作为指纹浏览器内核');
    let stat;
    try { stat = await fsp.stat(resolved); } catch (_) { throw new Error('文件不存在: ' + resolved); }
    if (!stat.isFile()) throw new Error('内核路径必须是可执行文件: ' + resolved);
    if (process.platform !== 'win32') {
      try { await fsp.access(resolved, fs.constants.X_OK); } catch (_) { throw new Error('内核文件没有执行权限: ' + resolved); }
    }

    let versionOutput;
    try {
      const result = await execFileAsync(resolved, ['--version'], { timeout: 8000, windowsHide: true, maxBuffer: 64 * 1024 });
      versionOutput = String(result.stdout || result.stderr || '').trim();
    } catch (error) {
      throw new Error('无法执行内核版本检查：' + (error.message || error));
    }
    // A Firefox --version prints "Mozilla Firefox 141.0"; route it to the
    // Firefox probe so a custom local Firefox can also be selected.
    if (/firefox/i.test(versionOutput) && !/\b(chrome|chromium|wayfern)\b/i.test(versionOutput)) {
      const probe = await this.probeFirefoxBinary(resolved);
      return { ...probe, browser: `Firefox ${probe.version}` };
    }
    if (!/\b(chrome|chromium|wayfern)\b/i.test(versionOutput)) {
      throw new Error('所选文件不是受支持的 Chromium/Firefox 内核: ' + (versionOutput || '未返回版本信息'));
    }

    await fsp.mkdir(this.kernelsRoot, { recursive: true });
    const probeRoot = await fsp.mkdtemp(path.join(this.kernelsRoot, '.probe-'));
    let child;
    try {
      if (reportProgress) {
        this.onProgress({ phase: 'validate', message: '验证 Chromium 内核兼容性…', binary: resolved });
      }
      await ensureKernelReadyForLaunch({ path: resolved }, versionOutput);
      child = spawn(resolved, [
        `--user-data-dir=${probeRoot}`,
        `--disk-cache-dir=${path.join(probeRoot, 'OpenBrowserCache')}`,
        `--crash-dumps-dir=${path.join(probeRoot, 'OpenBrowserCrashReports')}`,
        '--remote-debugging-port=0',
        // A compatibility probe has no interactive window. This also makes
        // custom kernels usable from a Linux session without an X server.
        '--headless=new',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-mode',
        'about:blank',
      ], { detached: process.platform !== 'win32', windowsHide: false, stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      // spawn's 'error' is emitted asynchronously (binary deleted between stat
      // and spawn, wrong arch, permissions); without a listener it becomes an
      // uncaughtException and the probe degrades into a 12s port wait.
      const probeState = { spawnError: null };
      child.once('error', (error) => { probeState.spawnError = error; });
      child._startupStdout = '';
      child._startupStderr = '';
      child.stdout?.on('data', (chunk) => { child._startupStdout = String(child._startupStdout + chunk).slice(-16 * 1024); });
      child.stderr?.on('data', (chunk) => { child._startupStderr = String(child._startupStderr + chunk).slice(-16 * 1024); });
      const port = await waitForDevToolsPort(probeRoot, child, probeState);
      const details = await requestJson(`http://127.0.0.1:${port}/json/version`);
      if (!/\b(chrome|chromium|wayfern)\b/i.test(String(details.Browser || ''))) {
        throw new Error('CDP 返回的浏览器不是 Chromium 兼容内核');
      }
      const version = String(details.Browser || versionOutput).match(/(\d+(?:\.\d+){1,3})/)?.[1] || 'custom';
      return { path: resolved, version, browser: String(details.Browser), protocolVersion: String(details['Protocol-Version'] || '') };
    } catch (error) {
      const output = startupOutput(child);
      const status = child?.signalCode ? ` signal=${child.signalCode}`
        : child?.exitCode != null ? ` exitCode=${child.exitCode}` : '';
      throw new Error('内核兼容性验证失败：' + (error.message || error) + status + (output ? ` browserOutput=${output}` : ''));
    } finally {
      await stopProbeProcess(child).catch(() => {});
      await fsp.rm(probeRoot, { recursive: true, force: true }).catch(() => {});
    }
  }

  async setCustomBinary(binaryPath) {
    const probe = await this.probeBrowserBinary(binaryPath);
    const isOpenBrowser = /[/\\]openbrowser[/\\]chrome_148[/\\]/i.test(probe.path)
      || path.basename(path.dirname(probe.path)) === 'MacOS' && /OpenBrowser$/i.test(path.basename(probe.path));
    const isFirefox = /firefox/i.test(String(probe.browser || ''));
    this.meta.binary = probe.path;
    this.meta.version = probe.version || (isOpenBrowser ? OPENBROWSER_KERNEL_VERSION : probe.version);
    this.meta.source = isOpenBrowser ? SOURCE_OPENBROWSER : SOURCE_CUSTOM;
    // A custom Firefox tree never matches a per-version install record, so the
    // integrity record is dropped here (mirrors the custom-Chromium behavior).
    if (isFirefox) {
      this.meta.pin = { engine: 'firefox', version: probe.version || 'custom', source: SOURCE_CUSTOM, path: probe.path };
      this.meta.installRoot = null;
      this.integritySummary = null;
    }
    this.meta.updatedAt = new Date().toISOString();
    this.meta.platform = donutPlatformKey();
    this.meta.downloadUrl = null;
    // The chosen binary is not a tree this manager installed, so any earlier
    // install record no longer describes what will actually run.
    this.meta.installRoot = null;
    this.integritySummary = null;
    await this.saveMeta();
    return { ...this.resolveInstalled(), validation: probe };
  }

  /** Check the Google Chrome Stable package without downloading it. */
  async checkUpdate() {
    await this.loadMeta();
    const installed = this.resolveInstalled();
    if (installed && installed.source !== SOURCE_CFT && installed.source !== SOURCE_CHROME_STABLE) {
      return {
        installed,
        remote: null,
        needsUpdate: false,
        upToDate: true,
        autoDownload: true,
      };
    }
    try {
      const release = await this.fetchChromeStableRelease();
      const available = release.source === SOURCE_CFT
        ? [installed, ...this.listInstalledKernels()].some((kernel) =>
          kernel?.source === SOURCE_CFT && kernel.version === release.version)
        : installed?.source === SOURCE_CHROME_STABLE;
      return {
        installed,
        remote: { version: release.version, source: release.source, url: release.url, platform: release.platform },
        needsUpdate: !available,
        upToDate: available,
        autoDownload: true,
      };
    } catch (error) {
      return { installed, remote: null, needsUpdate: false, upToDate: Boolean(installed), autoDownload: true, error: error.message };
    }
  }
}

module.exports = {
  BrowserKernelManager,
  platformKey: donutPlatformKey,
  cftPlatformKey,
  findOpenBrowserKernelBinary,
  isMacX64Host,
  isOpenBrowser148SupportedHost,
  CHROME_STABLE_PACKAGES,
  SOURCE_WAYFERN,
  SOURCE_CFT,
  SOURCE_CHROME_STABLE,
  SOURCE_OPENBROWSER,
  OPENBROWSER_KERNEL_VERSION,
  isWayfernKernel,
  companionLibraryForKernelBinary,
  isIntegratedKernelCdpReady,
  termsAcceptanceArgsForKernel,
  ensureKernelReadyForLaunch,
  compareVersions,
  validateArchiveMemberName,
  safeInstalledBinary,
  isVersionedArchiveUrl,
  buildVersionFromUrl,
  extractFeedDigest,
  pinnedArchiveSha256,
  pinArchiveSha256,
  findWayfernKernelBinary,
  findBundledWayfernKernel,
  findBundledChromeForTesting,
  findBundledChromeStable,
  wayfernSeedDirNames,
  bundledKernelVersion,
  downloadFile,
  fetchJson,
  fetchText,
  extractZip,
  extractDeb,
  extractMsi,
  extractDmg,
  extractTarXz,
  extractTarGz,
  archiveKindFromUrl,
  resolveWayfernBinary,
  findExecutableSync,
};
