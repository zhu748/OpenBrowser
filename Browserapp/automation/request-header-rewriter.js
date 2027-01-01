'use strict';

/**
 * Chromium canonical request-header rewriter.
 *
 * Extracted verbatim from engine.js: the wire-order table (JA4H/Akamai
 * defence), the RequestHeaderRewriter class that reorders and rewrites
 * request headers per persona, and the pure UA/timezone/language helpers it
 * shares with delivery evaluation. Transport and live-profile access are
 * supplied by the host; user-agent and url-access-policy own the pure parsing.
 */

const { runCancellable, matchesFailedLoad } = require('../network/cdp-operation');
const { buildUaProfile, cdpUserAgentOverride, buildAcceptLanguageHeader } = require('./user-agent');
const { compileUrlAccessPolicy, blockedPageHtml } = require('./url-access-policy');
const { NETWORK_INFO_FIELDS } = require('./fingerprint/delivery-probe');
const OPTIONAL_NETWORK_INFO_FIELDS = new Set(['type', 'downlinkMax']);
const { normalizeNetworkInformation, resolveDoNotTrackMode } = require('../shared/profile-values');
const ENDED_INTERCEPTION = /Invalid InterceptionId|No resource with given identifier|Target closed|Session (?:closed|with given id not found)|No session with given id/i;

const CHROMIUM_CANONICAL_HEADER_ORDER = Object.freeze([
  "host",
  "connection",
  "cache-control",
  "pragma",
  "sec-ch-ua",
  "sec-ch-ua-mobile",
  "sec-ch-ua-platform",
  "sec-ch-ua-arch",
  "sec-ch-ua-bitness",
  "sec-ch-ua-model",
  "sec-ch-ua-platform-version",
  "sec-ch-ua-full-version",
  "sec-ch-ua-full-version-list",
  "sec-ch-ua-form-factors",
  "sec-ch-ua-wow64",
  "upgrade-insecure-requests",
  "user-agent",
  "accept",
  "sec-fetch-site",
  "sec-fetch-mode",
  "sec-fetch-user",
  "sec-fetch-dest",
  "sec-fetch-storage-access",
  "referer",
  "origin",
  "accept-encoding",
  "accept-language",
  "cookie",
  "priority",
]);

const CHROMIUM_CANONICAL_HEADER_INDEX = Object.freeze(
  new Map(CHROMIUM_CANONICAL_HEADER_ORDER.map((name, i) => [name, i]))
);

class RequestHeaderRewriter {
  constructor(options = {}) {
    this.enabled = options.enabled !== false;
    this.logger = typeof options.logger === "function" ? options.logger : null;
    this.inFlight = new Set();
    this.inFlightBySession = new Map();
    this.operations = new Map();
    this.commandTimeout = Math.max(10, Math.min(10000, Number(options.commandTimeout) || 6000));
    this.onFatalError = options.onFatalError;
    this.destroyed = false;
    this.profile = options.profile || {};
    this.fingerprint = options.fingerprint || null;
    this.getPolicyProfile = typeof options.getPolicyProfile === 'function' ? options.getPolicyProfile : null;
    this.isInternalRequest = typeof options.isInternalRequest === 'function' ? options.isInternalRequest : null;
    this.refreshUrlPolicy();
    this.setPersona(options.profile, options.fingerprint);
  }

  refreshUrlPolicy(profile = this.getPolicyProfile ? this.getPolicyProfile() : this.profile) {
    const allow = String(profile?.advanced?.allowUrls || '');
    const block = String(profile?.advanced?.blockUrls || '');
    if (allow !== this.urlPolicyAllow || block !== this.urlPolicyBlock) {
      // Publish both only after successful validation; bad edits never become
      // an empty, permissive policy or replace the launch fingerprint.
      const policy = compileUrlAccessPolicy(profile);
      this.urlPolicy = policy;
      this.urlPolicyAllow = allow;
      this.urlPolicyBlock = block;
    }
    return this.urlPolicy;
  }

  setPersona(profile = {}, fingerprint = {}) {
    const fp = fingerprint || {};
    const prof = profile || {};
    const ua = fp.userAgent || prof.userAgent || "";
    const rawOs = String(fp.os || prof.os || fp.platform || prof.platform || "").toLowerCase();
    const osKey = rawOs.includes("win") ? "windows"
      : rawOs.includes("andr") ? "android"
      : rawOs.includes("mac") ? "macos"
      : rawOs.includes("ios") ? "ios"
      : rawOs.includes("lin") ? "linux"
      : (ua ? undefined : "windows");

    const platformNav = osKey === "windows" ? "Win32"
      : osKey === "android" ? "Linux armv8l"
      : osKey === "macos" ? "MacIntel"
      : osKey === "ios" ? "iPhone"
      : osKey === "linux" ? "Linux x86_64"
      : undefined;

    const uaProfile = fp.uaProfile || buildUaProfile({
      userAgent: ua,
      os: osKey,
      platformNav,
    });

    const langs = (Array.isArray(fp.languages) && fp.languages.length)
      ? fp.languages
      : (Array.isArray(prof.languages) && prof.languages.length)
        ? prof.languages
        : prof.language
          ? [prof.language]
          : [];

    const acceptLanguageHeader = buildAcceptLanguageHeader(langs) || uaProfile.language || "en-US,en;q=0.9";

    const override = cdpUserAgentOverride(uaProfile, acceptLanguageHeader);

    const meta = override.userAgentMetadata || {};
    const metaFormFactors = fp.formFactors || prof.formFactors || fp.clientHints?.formFactors || prof.clientHints?.formFactors || fp.form_factors || prof.form_factors;
    if (metaFormFactors && !meta.formFactors) {
      meta.formFactors = metaFormFactors;
    }

    this.nativeAcceptLanguageConfigured = Boolean(fp.nativeAcceptLanguageConfigured);
    const isIosPersona = osKey === "ios" || /iphone|ipad|ipod/i.test(uaProfile.userAgent || ua);
    this.supportsClientHints = !isIosPersona && Boolean(uaProfile.metadata && /(?:Chrome|Chromium|Edg)\//i.test(uaProfile.userAgent || ua));
    this.persona = {
      userAgent: override.userAgent || uaProfile.userAgent || ua,
      acceptLanguage: acceptLanguageHeader || override.acceptLanguage,
      platformNav: override.platform || uaProfile.platform || platformNav || "Win32",
      platform: meta.platform || uaProfile.metadata?.platform || (osKey === "android" ? "Android" : "Windows"),
      mobile: Boolean(meta.mobile),
      brands: meta.brands || [],
      metadata: meta,
    };

    if (Array.isArray(this.persona.brands) && this.persona.brands.length) {
      this.secChUa = this.persona.brands
        .map((b) => "\"" + b.brand + "\";v=\"" + b.version + "\"")
        .join(", ");
    } else {
      this.secChUa = "\"Chromium\";v=\"148\", \"Google Chrome\";v=\"148\"";
    }

    const fvl = this.persona.metadata?.fullVersionList;
    if (Array.isArray(fvl) && fvl.length) {
      this.secChUaFullVersionList = fvl
        .map((b) => "\"" + b.brand + "\";v=\"" + b.version + "\"")
        .join(", ");
    } else {
      const fv = this.persona.metadata?.fullVersion || "148.0.0.0";
      if (Array.isArray(this.persona.brands) && this.persona.brands.length) {
        this.secChUaFullVersionList = this.persona.brands
          .map((b) => "\"" + b.brand + "\";v=\"" + fv + "\"")
          .join(", ");
      } else {
        this.secChUaFullVersionList = "\"Chromium\";v=\"" + fv + "\", \"Google Chrome\";v=\"" + fv + "\"";
      }
    }
  }

  async _sendCommand(connection, method, params = {}, options = {}) {
    if (!connection) throw new Error("No CDP connection available");
    if (typeof connection.command === "function") {
      return connection.command(method, params, options);
    }
    if (typeof connection.call === "function") {
      return connection.call(method, params, options);
    }
    if (typeof connection.send === "function") {
      return connection.send(method, params, options);
    }
    throw new Error("Unsupported connection object (missing command/call/send)");
  }

  cleanupSession(sessionId) {
    if (!sessionId) return;
    const reqs = this.inFlightBySession.get(sessionId);
    if (reqs) {
      for (const rid of reqs) {
        this.operations.get(rid)?.abort();
        this.operations.delete(rid);
        this.inFlight.delete(rid);
      }
      this.inFlightBySession.delete(sessionId);
    }
  }

  cleanupFailedRequest(event) {
    for (const [key, state] of this.operations) {
      if (!matchesFailedLoad(state, event)) continue;
      this.operations.delete(key);
      this.inFlight.delete(key);
      const requests = this.inFlightBySession.get(state.sessionId);
      requests?.delete(key);
      if (requests?.size === 0) this.inFlightBySession.delete(state.sessionId);
      state.abort();
    }
  }

  destroy() {
    this.destroyed = true;
    for (const operation of this.operations.values()) operation.abort();
    this.operations.clear();
    this.inFlight.clear();
    this.inFlightBySession.clear();
  }

  handleEvent(event, connection, { interceptResponse = false } = {}) {
    if (this.destroyed || event?.method !== "Fetch.requestPaused" || !event.params) return;
    const { requestId, request, responseStatusCode, responseErrorReason } = event.params;
    const sessionId = event.sessionId;
    if (!requestId || responseStatusCode != null || responseErrorReason != null) return;
    const key = JSON.stringify([sessionId || '', requestId]);
    // Duplicate notifications must never resume a pending request with raw headers.
    if (this.inFlight.has(key)) return this.operations.get(key)?.promise;
    const operation = Object.assign(new AbortController(), {
      sessionId, networkId: event.params.networkId, resourceType: event.params.resourceType,
    });
    this.operations.set(key, operation);
    this.inFlight.add(key);
    if (sessionId) {
      if (!this.inFlightBySession.has(sessionId)) this.inFlightBySession.set(sessionId, new Set());
      this.inFlightBySession.get(sessionId).add(key);
    }
    const send = (method, params) => runCancellable(operation.signal, signal =>
      this._sendCommand(connection, method, params, { sessionId, timeout: this.commandTimeout, signal }),
      this.commandTimeout, `Request rewrite timeout: ${method}`);
    operation.promise = (async () => {
      try {
        const policy = this.refreshUrlPolicy();
        if (policy.active && !this.isInternalRequest?.(request?.url) && policy.blocks(request?.url)) {
          if (event.params.resourceType === 'Document') {
            await send('Fetch.fulfillRequest', { requestId, responseCode: 403,
              responseHeaders: [
                { name: 'Content-Type', value: 'text/html; charset=utf-8' },
                { name: 'Cache-Control', value: 'no-store' },
                { name: 'Content-Security-Policy', value: "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'" },
              ],
              body: Buffer.from(blockedPageHtml(request.url), 'utf8').toString('base64'),
            });
          } else await send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
        } else {
          const headers = this._rewriteHeaders(request);
          await send('Fetch.continueRequest', {
            requestId, ...(headers ? { headers } : {}), ...(interceptResponse ? { interceptResponse: true } : {}),
          });
        }
      } catch (error) {
        if (operation.signal.aborted || ENDED_INTERCEPTION.test(error.message)) return;
        try { this.logger?.({ type: 'request-rewrite-error', error: error.message }); } catch (_) {}
        try {
          await send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
        } catch (blockError) {
          // A detached session or an already completed request has no pause left to release.
          if (!operation.signal.aborted && !ENDED_INTERCEPTION.test(blockError.message)) {
            try { this.onFatalError?.(blockError); } catch (_) {}
          }
        }
      } finally {
        if (this.operations.get(key) === operation) {
          this.operations.delete(key);
          this.inFlight.delete(key);
          const requests = this.inFlightBySession.get(sessionId);
          requests?.delete(key);
          if (requests?.size === 0) this.inFlightBySession.delete(sessionId);
        }
      }
    })();
    return operation.promise;
  }

  _rewriteHeaders(request) {
    if (!this.enabled || !this.persona) return null;
    const url = String(request?.url || '');
    if (/^(chrome|chrome-extension|edge|edge-extension|devtools|data|blob|about|javascript|filesystem|view-source|isolated-app):/i.test(url)) return null;
    const reqHeaders = request?.headers || {};
    const method = String(request?.method || "GET").toUpperCase();

    // Filter WebSocket upgrades: modifying headers can break native WebSocket handshake
    let isWs = false;
    for (const [hk, hv] of Object.entries(reqHeaders)) {
      if (hk.toLowerCase() === "upgrade" && String(hv).toLowerCase() === "websocket") {
        isWs = true;
        break;
      }
    }
    if (isWs) {
      return null;
    }

    const otherHeaders = [];
    const existingKeys = new Set();
    const seenNames = new Set();
    const rawValues = new Map();
    let hasDuplicateHeader = false;
    let hasAnySecChUa = false;

    for (const [k, v] of Object.entries(reqHeaders)) {
      const lk = k.toLowerCase();
      existingKeys.add(lk);
      const sv = String(v);
      if (lk.startsWith("sec-ch-ua")) hasAnySecChUa = true;
      if (!rawValues.has(lk)) {
        rawValues.set(lk, sv);
      } else {
        hasDuplicateHeader = true;
      }
      // Strip all host User-Agent, Accept-Language, and any Client Hints (sec-ch-ua*)
      if (
        lk === "user-agent" ||
        lk === "accept-language" ||
        lk.startsWith("sec-ch-ua")
      ) {
        continue;
      }
      if (seenNames.has(lk)) continue;
      seenNames.add(lk);
      otherHeaders.push({ name: k, value: sv });
    }

    // Real iOS WebKit never implements or sends User-Agent Client Hints (sec-ch-ua*).
    // Sending sec-ch-ua-platform: "iOS" is an immediate adversarial red-team dead giveaway.
    const isIos = this.persona.platform === "iOS"
      || this.persona.platformNav === "iPhone"
      || this.persona.platformNav === "iPad"
      || /iphone|ipad|ipod|ios/i.test(this.persona.platformNav || "")
      || /iphone|ipad|ipod/i.test(this.persona.userAgent || "");

    const secChUaHeaders = [];
    if (!isIos && this.supportsClientHints) {
      if (this.secChUa && existingKeys.has("sec-ch-ua")) {
        secChUaHeaders.push({ name: "sec-ch-ua", value: this.secChUa });
      }
      if (existingKeys.has("sec-ch-ua-mobile")) secChUaHeaders.push({ name: "sec-ch-ua-mobile", value: this.persona.mobile ? "?1" : "?0" });
      if (this.persona.platform && existingKeys.has("sec-ch-ua-platform")) {
        secChUaHeaders.push({ name: "sec-ch-ua-platform", value: "\"" + this.persona.platform + "\"" });
      }

      // High-entropy User-Agent Client Hints (ONLY populated if server requested via Accept-CH)
      const meta = this.persona.metadata || {};

      if (existingKeys.has("sec-ch-ua-arch")) {
        const arch = meta.architecture !== undefined ? meta.architecture : (this.persona.platform === "Android" ? "" : "x86");
        secChUaHeaders.push({ name: "sec-ch-ua-arch", value: "\"" + arch + "\"" });
      }
      if (existingKeys.has("sec-ch-ua-bitness")) {
        const bitness = meta.bitness !== undefined ? meta.bitness : (this.persona.platform === "Android" ? "" : "64");
        secChUaHeaders.push({ name: "sec-ch-ua-bitness", value: "\"" + bitness + "\"" });
      }
      if (existingKeys.has("sec-ch-ua-model")) {
        const model = meta.model !== undefined ? meta.model : "";
        secChUaHeaders.push({ name: "sec-ch-ua-model", value: "\"" + model + "\"" });
      }
      if (existingKeys.has("sec-ch-ua-platform-version")) {
        const pv = meta.platformVersion !== undefined ? meta.platformVersion : "15.0.0";
        secChUaHeaders.push({ name: "sec-ch-ua-platform-version", value: "\"" + pv + "\"" });
      }
      if (existingKeys.has("sec-ch-ua-full-version")) {
        const fv = meta.fullVersion || meta.uaFullVersion || "148.0.0.0";
        secChUaHeaders.push({ name: "sec-ch-ua-full-version", value: "\"" + fv + "\"" });
      }
      if (existingKeys.has("sec-ch-ua-full-version-list")) {
        secChUaHeaders.push({ name: "sec-ch-ua-full-version-list", value: this.secChUaFullVersionList });
      }
      if (existingKeys.has("sec-ch-ua-form-factors")) {
        const ff = meta.formFactors || meta.form_factors;
        if (ff) {
          const val = Array.isArray(ff) ? ff.map((f) => "\"" + f + "\"").join(", ") : "\"" + ff + "\"";
          secChUaHeaders.push({ name: "sec-ch-ua-form-factors", value: val });
        } else if (this.persona.mobile) {
          secChUaHeaders.push({ name: "sec-ch-ua-form-factors", value: "\"Mobile\"" });
        }
      }
      if (existingKeys.has("sec-ch-ua-wow64")) {
        secChUaHeaders.push({ name: "sec-ch-ua-wow64", value: meta.wow64 ? "?1" : "?0" });
      }
    }

    let userAgentHeader = null;
    if (this.persona.userAgent) {
      userAgentHeader = { name: "User-Agent", value: this.persona.userAgent };
    }

    let acceptLanguageHeader = null;
    if (this.persona.acceptLanguage && (method !== "OPTIONS" || existingKeys.has("accept-language"))) {
      acceptLanguageHeader = { name: "Accept-Language", value: this.persona.acceptLanguage };
    }

    if (!hasDuplicateHeader) {
      const uaMatches = userAgentHeader
        ? rawValues.get("user-agent") === userAgentHeader.value
        : !existingKeys.has("user-agent");
      const langMatches = acceptLanguageHeader
        ? (rawValues.has("accept-language")
            ? rawValues.get("accept-language") === acceptLanguageHeader.value
            : Boolean(this.nativeAcceptLanguageConfigured))
        : !existingKeys.has("accept-language");
      let chMatches = true;
      if (hasAnySecChUa) {
        if (isIos || !this.supportsClientHints) {
          chMatches = false;
        } else {
          const expectedCh = new Map(secChUaHeaders.map((h) => [h.name.toLowerCase(), h.value]));
          for (const lk of existingKeys) {
            if (!lk.startsWith("sec-ch-ua")) continue;
            if (!expectedCh.has(lk) || rawValues.get(lk) !== expectedCh.get(lk)) {
              chMatches = false;
              break;
            }
          }
        }
      }
      if (uaMatches && langMatches && chMatches) {
        return null;
      }
    }

    const newHeaders = [...otherHeaders];
    if (secChUaHeaders.length > 0) {
      newHeaders.push(...secChUaHeaders);
    }
    if (userAgentHeader) {
      newHeaders.push(userAgentHeader);
    }
    if (acceptLanguageHeader) {
      newHeaders.push(acceptLanguageHeader);
    }

    const indexedHeaders = newHeaders.map((h, idx) => {
      const lk = (h && typeof h.name === "string") ? h.name.toLowerCase() : "";
      const canonicalRank = CHROMIUM_CANONICAL_HEADER_INDEX.has(lk)
        ? CHROMIUM_CANONICAL_HEADER_INDEX.get(lk)
        : (1000 + idx);
      return { header: h, rank: canonicalRank, originalIndex: idx };
    });

    indexedHeaders.sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      return a.originalIndex - b.originalIndex;
    });

    const sortedHeaders = indexedHeaders.map((item) => item.header);

    return sortedHeaders;
  }
}


function normalizePlatformFamily(str) {
  if (!str || typeof str !== 'string') return null;
  const s = str.trim().toLowerCase();
  if (s.includes('iphone') || s.includes('ipad') || s.includes('ipod') || s.includes('ios')) return 'ios';
  if (s.includes('mac') || s.includes('darwin')) return 'macos';
  if (s.includes('win')) return 'windows';
  if (s.includes('android')) return 'android';
  if (s.includes('linux') || s.includes('x11')) return 'linux';
  return s;
}

function detectUaPlatform(ua) {
  if (!ua || typeof ua !== 'string') return null;
  const s = ua.toLowerCase();
  if (s.includes('iphone') || s.includes('ipad') || s.includes('ipod') || s.includes('cpu os')) return 'ios';
  if (s.includes('windows nt') || s.includes('win64') || s.includes('wow64') || s.includes('windows')) return 'windows';
  if (s.includes('macintosh') || s.includes('mac os x') || s.includes('macos')) return 'macos';
  if (s.includes('android')) return 'android';
  if (s.includes('linux') || s.includes('x11')) return 'linux';
  return null;
}

function extractChromeMajor(ua) {
  if (!ua || typeof ua !== 'string') return null;
  const m = String(ua).match(/Chrome\/(\d+)/i);
  return m ? Number(m[1]) : null;
}

function extractGpuBrand(str) {
  if (!str || typeof str !== 'string') return null;
  const s = str.toLowerCase();
  if (s.includes('nvidia') || s.includes('geforce') || s.includes('quadro') || s.includes('rtx') || s.includes('gtx')) return 'nvidia';
  if (s.includes('apple') || /\bm[1-9]\b/i.test(s) || s.includes('apple m')) return 'apple';
  if (s.includes('amd') || s.includes('radeon')) return 'amd';
  if (s.includes('intel') || s.includes('iris') || s.includes('arc') || s.includes('uhd') || s.includes('hd graphics')) return 'intel';
  if (s.includes('qualcomm') || s.includes('adreno')) return 'qualcomm';
  if (s.includes('mali')) return 'mali';
  if (s.includes('swiftshader') || s.includes('llvmpipe')) return 'software';
  return null;
}

function normalizeTimezone(tz) {
  if (!tz || typeof tz !== 'string') return '';
  const text = tz.trim();
  if (/^(?:etc\/)?(?:gmt|utc|z)$/i.test(text)) return 'utc';
  try { return new Intl.DateTimeFormat('en', { timeZone: text }).resolvedOptions().timeZone.toLowerCase(); }
  catch (_) { return text.toLowerCase(); }
}

function extractPrimaryLanguage(val) {
  if (Array.isArray(val)) {
    for (const item of val) {
      const res = extractPrimaryLanguage(item);
      if (res) return res;
    }
    return null;
  }
  if (!val || typeof val !== 'string') return null;
  const first = val.split(/[,;]/)[0].trim();
  if (!first || first.toLowerCase() === 'system' || first.toLowerCase() === 'real') return null;
  return first.toLowerCase().replace(/_/g, '-');
}

// Regional formatting can include an implicit script (zh-CN / zh-Hans-CN).
// A bare language does not request any particular region.
function matchesRegionalLocale(primary, observed) {
  if (typeof observed !== 'string' || !observed || observed.length > 128) return false;
  if (primary === observed.toLowerCase()) return true;
  try {
    const desired = new Intl.Locale(primary);
    const actual = new Intl.Locale(observed);
    if (desired.language !== actual.language || (desired.region && desired.region !== actual.region)) return false;
    return (!desired.script && !desired.region) || desired.maximize().script === actual.maximize().script;
  } catch (_) { return false; }
}

function backgroundNetworkFlagsForProfile(profile) {
  const flags = [
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-client-side-phishing-detection',
    '--disable-domain-reliability',
    '--disable-breakpad',
    '--disable-hang-monitor',
    '--disable-ipc-flooding-protection',
    '--metrics-recording-only',
    '--no-pings',
    '--dns-prefetch-disable',
  ];
  if (profile?.advanced?.blockNotifications !== false) {
    flags.unshift('--disable-background-networking');
  }
  return flags;
}

function evaluateFingerprintDelivery(profile = {}, fingerprint = {}, liveProbe = null, options = {}) {
  const mismatches = [];
  const warnings = [];

  // A failed/empty probe cannot establish delivery.
  if (!liveProbe || liveProbe.probeError || (options.strict && (!liveProbe.userAgent || !liveProbe.platform))) {
    const message = liveProbe?.probeError ? ("探针返回异常: " + liveProbe.probeError) : "指纹探针缺少 UA 或平台数据";
    return { ok: false, mismatches: [{ field: 'probe', message }], warnings };
  }

  const privacy = profile?.privacy || {};

  // 2. Platform / OS verification
  const expectedPlatform = fingerprint?.platform || profile?.platform || '';
  const expectedOs = (options.strict
    ? fingerprint.os || fingerprint.uaProfile?.os || profile?.os
    : profile?.os || fingerprint.uaProfile?.os) || '';
  const expectedFamily = normalizePlatformFamily(expectedOs) || normalizePlatformFamily(expectedPlatform);
  const ios = expectedFamily === 'ios';

  if (expectedFamily && liveProbe.platform) {
    // Android Chromium uses a Linux-style Navigator platform. The exact
    // platform value is checked here and the Android UA and hints below.
    const androidPlatform = expectedFamily === 'android' && expectedPlatform === 'Linux armv8l'
      && liveProbe.platform === expectedPlatform;
    const liveFamily = androidPlatform ? 'android' : normalizePlatformFamily(liveProbe.platform);
    if (liveFamily && liveFamily !== expectedFamily) {
      mismatches.push({
        field: 'platform',
        expected: expectedFamily,
        actual: liveProbe.platform,
        message: "平台不符：期望 " + expectedFamily + " (" + (expectedPlatform || expectedOs) + ")，实际交付 " + liveProbe.platform,
      });
    }
  }
  if (options.strict && expectedPlatform && liveProbe.platform !== expectedPlatform && !mismatches.some((m) => m.field === 'platform')) {
    mismatches.push({ field: 'platform', expected: expectedPlatform, actual: liveProbe.platform, message: '实际 navigator.platform 与配置不一致' });
  }

  // 3. User-Agent verification (Key fragments: platform segment, Chrome major)
  const expectedUa = String(fingerprint?.userAgent || profile?.userAgent || '').trim();
  const liveUa = String(liveProbe.userAgent || '').trim();

  if (expectedUa && liveUa) {
    if (options.strict && expectedUa !== liveUa) {
      mismatches.push({ field: 'userAgent', expected: expectedUa, actual: liveUa, message: '实际 UA 与配置不一致' });
    }
    const expectedUaPlat = detectUaPlatform(expectedUa);
    const liveUaPlat = detectUaPlatform(liveUa);
    if (expectedUaPlat && liveUaPlat && expectedUaPlat !== liveUaPlat) {
      mismatches.push({
        field: 'userAgent.platform',
        expected: expectedUaPlat,
        actual: liveUaPlat,
        message: "UA 平台段不符：期望包含 " + expectedUaPlat + "，实际交付 " + liveUaPlat,
      });
    }

    const expectedMajor = extractChromeMajor(expectedUa);
    const liveMajor = extractChromeMajor(liveUa);
    if (expectedMajor != null && liveMajor != null && expectedMajor !== liveMajor) {
      mismatches.push({
        field: 'userAgent.chromeMajor',
        expected: expectedMajor,
        actual: liveMajor,
        message: "UA Chrome 主版本不符：期望 Chrome/" + expectedMajor + "，实际交付 Chrome/" + liveMajor,
      });
    }
  }

  // 4. navigator.userAgentData?.platform vs UA / configured platform
  if (liveProbe.uaDataPlatform) {
    const liveUaDataFamily = normalizePlatformFamily(liveProbe.uaDataPlatform);
    const uaOrConfigFamily = detectUaPlatform(expectedUa) || expectedFamily;
    if (uaOrConfigFamily && liveUaDataFamily && uaOrConfigFamily !== liveUaDataFamily) {
      mismatches.push({
        field: 'userAgentData.platform',
        expected: uaOrConfigFamily,
        actual: liveProbe.uaDataPlatform,
        message: "Client Hints 平台与 UA 不符：期望 " + uaOrConfigFamily + "，实际交付 " + liveProbe.uaDataPlatform,
      });
    }
  }

  const metadata = fingerprint.userAgentMetadata || fingerprint.uaProfile?.metadata;
  if (options.strict && metadata && /(?:Chrome|Chromium|Edg)\//i.test(expectedUa)) {
    const addHintMismatch = (field, expected, actual) => mismatches.push({
      field: `userAgentData.${field}`, expected, actual, message: `Client Hints ${field} 未按配置交付`,
    });
    if (liveProbe.secureContext === true && liveProbe.uaDataPresent !== true) {
      addHintMismatch('present', true, liveProbe.uaDataPresent);
    }
    if (liveProbe.uaDataPresent === true) {
      if (liveProbe.uaDataPlatform !== metadata.platform && !mismatches.some(m => m.field === 'userAgentData.platform')) {
        addHintMismatch('platform', metadata.platform, liveProbe.uaDataPlatform);
      }
      if (JSON.stringify(liveProbe.uaDataBrands) !== JSON.stringify(metadata.brands)) {
        addHintMismatch('brands', metadata.brands, liveProbe.uaDataBrands);
      }
      if (liveProbe.uaDataMobile !== metadata.mobile) addHintMismatch('mobile', metadata.mobile, liveProbe.uaDataMobile);
    }
    if (liveProbe.uaDataError) addHintMismatch('probe', 'success', liveProbe.uaDataError);
    const entropy = liveProbe.uaDataHighEntropy;
    if (options.probeHighEntropy !== false && liveProbe.secureContext === true && liveProbe.uaDataPresent === true && !entropy && !liveProbe.uaDataError) {
      addHintMismatch('probe', 'high-entropy result', entropy);
    }
    if (entropy && liveProbe.secureContext === true) {
      for (const key of ['architecture', 'bitness', 'model', 'platformVersion', 'wow64', 'fullVersionList']) {
        if (JSON.stringify(entropy[key]) !== JSON.stringify(metadata[key])) addHintMismatch(key, metadata[key], entropy[key]);
      }
      const expectedFull = metadata.uaFullVersion || metadata.fullVersion;
      if (entropy.uaFullVersion !== expectedFull) addHintMismatch('uaFullVersion', expectedFull, entropy.uaFullVersion);
    }
  }

  // 5. Timezone verification
  const isRealTimezone = privacy.timezoneMode === 'real' || profile?.timezoneMode === 'real';
  const expectedTz = String(options.strict && Object.hasOwn(fingerprint, 'timezone')
    ? (fingerprint.timezone || '')
    : (isRealTimezone ? '' : fingerprint?.timezone || profile?.exitTimezone || privacy.timezone || '')).trim();
  const liveTz = String(liveProbe.timezone || '').trim();
  if (expectedTz && (liveTz || options.strict) && expectedTz.toLowerCase() !== 'real'
      && expectedTz !== liveTz
      && normalizeTimezone(expectedTz) !== normalizeTimezone(liveTz)) {
    mismatches.push({
      field: 'timezone',
      expected: expectedTz,
      actual: liveTz,
      message: "时区不符：期望 " + expectedTz + "，实际交付 " + liveTz,
    });
  }

  // 6. WebGL Vendor & Renderer
  const webglMode = String((options.strict ? fingerprint.webgl?.mode : privacy.webgl || fingerprint.webgl?.mode) || '').toLowerCase();
  const webglMetaMode = String((options.strict ? fingerprint.webgl?.metaMode : privacy.webglMeta || fingerprint.webgl?.metaMode) || '').toLowerCase();
  const checkWebglMetadata = options.strict
    ? !['real', 'off'].includes(webglMetaMode)
    : !['real', 'off'].includes(webglMode) && !['real', 'off'].includes(webglMetaMode);
  const probedContexts = options.strict && liveProbe.webglContexts ? Object.entries(liveProbe.webglContexts) : [];
  for (const [type, context] of probedContexts) {
    if (context?.webglProbeFailed) warnings.push(`${type} 读取异常，仅校验已获取的图形信息`);
  }
  const webglContexts = probedContexts.filter(([, context]) => context?.webglContextPresent);

  if (options.strict && webglMode === 'blocked') {
    if (liveProbe.webglContextPresent === true || webglContexts.length) mismatches.push({
      field: 'webglContext', expected: false, actual: true, message: '配置已禁用 WebGL，但页面仍可创建上下文',
    });
  } else if (options.strict && webglMetaMode === 'blocked') {
    if (liveProbe.webglUnmasked === true || webglContexts.some(([, context]) => context.webglUnmasked === true)) mismatches.push({
      field: 'webglUnmasked', expected: false, actual: true, message: '配置已隐藏 WebGL 调试信息，但页面仍可读取',
    });
  } else if (checkWebglMetadata) {
    const liveRenderer = liveProbe.webglRenderer;
    const liveVendor = liveProbe.webglVendor;

    if (!liveRenderer && !liveVendor) {
      // No WebGL context (headless / no GPU) -> WARN ONLY
      warnings.push("WebGL 无可用上下文 (可能为无头环境或无GPU加速)，跳过 WebGL 交付校验");
    } else {
      const expectedRenderer = String(fingerprint?.webgl?.renderer || profile?.webglRenderer || '').trim();
      const expectedVendor = String(fingerprint?.webgl?.vendor || profile?.webglVendor || '').trim();

      if (options.strict && liveProbe.webglUnmasked === false && (expectedRenderer || expectedVendor)) {
        warnings.push('WebGL 调试扩展不可用，无法验证厂商和渲染器');
      }
      if ((expectedRenderer || expectedVendor) && !(options.strict && liveProbe.webglUnmasked === false)) {
        const expBrand = extractGpuBrand(expectedRenderer) || extractGpuBrand(expectedVendor);
        const liveBrand = extractGpuBrand(liveRenderer) || extractGpuBrand(liveVendor);

        if (expBrand && liveBrand && expBrand !== liveBrand) {
          mismatches.push({
            field: 'webgl',
            expected: expBrand + " (" + (expectedRenderer || expectedVendor) + ")",
            actual: liveBrand + " (" + (liveRenderer || liveVendor) + ")",
            message: "WebGL GPU 身份不符：期望 " + expBrand + "，实际交付 " + liveBrand,
          });
        }
        if (options.strict && liveProbe.webglUnmasked === true) {
          for (const [field, expected, actual] of [['webglRenderer', expectedRenderer, liveRenderer], ['webglVendor', expectedVendor, liveVendor]]) {
            if (liveProbe.webglProbeFailed && actual == null) continue;
            if (expected && expected !== actual) mismatches.push({ field, expected, actual, message: `${field} 未按配置交付` });
          }
        }
      }
    }
    if (webglContexts.length > 1) {
      const expectedRenderer = String(fingerprint.webgl?.renderer || profile.webglRenderer || '').trim();
      const expectedVendor = String(fingerprint.webgl?.vendor || profile.webglVendor || '').trim();
      for (const [type, context] of webglContexts.slice(1)) {
        if (!context.webglUnmasked) {
          warnings.push(`${type} 调试扩展不可用，无法验证厂商和渲染器`);
          continue;
        }
        for (const [key, expected] of [['webglRenderer', expectedRenderer], ['webglVendor', expectedVendor]]) {
          if (context.webglProbeFailed && context[key] == null) continue;
          if (expected && context[key] !== expected) mismatches.push({
            field: `${type}.${key}`, expected, actual: context[key], message: `${type} ${key} 未按配置交付`,
          });
        }
      }
    }
  }

  // 7. Languages (first language)
  // The language mode may arrive either as privacy.languageMode or as a profile.language
  // sentinel ('system'/'real'); a resolved profile.language value (e.g. 'ja-JP') must NOT be
  // treated as a mode. Recognise the mode from either source without letting a real value in.
  const profileLangField = String(profile?.language || '').trim().toLowerCase();
  const explicitLangMode = String(privacy.languageMode || '').trim().toLowerCase();
  const isSystemLanguage = explicitLangMode === 'system' || explicitLangMode === 'real'
    || profileLangField === 'system' || profileLangField === 'real';

  if (options.strict || !isSystemLanguage) {
    const expectedLang = extractPrimaryLanguage(fingerprint?.languages || profile?.language);
    const liveLang = extractPrimaryLanguage(liveProbe.languages || liveProbe.language);
    if (!isSystemLanguage && expectedLang) {
      const measured = ['dateLocale', 'numberLocale'].filter(key => Object.hasOwn(liveProbe, key));
      if (measured.some(key => !matchesRegionalLocale(expectedLang, liveProbe[key]))) {
        warnings.push('日期或数字的区域格式与首选语言不一致或无法读取');
      }
    }

    if (expectedLang && (liveLang || options.strict)) {
      if (expectedLang !== liveLang) {
        const expBase = expectedLang.split('-')[0];
        const liveBase = (liveLang || '').split('-')[0];
        if (options.strict || expBase !== liveBase) {
          mismatches.push({
            field: 'languages',
            expected: expectedLang,
            actual: liveLang,
            message: "首选语言不符：期望 " + expectedLang + "，实际交付 " + liveLang,
          });
        }
      }
    }
  }

  // 8. Hardware Concurrency & Device Memory (explicitly specified only)
  const rawCores = options.strict ? fingerprint.hardwareConcurrency : (privacy.cores ?? profile?.cores ?? privacy.fingerprint?.cores);
  const explicitCores = (rawCores !== '' && rawCores !== null && rawCores !== undefined) ? Number(rawCores) : NaN;
  if (Number.isFinite(explicitCores) && explicitCores > 0) {
    const liveCores = Number(liveProbe.hardwareConcurrency);
    if ((options.strict && !Number.isFinite(liveCores)) || (Number.isFinite(liveCores) && liveCores !== Math.round(explicitCores))) {
      mismatches.push({
        field: 'hardwareConcurrency',
        expected: Math.round(explicitCores),
        actual: liveCores,
        message: "CPU 核心数不符：期望 " + Math.round(explicitCores) + "，实际交付 " + liveCores,
      });
    }
  }

  const rawMemory = options.strict ? fingerprint.deviceMemory : (privacy.memory ?? profile?.memory ?? privacy.fingerprint?.memory);
  const explicitMemory = (rawMemory !== '' && rawMemory !== null && rawMemory !== undefined) ? Number(rawMemory) : NaN;
  // Initial opaque about:blank documents can legitimately lack secure-context APIs.
  const memoryGatedOff = liveProbe.deviceMemoryPresent === false && liveProbe.secureContext === false;
  if (Number.isFinite(explicitMemory) && explicitMemory > 0 && !memoryGatedOff && !(options.strict && ios)) {
    const liveMemory = Number(liveProbe.deviceMemory);
    if ((options.strict && !Number.isFinite(liveMemory)) || (Number.isFinite(liveMemory) && liveMemory !== Number(explicitMemory))) {
      mismatches.push({
        field: 'deviceMemory',
        expected: explicitMemory,
        actual: liveMemory,
        message: "设备内存不符：期望 " + explicitMemory + "GB，实际交付 " + liveMemory + "GB",
      });
    }
  }

  if (options.strict) {
    // Firefox and Chromium return different inactive values for this native preference.
    const configuredDnt = resolveDoNotTrackMode(privacy);
    const dntEnabled = fingerprint.doNotTrack === '1' || configuredDnt === 'on';
    if ((dntEnabled || configuredDnt === 'off') && (liveProbe.doNotTrack === '1') !== dntEnabled) {
      mismatches.push({ field: 'doNotTrack', expected: dntEnabled ? '1' : null, actual: liveProbe.doNotTrack,
        message: 'navigator.doNotTrack 未按配置交付' });
    }
    if (liveProbe.webdriver === true) {
      mismatches.push({ field: 'webdriver', expected: false, actual: true, message: 'navigator.webdriver 未按配置交付' });
    }
    if (ios) {
      for (const [field, present] of [['connection', Boolean(liveProbe.connection)],
        ['deviceMemory', liveProbe.deviceMemoryPresent], ['userAgentData', liveProbe.uaDataPresent]]) {
        if (present === true) {
          mismatches.push({ field, expected: false, actual: true, message: `iOS 页面意外暴露 ${field}` });
        }
      }
    } else if (fingerprint.connection && Object.hasOwn(liveProbe, 'connection') && !liveProbe.connection) {
      mismatches.push({ field: 'connection', expected: 'present', actual: null, message: '当前页面缺少待校验的 navigator.connection' });
    } else if (fingerprint.connection && liveProbe.connection) {
      const connection = normalizeNetworkInformation(fingerprint.connection);
      for (const key of NETWORK_INFO_FIELDS) {
        // Keep the native API shape: some platforms omit individual members.
        if (!Object.hasOwn(connection, key)
          || (OPTIONAL_NETWORK_INFO_FIELDS.has(key) && !Object.hasOwn(liveProbe.connection, key))) continue;
        const expected = connection[key], actual = liveProbe.connection[key];
        if (expected !== actual) mismatches.push({ field: 'connection.' + key, expected, actual,
          message: `navigator.connection.${key} 未按配置交付` });
      }
    }
    if (Array.isArray(fingerprint.languages) && fingerprint.languages.length) {
      const primary = extractPrimaryLanguage(fingerprint.languages);
      if (Object.hasOwn(liveProbe, 'language') && extractPrimaryLanguage(liveProbe.language) !== primary) {
        mismatches.push({ field: 'language', expected: primary, actual: liveProbe.language, message: 'navigator.language 未按配置交付' });
      }
      const expected = fingerprint.languages.map((entry) => String(entry).toLowerCase());
      const actual = Array.isArray(liveProbe.languages) ? liveProbe.languages.map((entry) => String(entry).toLowerCase()) : [];
      if (JSON.stringify(expected) !== JSON.stringify(actual) && !mismatches.some((m) => m.field === 'languages')) {
        mismatches.push({ field: 'languages', expected, actual, message: '语言列表未按配置交付' });
      }
    }
    for (const [field, expected] of [['screenWidth', fingerprint.screen?.width], ['screenHeight', fingerprint.screen?.height], ['devicePixelRatio', fingerprint.screen?.devicePixelRatio]]) {
      if (expected != null && Number(liveProbe[field]) !== Number(expected)) {
        mismatches.push({ field, expected, actual: liveProbe[field], message: `${field} 未按配置交付` });
      }
    }
    if (Object.hasOwn(liveProbe, 'screenWorkArea')) {
      for (const key of ['availWidth', 'availHeight', 'availLeft', 'availTop']) {
        const expected = fingerprint.screen?.[key], actual = liveProbe.screenWorkArea?.[key];
        if (expected != null && actual !== expected) {
          mismatches.push({ field: `screen.${key}`, expected, actual, message: `screen.${key} 未按配置交付` });
        }
      }
    }
    if (fingerprint.vendor != null && liveProbe.vendor !== fingerprint.vendor) {
      mismatches.push({ field: 'vendor', expected: fingerprint.vendor, actual: liveProbe.vendor, message: 'navigator.vendor 未按配置交付' });
    }
  }
  return {
    ok: mismatches.length === 0,
    mismatches,
    warnings,
  };
}


module.exports = {
  RequestHeaderRewriter,
  normalizePlatformFamily,
  detectUaPlatform,
  normalizeTimezone,
  backgroundNetworkFlagsForProfile,
  evaluateFingerprintDelivery,
};
