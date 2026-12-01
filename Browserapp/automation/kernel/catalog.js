'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const { writeFileAtomic } = require('./archive-trust');
const { cftPlatformKey } = require('./discovery');
const {
  CHROMIUM_CATALOG_URL, CHROMIUM_CATALOG_MAX_BYTES, CHROMIUM_CATALOG_TTL_MS, CHROMIUM_CATALOG_MAJOR_LIMIT,
  FIREFOX_RELEASES_URL, FIREFOX_VERSIONS_URL, FIREFOX_CATALOG_TTL_MS,
  filterChromiumCatalog, filterFirefoxCatalog, firefoxPlatformDir,
} = require('../kernel-versions');

async function readCache(file, platform, ttlMs) {
  try {
    const raw = JSON.parse(await fsp.readFile(file, 'utf8'));
    if (!raw || typeof raw !== 'object' || String(raw.platform || '') !== platform) return null;
    const fetchedAt = Date.parse(raw.fetchedAt || '');
    if (!Number.isFinite(fetchedAt) || Date.now() - fetchedAt > ttlMs) return null;
    return Array.isArray(raw.versions) && raw.versions.length ? raw : null;
  } catch (_) {
    return null;
  }
}

function createKernelCatalog({ root, fetchJson, listInstalledKernels }) {
  const pendingByEngine = new Map();

  function refresh(engine, file, fetchCatalog) {
    const existing = pendingByEngine.get(engine);
    if (existing) return existing;
    const pending = (async () => {
      const latest = await fetchCatalog();
      try {
        await fsp.mkdir(root, { recursive: true });
        await writeFileAtomic(file, JSON.stringify(latest, null, 2) + '\n');
      } catch (_) { /* the remote catalog remains usable without a cache */ }
      return latest;
    })().finally(() => pendingByEngine.delete(engine));
    pendingByEngine.set(engine, pending);
    return pending;
  }

  function installedVersions(engine) {
    return new Set(listInstalledKernels().filter(item => item.engine === engine).map(item => item.version));
  }

  function markInstalled(versions, installed) {
    return versions.map(item => ({ ...item, installed: installed.has(item.version) }));
  }

  return {
    async listChromiumVersions({ refresh: force = false } = {}) {
      const platform = cftPlatformKey();
      const file = path.join(root, 'chromium-versions.json');
      let payload = force ? null : await readCache(file, platform, CHROMIUM_CATALOG_TTL_MS);
      // Older caches omit the historical versions.
      if (!Array.isArray(payload?.historicalVersions)) {
        payload = await refresh('chromium', file, async () => {
          const feed = await fetchJson(CHROMIUM_CATALOG_URL, 0, CHROMIUM_CATALOG_MAX_BYTES);
          const versions = filterChromiumCatalog(feed, platform, Infinity);
          if (!versions.length) throw new Error(`当前平台无可用 Chrome for Testing 版本：${platform}`);
          return {
            platform,
            fetchedAt: new Date().toISOString(),
            versions: versions.slice(0, CHROMIUM_CATALOG_MAJOR_LIMIT),
            historicalVersions: versions.slice(CHROMIUM_CATALOG_MAJOR_LIMIT),
          };
        });
      }
      const installed = installedVersions('chromium');
      return { ...payload, versions: markInstalled(payload.versions, installed),
        historicalVersions: markInstalled(payload.historicalVersions, installed) };
    },

    async listFirefoxVersions({ refresh: force = false } = {}) {
      const platform = firefoxPlatformDir();
      if (!platform) throw new Error(`当前平台无可用 Firefox 包：${process.platform}/${process.arch}`);
      const file = path.join(root, 'firefox-versions.json');
      const cached = force ? null : await readCache(file, platform, FIREFOX_CATALOG_TTL_MS);
      const payload = cached || await refresh('firefox', file, async () => {
        const [releases, current] = await Promise.all([fetchJson(FIREFOX_RELEASES_URL), fetchJson(FIREFOX_VERSIONS_URL)]);
        const versions = filterFirefoxCatalog(releases, current);
        if (!versions.length) throw new Error('Firefox 版本目录为空');
        return { platform, fetchedAt: new Date().toISOString(), versions };
      });
      return { ...payload, versions: markInstalled(payload.versions, installedVersions('firefox')) };
    },
  };
}

module.exports = { createKernelCatalog };
