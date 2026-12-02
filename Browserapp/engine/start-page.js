'use strict';

/**
 * start-page mixin for BrowserEngine (prototype-assigned by engine.js).
 * Extracted verbatim from engine.js during the decomposition; see the class
 * body in engine.js for the remaining methods and engine/start.js for the
 * startup routine that drives these.
 */

const cdp = require('../cdp');
const { isNoCredentialProxy } = require('../shared/proxy-redact');
const { buildFingerprint } = require('../automation/fingerprint');
const { resolveProfileLanguage, resolveProfileTimezone } = require('../automation/locale-from-country');
const { toFileUrl } = require('../automation/protocol/cross-platform');
const fs = require('fs');
const fsp = require('fs/promises');
const { isIP } = require('node:net');
const path = require('path');
const { setTimeout: delay } = require('node:timers/promises');
const { profileWriteGuard } = require('./profile-write-guard');
const { readKernelVersion } = require('./launch-profile');
const { hostScreenSummary } = require('./launch-display');
const { normalizeCoordinates } = require('../shared/profile-values');
const { navigateStartupDocument } = require('./startup-session');

// Proxy support is a required engine capability; preserve dependency load errors.
const { lookupDirectCountry, lookupNetworkCountry } = require('../proxy-forwarder');

function profileExitRoute(profile) {
  const proxy = String(profile.proxy || '').trim();
  if (profile.networkMode === 'proxy' ||
      (profile.networkMode !== 'direct' && proxy && !isNoCredentialProxy(proxy))) return 'proxy';
  // Match Chromium's implicit system routing and Firefox's current direct preferences.
  return this.requestSystemNetwork && !this.profilePrefersFirefox(profile) && profile.proxyMeta?.systemProxy !== 'off'
    ? 'system' : 'direct';
}

module.exports = {
  profileExitRoute,
  async suppressStartupExtensionPages(connection, installed, { durationMs = 7000, signal } = {}) {
    const popupPaths = new Map();
    for (const extension of installed || []) {
      signal?.throwIfAborted();
      const chromeId = String(extension.chromeExtensionId || '').toLowerCase();
      if (!chromeId) continue;
      let popup = '';
      try {
        const manifest = JSON.parse(await fsp.readFile(path.join(extension.path, 'manifest.json'), { encoding: 'utf8', signal }));
        popup = String(manifest.action?.default_popup || manifest.browser_action?.default_popup || '').replace(/^\/+/, '').toLowerCase();
      } catch (_) { signal?.throwIfAborted(); }
      popupPaths.set(chromeId, popup);
    }
    if (!popupPaths.size) return { closed: 0 };

    const blockedOpeners = new Set();
    const deadline = performance.now() + durationMs;
    const command = (method, params = {}) => {
      signal?.throwIfAborted();
      const timeout = Math.min(3000, Math.floor(deadline - performance.now()));
      if (timeout > 0) return connection.command(method, params, timeout, { signal });
    };
    let closed = 0;
    while (performance.now() < deadline) {
      let values;
      try { values = (await command('Target.getTargets'))?.targetInfos || []; }
      catch (_) { signal?.throwIfAborted(); break; }

      for (const target of values) {
        signal?.throwIfAborted();
        if (performance.now() >= deadline) break;
        if (target.type !== 'page' || blockedOpeners.has(target.targetId)) continue;
        let shouldClose = blockedOpeners.has(String(target.openerId || ''));
        if (!shouldClose) {
          try {
            const url = new URL(String(target.url || ''));
            if (url.protocol === 'chrome-extension:' || url.protocol === 'edge-extension:') {
              const popup = popupPaths.get(url.hostname.toLowerCase());
              if (popup !== undefined) {
                const currentPath = decodeURIComponent(url.pathname).replace(/^\/+/, '').toLowerCase();
                const isToolbarPopup = Boolean(popup) && currentPath === popup;
                shouldClose = !isToolbarPopup;
              }
            }
          } catch (_) {}
        }
        if (!shouldClose) continue;
        blockedOpeners.add(target.targetId);
        try {
          if ((await command('Target.closeTarget', { targetId: target.targetId }))?.success) closed++;
        } catch (_) { signal?.throwIfAborted(); }
      }
      const pause = Math.min(120, deadline - performance.now());
      if (pause > 0) await delay(pause, undefined, { ref: false, signal });
    }
    signal?.throwIfAborted();
    if (closed) this.emit({ type: 'startup-extension-pages-suppressed', count: closed });
    return { closed };
  },
  isStartPageUrl(url) {
    if (this.startPageServer?.isStartPageUrl?.(url)) return true;
    const raw = String(url || '');
    const s = raw.toLowerCase();
    // Fallback while the session server is not up (unit harnesses, headless
    // selftests, first paint before ensureStartPage). The fallback matches
    // only URLs that this engine itself could have produced:
    //   - the file:// start page written into the profile root (openbrowser-start.html);
    //   - the start-page server's 127.0.0.1:50326-50329 loopback ports
    //     (any path) — the same range the live server registers on.
    // A plain substring match let third-party URLs containing those file
    // names/words be treated as internal start pages (reload/mirror hazard).
    if (s.startsWith('file:///')) {
      try {
        const u = new URL(raw);
        const name = decodeURIComponent(u.pathname.replace(/\/+$/, '')).split('/').pop();
        return name === 'openbrowser-start.html' || name === 'openbrowser-start-page.html';
      } catch (_) {
        return false;
      }
    }
    return /^https?:\/\/(?:127\.0\.0\.1|localhost):5032[6-9](?:\/|$|\?|#)/.test(s);
  },
  envWindowTitle(profile) {
    const number = profile.number || profile.name || profile.id || '';
    const title = profile.title && String(profile.title).trim() && String(profile.title) !== String(number)
      ? String(profile.title).trim()
      : '';
    return title ? `环境 ${number} · ${title}` : `环境 ${number}`;
  },
  needsExitNetworkForLocale(profile) {
    const privacy = profile.privacy || {};
    const langMode = privacy.languageMode || (privacy.langFromIp !== false ? 'ip' : '');
    const tzMode = privacy.timezoneMode || 'ip';
    const geoMode = privacy.geoMode || 'ip';
    return langMode === 'ip' || tzMode === 'ip' || geoMode === 'ip' || geoMode === 'allow';
  },
  async lookupSystemNetwork({ preferredFamily = 4, includeRisk = false } = {}) {
    if (!this.requestSystemNetwork) throw Error('当前环境无法读取系统网络');
    // Scope sharing to callers that need the same address family and data.
    const probes = this.systemNetworkProbes ||= new Map();
    const key = preferredFamily + ':' + includeRisk;
    if (!probes.has(key)) {
      const probe = lookupNetworkCountry(this.requestSystemNetwork, { preferredFamily, includeRisk })
        .finally(() => { probes.delete(key); });
      probes.set(key, probe);
    }
    return { ...await probes.get(key), protocol: 'system', route: 'system', checkedAt: new Date().toISOString() };
  },
  async ensureExitNetworkForLocale(profile, options = {}) {
    options.signal?.throwIfAborted();
    // force: 「网络不通停止打开」守护需要一次真实检测并让失败向上抛出。
    if (!options.force && !this.needsExitNetworkForLocale(profile)) return null;
    const assertCurrent = profileWriteGuard(this, profile.id);
    const route = profileExitRoute.call(this, profile);
    let network = options.network || this.networkInfo.get(profile.id);
    if ((route === 'system') !== (network?.route === 'system') || (route === 'system' && !options.network)) network = null;
    if (!options.force && (network?.countryCode || network?.ip)) {
      options.onNetwork?.(network);
      return network;
    }
    const previousNetwork = network;
    try {
      // Existing IP-change policies compare the saved IP. Prefer its family
      // so a dual-stack uplink doesn't report a change solely due to the new default.
      const comparePrevious = profile.advanced?.stopOpenIPChange || profile.advanced?.stopOpenIPCountryChange
        || profile.advanced?.ipChangePolicy === 'stop';
      const preferredFamily = (comparePrevious && isIP(String(profile.exitIp || '').trim())) || 4;
      if (route === 'proxy') {
        network = await this.testProxy(profile, { allowExtract: false, force: Boolean(options.force) });
      } else if (route === 'system') {
        network = await this.lookupSystemNetwork({ preferredFamily });
      } else {
        // Local direct exit: geo lookup is best-effort for language/timezone only.
        network = await lookupDirectCountry({ force: Boolean(options.force), preferredFamily });
      }
      options.signal?.throwIfAborted();
      assertCurrent();
      if (network) {
        if (options.publish !== false) {
          this.applyNetworkToProfile(profile, network);
          await this.persist();
        }
        options.onNetwork?.(network);
      }
      return network;
    } catch (error) {
      options.signal?.throwIfAborted();
      // Direct start succeeded without proxy; geo API failure must not surface as proxy error.
      if (options.force || error.code === 'PROFILE_STALE_REV' || error.code === 'PROFILE_MAINTENANCE') throw error;
      if (route === 'proxy') {
        this.emit({ type: 'proxy-error', id: profile.id, message: '出口信息检测失败（语言/时区可能回退）：' + error.message });
      }
      return previousNetwork || null;
    }
  },
  applyResolvedLocale(profile, resolvedNetwork) {
    const network = resolvedNetwork || this.networkInfo.get(profile.id) || {
      countryCode: profile.exitCountryCode,
      timezone: profile.exitTimezone,
      latitude: profile.exitLatitude,
      longitude: profile.exitLongitude,
      ip: profile.exitIp,
    };
    const privacy = { ...(profile.privacy || {}) };
    const language = resolveProfileLanguage(profile, network);
    const resolvedTimezone = resolveProfileTimezone(profile, network);
    const tzMode = String(privacy.timezoneMode || 'ip').trim().toLowerCase();
    const next = {
      ...profile,
      language,
      privacy: {
        ...privacy,
        languageMode: privacy.languageMode || (privacy.langFromIp !== false ? 'ip' : (privacy.uiLanguage || 'profile')),
        langFromIp: (privacy.languageMode || 'ip') === 'ip' || privacy.langFromIp !== false,
      },
      exitIp: network.ip || profile.exitIp || '',
      exitCountryCode: network.countryCode || profile.exitCountryCode || '',
      exitTimezone: resolvedTimezone,
      exitLatitude: network.latitude ?? profile.exitLatitude,
      exitLongitude: network.longitude ?? profile.exitLongitude,
      exitCheckedAt: network.checkedAt || profile.exitCheckedAt,
      exitLatencyMs: network.latencyMs ?? profile.exitLatencyMs,
      exitNetworkType: network.networkType || profile.exitNetworkType,
    };
    if ((tzMode === 'ip' || tzMode === 'custom') && resolvedTimezone) {
      next.privacy = { ...next.privacy, timezone: resolvedTimezone };
    }
    const coords = normalizeCoordinates(network.latitude, network.longitude);
    if ((privacy.geoMode === 'ip' || privacy.geoMode === 'allow' || !privacy.geoMode) && coords.valid) {
      next.exitLatitude = coords.latitude;
      next.exitLongitude = coords.longitude;
    }
    return next;
  },
  async refreshVerifiedStartPage(observedTabs, profile, { signal } = {}) {
    const tabs = observedTabs.filter(tab => tab.webSocketDebuggerUrl && this.isStartPageUrl(tab.url));
    if (!tabs.length) return;
    const title = this.envWindowTitle(profile);
    for (const tab of tabs) {
      signal?.throwIfAborted();
      // A target can navigate after the snapshot. Touch only the verified URL.
      await cdp.call(tab.webSocketDebuggerUrl, 'Runtime.evaluate', {
        expression: `(() => {
          if (location.href !== ${JSON.stringify(tab.url)}) return;
          document.title = ${JSON.stringify(title)};
          if (typeof window.__openbrowserCollectFingerprint === 'function') window.__openbrowserCollectFingerprint('post-inject');
        })()`,
      }, { timeout: 3000, signal }).catch(() => {});
    }
  },
  async keepDefaultTab(port, startUrl, options = {}) {
    const { signal } = options;
    signal?.throwIfAborted();
    // Tabs whose URLs the engine opened as real start tabs (CLI positional args
    // for advanced.startUrls 2..N). keepDefaultTab closes every non-kept page;
    // without this list it tore down the extra start tabs seconds after the
    // engine opened them (multi-URL profiles from local API / RPA / cloud
    // import lost every start URL except the first).
    const keepUrls = (Array.isArray(options.keepUrls) ? options.keepUrls : [])
      .map((url) => String(url || '').trim())
      .filter(Boolean);
    const keepRawSet = new Set(keepUrls);
    const parsedKeepUrls = [];
    for (const keep of keepUrls) {
      try {
        const k = new URL(keep);
        parsedKeepUrls.push({
          host: k.host,
          path: k.pathname.replace(/\/+$/, ''),
          search: k.search,
        });
      } catch (_) {}
    }
    const isKeptUrl = (url) => {
      const value = String(url || '').trim();
      if (!value) return false;
      if (keepRawSet.has(value)) return true;
      // The keep-list holds the raw CLI arguments; the tab URL may have been
      // canonicalized by the time keepDefaultTab runs (http→https upgrade,
      // trailing slash, host casing). Compare on trimmed host+path so a
      // redirected extra start tab still survives the sweep.
      if (!parsedKeepUrls.length) return false;
      try {
        const u = new URL(value);
        const uPath = u.pathname.replace(/\/+$/, '');
        for (const k of parsedKeepUrls) {
          if (u.host === k.host && uPath === k.path && u.search === k.search) return true;
        }
      } catch (_) {}
      return false;
    };
    const values = await cdp.tabs(port, { signal });
    signal?.throwIfAborted();
    if (!values.length) {
      if (options.strict) throw new Error('启动标签页不可用');
      return;
    }
    const expected = String(startUrl || '').trim();
    const candidates = options.verifiedTargets ? values.filter(tab => options.verifiedTargets.has(tab.id)) : values;
    let keep = candidates.find(tab => this.isStartPageUrl(tab.url)) || candidates[0];
    if (!keep) throw new Error('没有完成指纹校验的启动标签页');
    const preferredId = keep?.id;
    if (expected && !options.prepareOnly) {
      try {
        await navigateStartupDocument(keep, expected, options);
      } catch (error) {
        signal?.throwIfAborted();
        if (options.strict) throw error;
      }
    }
    signal?.throwIfAborted();
    const after = options.prepareOnly ? values : await cdp.tabs(port, { signal }).catch(() => values);
    // Prefer: current start-page URL → same target we navigated → first tab.
    if (!options.prepareOnly) {
      keep = after.find((tab) => this.isStartPageUrl(tab.url))
        || after.find((tab) => preferredId && tab.id === preferredId)
        || after.find((tab) => isKeptUrl(tab.url))
        || after[0]
        || keep;
    }
    for (const tab of after) {
      signal?.throwIfAborted();
      if (tab.id === keep.id) continue;
      if (isKeptUrl(tab.url)) continue; // a start-URL tab the engine opened on purpose
      await cdp.closeTab(port, tab.id, { signal }).catch(() => {});
    }
    signal?.throwIfAborted();
    await cdp.activateTab(port, keep.id, { signal }).catch(() => {});
    signal?.throwIfAborted();
    return keep;
  },
  /**
   * OpenBrowser 原生启动页 URL：http://127.0.0.1:50326/?pid=...&id=...&name=...
   * 会话与网络信息由本引擎写入启动页服务，不依赖其它指纹浏览器。
   */
  async buildStartPageUrl(profile, root, browserName, extensionCount, fingerprintOverride = null) {
    let pageNetwork = this.networkInfo.get(profile.id) || null;
    const route = profileExitRoute.call(this, profile);
    if ((route === 'system') !== (pageNetwork?.route === 'system')) pageNetwork = null;
    // The welcome page fetches missing exit data after it renders.
    const timezone = fingerprintOverride
      ? (fingerprintOverride.timezone || '')
      : (profile.privacy?.timezoneMode === 'real' ? '' : (
        (profile.privacy?.timezoneMode === 'custom' ? profile.privacy.timezone : '')
        || profile.exitTimezone || pageNetwork?.timezone || ''));
    let fpForStart = fingerprintOverride;
    if (!fpForStart) {
      try {
        const engine = profile.engine === 'firefox' ? 'firefox' : 'chromium';
        const kernelVersion = await readKernelVersion(this, this.chooseBrowser(profile, engine));
        const configured = {
          ...profile,
          kernelVersion,
          hostScreen: profile.hostScreen ?? hostScreenSummary(),
          exitTimezone: timezone,
          exitLatitude: pageNetwork?.latitude ?? profile.exitLatitude,
          exitLongitude: pageNetwork?.longitude ?? profile.exitLongitude,
        };
        fpForStart = engine === 'firefox'
          ? require('../automation/firefox-fingerprint').buildFirefoxFingerprint(configured, kernelVersion)
          : buildFingerprint(configured);
      } catch (_) {
        fpForStart = null;
      }
    }
    const uaFromFp = fpForStart?.userAgent || profile.userAgent || '';
    try {
      const server = await this.ensureStartPage();
      const url = server.registerSession({
        ...profile,
        exitTimezone: timezone,
        exitIp: pageNetwork?.ip || (route !== 'system' && profile.exitIp) || '',
        exitCountryCode: pageNetwork?.countryCode || (route !== 'system' && profile.exitCountryCode) || '',
        userAgent: uaFromFp || profile.userAgent,
        group_name: profile.group_name || profile.groupName || '',
        privacy: {
          ...(profile.privacy || {}),
          // Prefer resolved fingerprint surfaces for welcome-page expected checks
          fingerprint: {
            ...(profile.privacy?.fingerprint || {}),
            hardwareConcurrency: fpForStart?.hardwareConcurrency ?? profile.privacy?.fingerprint?.hardwareConcurrency,
            deviceMemory: fpForStart?.deviceMemory ?? profile.privacy?.fingerprint?.deviceMemory,
          },
        },
      }, {
        timezone,
        network: pageNetwork,
        userAgent: uaFromFp || profile.userAgent,
        group_name: profile.group_name || profile.groupName || '',
        browserName,
        extensionCount,
        time: Math.floor(Date.now() / 1000),
        expectedFingerprint: fpForStart ? {
          kernelVersion: fpForStart.kernelVersion || '',
          language: (fpForStart.languages && fpForStart.languages[0]) || profile.language || '',
          userAgent: fpForStart.userAgent || uaFromFp,
          platform: fpForStart.platform || '',
          timezone,
          screenWidth: fpForStart.screen?.width || Number(profile.width) || null,
          screenHeight: fpForStart.screen?.height || Number(profile.height) || null,
          webrtc: String(profile.privacy?.webrtc || ''),
          canvas: String(fpForStart.canvas?.mode || profile.privacy?.canvas || ''),
          webgl: String(fpForStart.webgl?.mode || profile.privacy?.webgl || ''),
          webglVendor: fpForStart.webgl?.vendor || '',
          webglRenderer: fpForStart.webgl?.renderer || '',
          audio: String(fpForStart.audio?.mode || profile.privacy?.audio || ''),
          hardwareConcurrency: fpForStart.hardwareConcurrency,
          deviceMemory: fpForStart.deviceMemory,
        } : undefined,
      });
      await fsp.writeFile(
        path.join(root, 'openbrowser-start.url.txt'),
        url + '\n# OpenBrowser 原生启动页（非其它软件）\n',
        'utf8'
      ).catch(() => {});
      return url;
    } catch (error) {
      // 最后回退：写本地 HTML，仍标 OpenBrowser 原生
      const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
      const number = escape(profile.number || profile.name || profile.id);
      const name = escape(profile.name || number);
      const ip = escape(pageNetwork?.ip || (route !== 'system' && profile.exitIp) || '未检测');
      const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="openbrowser-native" content="1"><title>环境 ${number}</title>
<style>body{margin:0;font-family:system-ui,sans-serif;background:#12141a;color:#e8eaf0;display:grid;place-items:center;min-height:100vh}
.card{width:min(720px,94vw);background:#1c1f28;border-radius:14px;overflow:hidden;border:1px solid #2a3040;box-shadow:0 20px 50px rgba(0,0,0,.35)}
.brand{display:flex;align-items:center;gap:14px;padding:22px 22px 8px}
.badge{width:52px;height:52px;border-radius:14px;display:grid;place-items:center;font-size:22px;font-weight:800;color:#fff;background:linear-gradient(145deg,#2563eb,#1d4ed8)}
.head{background:linear-gradient(90deg,#1e3a5f,#243b55);color:#fff;text-align:center;padding:28px 16px;font-size:28px;font-weight:600;letter-spacing:.02em}
.body{padding:18px 22px 24px;line-height:1.8}.k{color:#8b93a7;display:inline-block;width:88px;text-align:right;margin-right:12px}</style></head>
<body><div class="card">
<div class="brand"><div class="badge">${number}</div><div><div style="font-size:18px;font-weight:700">环境 ${number}</div><div style="color:#8b93a7;font-size:12px">OpenBrowser · 本地环境标识</div></div></div>
<div class="head">${ip}</div><div class="body">
<div><span class="k">环境</span>环境 ${number}</div>
<div><span class="k">窗口名称</span>${name}</div>
<div><span class="k">说明</span>启动页服务异常：${escape(error.message)}（仍为 OpenBrowser 本地页）</div>
</div></div></body></html>`;
      const file = path.join(root, 'openbrowser-start.html');
      await fsp.writeFile(file, html, 'utf8');
      return toFileUrl(file);
    }
  },
  assignedExtensions(profileId) {
    const ids = this.assignments.get(profileId) || new Set();
    return [...ids].map((id) => this.extensions.get(id)).filter((item) => item && fs.existsSync(item.path));
  },
};
