"use strict";

const { assertProfileId } = require("../automation/isolation");
const { normalizeIpLookupChannel } = require('../network/proxy-config');
const { isNoCredentialProxy } = require('../shared/proxy-redact');
const { profileProxyAssociation, normalizedProxyAssociationId } = require("./proxy-helpers");
const { normalizeCoordinates, normalizeGeolocationAccuracy, resolveDoNotTrackMode, normalizeBatterySnapshot, normalizeNetworkInformation, normalizeNetworkConditions,
  normalizeHardwareConcurrency, normalizeDeviceMemory, normalizeStabilitySettings,
  DEVICE_MEMORY_TIERS, MAX_FINGERPRINT_DPR, toFiniteNumber: finite } = require("../shared/profile-values");
const { normalizeLanguageTags } = require('../automation/locale-from-country');

const { fingerprintVersion } = require("../automation/fingerprint/generation");
const { normalizeGeneratedFirefoxUa } = require('../automation/firefox-ua-policy');

const MAX_PROFILE_PROXY_LENGTH = 64 * 1024;
const MAC_PATTERN = /^[0-9A-F]{2}(:[0-9A-F]{2}){5}$/;
const IPV4_PATTERN = /^(\d{1,3}\.){3}\d{1,3}$/;
const MOBILE_OS_PATTERN = /^(android|ios|iphone|ipad|ipod)$/i;
const MEMORY_ALLOWED_TIERS = Object.freeze([0, ...DEVICE_MEMORY_TIERS, 6]);
const ENGINE_MODES = Object.freeze(["chromium", "firefox"]);
const SYSTEM_PROXY_MODES = Object.freeze(["global", "use", "off"]);
const TLS_PROFILE_MODES = Object.freeze(["auto", "chrome", "chrome_legacy", "node", "off"]);
const WEBRTC_MODES = Object.freeze(["proxy", "disabled", "real"]);
const FP_WEBRTC_MODES = Object.freeze(["real", "proxy", "disabled"]);
const TIMEZONE_MODES = Object.freeze(["ip", "real", "custom"]);
const GEO_MODES = Object.freeze(["ip", "disabled", "custom", "prompt", "allow"]);
const GEO_PERMISSIONS = Object.freeze(["prompt", "allow", "deny"]);
const FONT_MODES = Object.freeze(["default", "custom"]);
const DEVICE_PROFILE_MODES = Object.freeze(["default", "persona"]);
const TRINARY_MODES = Object.freeze(["real", "noise", "blocked"]);
const WEBGL_META_MODES = Object.freeze(["noise", "custom", "real", "blocked"]);
const WEBGPU_MODES = Object.freeze(["real", "blocked", "webgl"]);
const AUDIO_MODES = Object.freeze(["real", "noise", "muted"]);
const MEDIA_MODES = Object.freeze(["real", "blocked", "noise"]);
const MEDIA_DEVICE_MODES = Object.freeze(["real", "noise", "empty"]);
const MEDIA_KIND_MODES = Object.freeze(["audioinput", "videoinput", "audiooutput"]);
const STABILITY_MODES = Object.freeze(["off", "auto", "force"]);
const REAL_NOISE_MODES = Object.freeze(["real", "noise"]);
const SPEECH_MODES = Object.freeze(["real", "blocked", "noise"]);
const FP_SPEECH_MODES = Object.freeze(["real", "noise", "blocked"]);
const DEVICE_NAME_MODES = Object.freeze(["noise", "custom", "real"]);
const MAC_MODES = Object.freeze(["real", "custom"]);
const HW_ACCEL_MODES = Object.freeze(["on", "off"]);
const WINDOW_POS_MODES = Object.freeze(["tl", "tm", "tr", "ml", "mm", "mr", "bl", "bm", "br"]);
const SEARCH_ENGINE_MODES = Object.freeze(["google", "bing", "yahoo", "yandex", "duckduckgo"]);
const IP_CHANGE_POLICIES = Object.freeze(["patch", "notify", "stop"]);
const TAB_MODES = Object.freeze(["fixed", "restore"]);
const TRI_FLAG_CODES = Object.freeze(["0", "1", "2"]);
const BITNESS_MODES = Object.freeze(["", "32", "64"]);
const FP_BITNESS_MODES = Object.freeze(["32", "64"]);
const NETWORK_TYPE_MODES = Object.freeze(["ethernet", "wifi"]);
const EFFECTIVE_TYPE_MODES = Object.freeze(["slow-2g", "2g", "3g", "4g"]);
const BLUETOOTH_MODES = Object.freeze(["real", "blocked"]);
const SSL_VERSION_MODES = Object.freeze(["tls1.2", "tls1.3"]);

function allowed(candidate, values, fallback) {
  const s = String(candidate || "");
  return values.includes(s) ? s : fallback;
}

function parseLimitedOption(candidate, values) {
  const val = finite(candidate);
  return values.includes(val) ? val : null;
}

function clampScaleFactor(value, maxScale = 5) {
  const n = finite(value);
  return n > 0 ? Math.min(maxScale, Math.max(0.5, Math.round(n * 100) / 100)) : null;
}

function normalizeMacAddress(value) {
  const s = String(value || "").trim().toUpperCase().replace(/-/g, ":");
  return MAC_PATTERN.test(s) ? s : "";
}

function normalizePrivacyHostList(raw, cap) {
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item || "").trim().toLowerCase()).filter(Boolean).slice(0, cap);
  }
  if (typeof raw === "string") {
    return raw.split(/[\r\n,;\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean).slice(0, cap);
  }
  return null;
}

function str(v, cap) {
  if (v === undefined || v === null) return undefined;
  const s = String(v).replace(/[\r\n]/g, " ").trim();
  return s ? s.slice(0, cap) : undefined;
}

function bool(v) {
  return typeof v === "boolean" ? v : undefined;
}

function intInRange(v, min, max) {
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max ? Math.round(n) : undefined;
}

function oneOf(v, list) {
  return list.includes(v) ? v : undefined;
}

function strList(v, capEntries, capEach) {
  const arr = Array.isArray(v) ? v : (typeof v === "string" ? v.split(/[\n,，;；]+/) : null);
  if (!arr) return undefined;
  const out = arr
    .map((s) => String(s).replace(/[\r\n]/g, "").trim()).filter(Boolean)
    .slice(0, capEntries).map((s) => s.slice(0, capEach));
  return out.length ? out : undefined;
}

function lowerStrList(v, capEntries, capEach) {
  const arr = strList(v, capEntries, capEach);
  return arr ? arr.map((s) => s.toLowerCase()) : undefined;
}

function intSeed(value, round = true) {
  const number = finite(value);
  if (number === null) return undefined;
  const mark = round ? Math.round(number) : number;
  return mark === 0 ? undefined : mark;
}

function batteryObject(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  if (finite(v.level) === null) return undefined;
  return normalizeBatterySnapshot(v);
}

function hintBool(value) {
  return value === true || value === '1' || value === 1 ? true
    : value === false || value === '0' || value === 0 ? false : undefined;
}

function clientHintsOf(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const out = {};
  const put = (k, val) => { if (val !== undefined) out[k] = val; };
  put("os", str(v.os, 40));
  put("architecture", str(v.architecture, 40));
  put("platform_version", str(v.platform_version, 40));
  put("platformVersion", str(v.platformVersion, 40));
  put("ua_full_version", str(v.ua_full_version, 80));
  put("deviceModel", str(v.deviceModel, 120));
  put("chromeMajor", intInRange(v.chromeMajor, 1, 999));
  put("model", str(v.model, 120));
  put("mobile", hintBool(v.mobile));
  put("wow64", hintBool(v.wow64));
  put("bitness", oneOf(v.bitness, BITNESS_MODES));
  return Object.keys(out).length ? out : undefined;
}

function webgpuObject(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const out = {};
  const vendor = str(v.vendor, 40);
  const architecture = str(v.architecture, 40);
  if (vendor !== undefined) out.vendor = vendor;
  if (architecture !== undefined) out.architecture = architecture;
  return Object.keys(out).length ? out : undefined;
}

function mediaDevicesArray(v) {
  if (!Array.isArray(v)) return undefined;
  const out = v.slice(0, 8).map((d) => {
    if (!d || typeof d !== "object") return null;
    const kind = oneOf(d.kind, MEDIA_KIND_MODES);
    if (!kind) return null;
    return {
      kind,
      label: String(d.label || "").replace(/[\r\n]/g, " ").slice(0, 200),
      deviceId: String(d.deviceId || "").replace(/[\r\n]/g, "").slice(0, 64),
      groupId: String(d.groupId || "").replace(/[\r\n]/g, "").slice(0, 64),
    };
  }).filter(Boolean);
  return out.length ? out : undefined;
}

function mediaLabelsObject(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const out = {};
  for (const k of MEDIA_KIND_MODES) {
    const s = str(v[k], 200);
    if (s !== undefined) out[k] = s;
  }
  return Object.keys(out).length ? out : undefined;
}

function networkObject(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const out = {};
  const type = oneOf(v.type, NETWORK_TYPE_MODES); if (type) out.type = type;
  const et = oneOf(v.effectiveType, EFFECTIVE_TYPE_MODES); if (et) out.effectiveType = et;
  const dl = finite(v.downlink);
  if (dl !== null) out.downlink = dl;
  const rtt = finite(v.rtt); if (rtt !== null) out.rtt = rtt;
  const maximum = finite(v.downlinkMax); if (maximum !== null && maximum >= 0) out.downlinkMax = Math.min(1000000, maximum);
  if (typeof v.saveData === 'boolean') out.saveData = v.saveData;
  return Object.keys(out).length ? normalizeNetworkInformation(out) : undefined;
}

function profileTimestamp(value) {
  const milliseconds = typeof value === 'string' && value.length <= 40 ? Date.parse(value) : NaN;
  return Number.isFinite(milliseconds) ? new Date(milliseconds).toISOString() : undefined;
}

function sanitizeProfile(value) {
  if (!value || typeof value !== "object" || typeof value.id !== "string" || typeof value.name !== "string") throw new Error("Invalid profile");
  const id = assertProfileId(value.id);
  const cookies = String(value.cookies || "");
  if (cookies.length > 500000) throw Object.assign(new Error("Cookie 内容超过 500000 字符，本次未写入"), { code: "PROFILE_COOKIES_TOO_LARGE" });
  const privacyValue = value.privacy && typeof value.privacy === "object" ? value.privacy : {};
  const dntMode = resolveDoNotTrackMode(privacyValue);
  const stability = normalizeStabilitySettings({ hamming: privacyValue.stabilityHamming,
    maxWidth: privacyValue.stabilityMaxWidth, maxHeight: privacyValue.stabilityMaxHeight, square: privacyValue.stabilitySquare });
  const advancedValue = value.advanced && typeof value.advanced === "object" ? value.advanced : {};
  const rawSessionFilters = advancedValue.sessionStorages ?? '';
  const sessionFilters = typeof rawSessionFilters === 'string' ? rawSessionFilters.trim() : JSON.stringify(rawSessionFilters);
  if (typeof sessionFilters !== 'string' || sessionFilters.length > 200000) throw new Error('Session Storage 筛选配置无效或过长');
  const legacyImageKB = value.prefs?.roxy?.forbidImage === false ? Number(value.prefs.roxy.forbiddenPictureSize) || 0 : 0;
  const imageMaxBytes = Math.min(8 * 1024 * 1024, Math.max(0, Math.floor(Number(advancedValue.imageMaxBytes ?? (legacyImageKB * 1024)) || 0)));
  const proxyMetaValue = value.proxyMeta && typeof value.proxyMeta === "object" ? value.proxyMeta : {};
  const platformValue = value.platform && typeof value.platform === "object" ? value.platform : {};
  const fingerprintValue = value.fingerprint && typeof value.fingerprint === "object"
    ? value.fingerprint
    : (privacyValue.fingerprint && typeof privacyValue.fingerprint === "object" ? privacyValue.fingerprint : null);
  const width = Math.min(7680, Math.max(640, Number(value.width) || 1280));
  const height = Math.min(4320, Math.max(480, Number(value.height) || 820));
  const number = Number.parseInt(value.number, 10);
  const cpuCandidate = privacyValue.cores === "" || privacyValue.cores === null || privacyValue.cores === undefined
    ? fingerprintValue?.cores
    : privacyValue.cores;
  const memoryCandidate = privacyValue.memory === "" || privacyValue.memory === null || privacyValue.memory === undefined
    ? fingerprintValue?.memory
    : privacyValue.memory;
  const cores = finite(cpuCandidate) === 0 ? 0 : normalizeHardwareConcurrency(cpuCandidate);
  // navigator.deviceMemory is spec-quantised (0.25/0.5/1/2/4/8) and capped at 8;
  // 16 was briefly accepted during the RoxyBrowser parity sweep but no real Chrome
  // reports it — a single read identifies the profile as spoofed. Keep the cap at 8.
  const memory = parseLimitedOption(memoryCandidate, MEMORY_ALLOWED_TIERS);
  // Accept the same switch list after a save/load round trip.
  const customArgs = String(privacyValue.customArgs || "")
    .split(/[;\r\n]+/)
    .flatMap((entry) => {
      const tokens = entry.trim().split(/\s+/);
      return tokens.every((token) => /^--[a-z0-9][a-z0-9._-]*(=[^\s;'"]{0,500})?$/i.test(token)) ? tokens : [];
    })
    .join(" ")
    .slice(0, 2000);
  const mac = normalizeMacAddress(privacyValue.mac);
  const rawProxy = String(value.proxy || "").trim();
  if (rawProxy.length > MAX_PROFILE_PROXY_LENGTH) throw new Error("Proxy URL is too long");
  const networkMode = value.networkMode === "proxy" ? "proxy"
    : value.networkMode === "direct" || !rawProxy || isNoCredentialProxy(rawProxy) ? "direct" : "proxy";
  const effectiveStartUrl = String(value.startUrl || platformValue.startUrl || advancedValue.startUrls || "").split(/\r?\n/, 1)[0].trim().slice(0, 2000);
  const proxyAssociation = profileProxyAssociation(value);
  const proxyId = networkMode === "direct" ? null : normalizedProxyAssociationId(proxyAssociation.value);
  const location = normalizeCoordinates(privacyValue.latitude, privacyValue.longitude);
  const exitLocation = normalizeCoordinates(value.exitLatitude, value.exitLongitude);
  const tzRaw = String(privacyValue.timezone || "").trim();
  const tlsChromeMajorNum = Number(proxyMetaValue.tlsChromeMajor);
  const heapRaw = advancedValue.jsHeapMax;
  const jsHeapMax = heapRaw === true ? 4096 : (() => {
    const n = Number(heapRaw);
    return Number.isFinite(n) && n > 0 ? Math.min(16384, Math.max(256, Math.round(n))) : null;
  })();

  return normalizeGeneratedFirefoxUa({
    id,
    number: Number.isInteger(number) && number > 0 ? number : null,
    trashed: Boolean(value.trashed),
    trashedAt: value.trashedAt ? String(value.trashedAt).slice(0, 40) : null,
    createdAt: profileTimestamp(value.createdAt),
    updatedAt: profileTimestamp(value.updatedAt),
    name: value.name.slice(0, 100),
    title: String(value.title || value.displayName || "").slice(0, 120),
    startUrl: effectiveStartUrl,
    browser: "Google Chrome",
    // Kernel family per profile: 'chromium' (default) or 'firefox'. Falls back
    // inside profileEngine() when unset, so legacy profiles never carry it.
    engine: allowed(value.engine, ENGINE_MODES, "chromium"),
    os: String(value.os || value.fingerprint?.os || value.privacy?.fingerprint?.os || "Windows").slice(0, 40),
    // Roxy 对齐：系统版本 / 内核版本（内核 'latest' = 保持最新）
    osVersion: String(value.osVersion || "").slice(0, 40),
    engineVersion: String(value.engineVersion || "").slice(0, 40),
    favorite: Boolean(value.favorite),
    lastOpenedAt: value.lastOpenedAt ? String(value.lastOpenedAt).slice(0, 40) : null,
    location: String(value.location || "Local").slice(0, 80),
    networkMode,
    proxy: networkMode === "direct" ? "Direct" : rawProxy,
    proxyId,
    tag: String(value.tag || "").slice(0, 40),
    groupId: String(value.groupId || "").slice(0, 64),
    group_name: String(value.group_name || value.groupName || "").slice(0, 40),
    language: String(value.language || "en-US").slice(0, 20),
    width,
    height,
    deviceScaleFactor: clampScaleFactor(value.deviceScaleFactor, 5),
    userAgent: String(value.userAgent || "").replace(/[\r\n]/g, " ").slice(0, 1000),
    fingerprintVersion: fingerprintVersion(value.fingerprintVersion),
    fingerprintSeed: String(value.fingerprintSeed || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128),
    cookies,
    note: String(value.note || "").slice(0, 2000),
    exitIp: String(value.exitIp || "").slice(0, 80),
    exitCountryCode: String(value.exitCountryCode || "").slice(0, 4),
    exitTimezone: String(value.exitTimezone || "").slice(0, 100),
    exitLatitude: exitLocation.latitude,
    exitLongitude: exitLocation.longitude,
    exitCheckedAt: String(value.exitCheckedAt || "").slice(0, 40),
    exitLatencyMs: finite(value.exitLatencyMs),
    exitNetworkType: String(value.exitNetworkType || "").slice(0, 40),
    platform: {
      type: String(platformValue.type || "other").slice(0, 40),
      startUrl: effectiveStartUrl,
      name: String(platformValue.name || "").slice(0, 120),
      username: String(platformValue.username || "").slice(0, 200),
      password: String(platformValue.password || "").slice(0, 500),
      totpSecret: String(platformValue.totpSecret || platformValue.otp || "").slice(0, 200),
      // Roxy 对齐：多账号行（首账号即主账号字段，这里只做上限与字段清洗）
      accounts: Array.isArray(platformValue.accounts)
        ? platformValue.accounts.slice(0, 20).map((acc) => ({
          ...(typeof acc?.accountId === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(acc.accountId) ? { accountId: acc.accountId } : {}),
          ...(acc?.url != null ? { url: String(acc.url).replace(/[\r\n]/g, '').slice(0, 2000) } : {}),
          username: String(acc?.username || "").slice(0, 200),
          password: String(acc?.password || "").slice(0, 500),
          totpSecret: String(acc?.totpSecret || acc?.otp || "").slice(0, 200),
        }))
        : [],
    },
    proxyMeta: {
      proxyId,
      ipChannel: normalizeIpLookupChannel(proxyMetaValue.ipChannel ?? proxyMetaValue.ip_channel),
      refreshUrl: String(proxyMetaValue.refreshUrl ?? proxyMetaValue.refresh_url ?? "").slice(0, 1000),
      checkOnStart: Boolean(proxyMetaValue.checkOnStart),
      refreshOnStart: Boolean(proxyMetaValue.refreshOnStart),
      extractMode: proxyMetaValue.extractMode === "always" ? "always" : "onInvalid",
      systemProxy: allowed(proxyMetaValue.systemProxy, SYSTEM_PROXY_MODES, "global"),
      directBypass: Boolean(proxyMetaValue.directBypass),
      bypassList: String(proxyMetaValue.bypassList || "").slice(0, 4000),
      apiExtractUrl: String(proxyMetaValue.apiExtractUrl || "").slice(0, 2000),
      backupProxies: Array.isArray(proxyMetaValue.backupProxies)
        ? proxyMetaValue.backupProxies.map((item) => String(item || "").trim()).filter(Boolean).slice(0, 8)
        : (typeof proxyMetaValue.backupProxies === "string"
          ? String(proxyMetaValue.backupProxies).split(/[\r\n,;]+/).map((s) => s.trim()).filter(Boolean).slice(0, 8)
          : []),
      fillFingerprint: proxyMetaValue.fillFingerprint !== false,
      requireReady: true,
      notReadyPolicy: "block",
      allowDirectFallback: false,
      tlsProfile: allowed(proxyMetaValue.tlsProfile, TLS_PROFILE_MODES, "auto"),
      tlsChromeMajor: Number.isFinite(tlsChromeMajorNum) && tlsChromeMajorNum >= 1 && tlsChromeMajorNum <= 999 ? Math.round(tlsChromeMajorNum) : null,
    },
    privacy: {
      webrtc: allowed(privacyValue.webrtc, WEBRTC_MODES, "proxy"),
      timezoneMode: allowed(privacyValue.timezoneMode, TIMEZONE_MODES, "ip"),
      timezone: /^[A-Za-z0-9_+/-]{1,100}$/.test(tzRaw) ? tzRaw : "",
      geoMode: allowed(privacyValue.geoMode, GEO_MODES, "ip"),
      // Roxy 对齐：地理位置提示（询问/允许/禁止）与来源（基于IP匹配/自定义）分离；
      // 旧 profile 的 geoMode=disabled/prompt 折算进 geoPermission，geoMode 继续供引擎读取。
      geoPermission: privacyValue.geoMode === "disabled" ? "deny"
        : (allowed(privacyValue.geoPermission, GEO_PERMISSIONS, "") || (privacyValue.geoMode === "prompt" ? "prompt" : "allow")),
      latitude: location.latitude,
      longitude: location.longitude,
      accuracy: normalizeGeolocationAccuracy(privacyValue.accuracy),
      uiLanguage: String(privacyValue.uiLanguage || "profile").slice(0, 20),
      langFromIp: privacyValue.langFromIp !== false,
      languageMode: String(privacyValue.languageMode || (privacyValue.langFromIp !== false ? "ip" : (privacyValue.uiLanguage || "profile"))).slice(0, 20),
      timezoneFromIp: privacyValue.timezoneFromIp !== false,
      geoFromIp: privacyValue.geoFromIp !== false,
      fontMode: allowed(privacyValue.fontMode, FONT_MODES, "default"),
      fontSize: Math.min(36, Math.max(9, Number(privacyValue.fontSize) || 16)),
      deviceProfile: allowed(privacyValue.deviceProfile, DEVICE_PROFILE_MODES, "default"),
      canvas: allowed(privacyValue.canvas, TRINARY_MODES, "noise"),
      webgl: allowed(privacyValue.webgl, TRINARY_MODES, "noise"),
      webglMeta: allowed(privacyValue.webglMeta, WEBGL_META_MODES, "noise"),
      webgpu: allowed(privacyValue.webgpu, WEBGPU_MODES, "webgl"),
      audio: allowed(privacyValue.audio, AUDIO_MODES, "noise"),
      media: allowed(privacyValue.media, MEDIA_MODES, "real"),
      mediaDevices: allowed(privacyValue.mediaDevices, MEDIA_DEVICE_MODES, privacyValue.media === "blocked" ? "empty" : "noise"),
      mediaLabels: privacyValue.mediaLabels && typeof privacyValue.mediaLabels === "object" ? {
        audioinput: String(privacyValue.mediaLabels.audioinput || privacyValue.mediaLabels.input || "").slice(0, 200),
        videoinput: String(privacyValue.mediaLabels.videoinput || privacyValue.mediaLabels.video || "").slice(0, 200),
        audiooutput: String(privacyValue.mediaLabels.audiooutput || privacyValue.mediaLabels.output || "").slice(0, 200),
      } : null,
      battery: allowed(privacyValue.battery, TRINARY_MODES, "noise"),
      batterySnapshot: normalizeBatterySnapshot(privacyValue.batterySnapshot),
      webrtcPolicy: privacyValue.webrtc === "disabled" ? 0 : (privacyValue.webrtc === "real" ? 1 : 3),
      stabilityMode: allowed(privacyValue.stabilityMode, STABILITY_MODES, "auto"),
      stabilityHamming: stability.hamming,
      stabilityMaxWidth: stability.maxWidth,
      stabilityMaxHeight: stability.maxHeight,
      stabilitySquare: stability.square,
      stabilityHosts: normalizePrivacyHostList(privacyValue.stabilityHosts, 800),
      stabilitySkipHosts: normalizePrivacyHostList(privacyValue.stabilitySkipHosts, 200),
      clientRects: allowed(privacyValue.clientRects, REAL_NOISE_MODES, "noise"),
      speech: allowed(privacyValue.speech, SPEECH_MODES, "noise"),
      deviceNameMode: allowed(privacyValue.deviceNameMode, DEVICE_NAME_MODES, "noise"),
      deviceName: String(privacyValue.deviceName || "").slice(0, 120),
      dnt: dntMode === 'on',
      dntMode,
      networkConditions: normalizeNetworkConditions(privacyValue.networkConditions),
      portScanProtect: Boolean(privacyValue.portScanProtect),
      portScanAllow: String(privacyValue.portScanAllow || "").slice(0, 500),
      cfOptimize: privacyValue.cfOptimize !== false,
      refreshFingerprintOnStart: Boolean(privacyValue.refreshFingerprintOnStart),
      // 对齐扩展字段：分辨率跟随系统 / 字体指纹模式 / MAC 地址 / 硬件加速 / 沙盒 / 启动参数
      resolutionMode: privacyValue.resolutionMode === "real" ? "real" : "",
      fontListMode: allowed(privacyValue.fontListMode, REAL_NOISE_MODES, ""),
      macMode: allowed(privacyValue.macMode, MAC_MODES, "real"),
      mac,
      hardwareAcceleration: allowed(privacyValue.hardwareAcceleration, HW_ACCEL_MODES, "on"),
      noSandbox: Boolean(privacyValue.noSandbox),
      customArgs,
      fullscreen: Boolean(privacyValue.fullscreen),
      windowPos: allowed(privacyValue.windowPos, WINDOW_POS_MODES, ""),
      searchEngine: allowed(privacyValue.searchEngine, SEARCH_ENGINE_MODES, ""),
      // Windows UI scale override for the managed kernel window (browser chrome size).
      // Absent -> null, so chromeArgsForFingerprint falls back to the host display scale.
      forceDeviceScaleFactor: clampScaleFactor(privacyValue.forceDeviceScaleFactor, 5),
      cores,
      memory,
      ...(fingerprintValue ? { fingerprint: sanitizeFingerprintConfig(fingerprintValue, cores, memory, value.os) } : {}),
    },
    advanced: {
      saveCookies: advancedValue.saveCookies !== false,
      savePasswords: Boolean(advancedValue.savePasswords),
      saveBookmarks: advancedValue.saveBookmarks !== false,
      saveLocalStorage: advancedValue.saveLocalStorage !== false,
      saveIndexedDB: advancedValue.saveIndexedDB !== false,
      saveHistory: advancedValue.saveHistory !== false,
      allowSignin: Boolean(advancedValue.allowSignin),
      restoreSession: Boolean(advancedValue.restoreSession) || advancedValue.tabMode === "restore",
      blockVideo: Boolean(advancedValue.blockVideo),
      blockImages: Boolean(advancedValue.blockImages) && !imageMaxBytes,
      imageMaxBytes,
      clearCacheOnStart: Boolean(advancedValue.clearCacheOnStart),
      clearCookiesOnStart: Boolean(advancedValue.clearCookiesOnStart),
      clearLocalStorageOnStart: Boolean(advancedValue.clearLocalStorageOnStart),
      // Roxy 对齐：启动前删除历史记录 / 忽略 HTTPS 证书错误（ignoreHttpsError）
      clearHistoryOnStart: Boolean(advancedValue.clearHistoryOnStart),
      ignoreHttpsError: Boolean(advancedValue.ignoreHttpsError),
      ipChangePolicy: allowed(advancedValue.ipChangePolicy, IP_CHANGE_POLICIES, "patch"),
      cloudBackup: Boolean(advancedValue.cloudBackup),
      syncCookiesOnClose: advancedValue.syncCookiesOnClose !== false,
      syncIndexedDB: Boolean(advancedValue.syncIndexedDB),
      syncLocalStorage: Boolean(advancedValue.syncLocalStorage),
      // Roxy 对齐：Session Storage 同步 + 数据
      syncSessionStorage: advancedValue.syncSessionStorage === true,
      sessionStorages: sessionFilters,
      syncPasswords: Boolean(advancedValue.syncPasswords),
      syncExtensionData: Boolean(advancedValue.syncExtensionData),
      syncTab: advancedValue.syncTab !== false,
      syncHistory: Boolean(advancedValue.syncHistory),
      multiOpen: Boolean(advancedValue.multiOpen),
      tabMode: allowed(advancedValue.tabMode, TAB_MODES, advancedValue.restoreSession ? "restore" : "fixed"),
      startUrls: String(advancedValue.startUrls || effectiveStartUrl || "").slice(0, 8000),
      blockUrls: String(advancedValue.blockUrls || "").slice(0, 8000),
      blockSound: Boolean(advancedValue.blockSound),
      // Roxy 对齐：弹出保存密码提示（blockPasswordPrompt = !promptSavePassword 的历史字段继续保留）
      promptSavePassword: advancedValue.promptSavePassword !== undefined ? Boolean(advancedValue.promptSavePassword) : !Boolean(advancedValue.blockPasswordPrompt),
      stopOpenNet: Boolean(advancedValue.stopOpenNet),
      stopOpenIPChange: Boolean(advancedValue.stopOpenIPChange),
      stopOpenIPCountryChange: Boolean(advancedValue.stopOpenIPCountryChange),
      openWorkbench: allowed(advancedValue.openWorkbench, TRI_FLAG_CODES, "2"),
      ipChangeRemind: allowed(advancedValue.ipChangeRemind, TRI_FLAG_CODES, "2"),
      googleLogin: allowed(advancedValue.googleLogin, TRI_FLAG_CODES, advancedValue.allowSignin ? "1" : "2"),
      allowUrls: String(advancedValue.allowUrls || "").slice(0, 8000),
      blockPasswordPrompt: Boolean(advancedValue.blockPasswordPrompt),
      blockRestoreDialog: advancedValue.blockRestoreDialog !== false,
      blockNotifications: advancedValue.blockNotifications !== false,
      blockPopups: Boolean(advancedValue.blockPopups),
      // 归一化 JS 堆上限：有限数字且 >0 → 钳位到 [256, 16384] MB 存数值；
      // true（UI checkbox=启用限制）→ 默认 4096；其余（false/null/undefined）→ null。
      jsHeapMax,
      showInfoPage: advancedValue.showInfoPage !== false,
      showPasswordOnInfo: Boolean(advancedValue.showPasswordOnInfo),
      loadGlobalBookmarks: Boolean(advancedValue.loadGlobalBookmarks),
      showBookmarkBar: Boolean(advancedValue.showBookmarkBar),
      uploadBookmarks: Boolean(advancedValue.uploadBookmarks),
    },
  });
}

module.exports = {
  MAX_PROFILE_PROXY_LENGTH,
  sanitizeProfile,
};

function sanitizeFingerprintConfig(fp, privacyCores, privacyMemory, profileOs) {
  const out = {};
  const set = (key, value) => { if (value !== undefined) out[key] = value; };

  set("os", str(fp.os, 40));
  set("clientHints", clientHintsOf(fp.clientHints));
  set("platform", str(fp.platform, 40));
  set("userAgent", str(fp.userAgent, 1000));
  set("uaGenerated", bool(fp.uaGenerated));
  set("uaReduced", bool(fp.uaReduced));
  set("uaVersionRandomized", bool(fp.uaVersionRandomized));
  set("uaPatchRandomized", bool(fp.uaPatchRandomized));
  const rawLanguages = typeof fp.languages === 'string' ? fp.languages.split(/[,，；\r\n]+|;(?! *q *=)/i) : fp.languages;
  const languages = normalizeLanguageTags(rawLanguages).filter((tag) => tag.length <= 40).slice(0, 400);
  if (languages.length) set("languages", languages);
  set("vendor", str(fp.vendor, 80));
  set("deviceProfile", oneOf(fp.deviceProfile, DEVICE_PROFILE_MODES));

  // --- Hardware / screen group ---
  set("cores", privacyCores ?? finite(fp.cores));
  set("memory", privacyMemory ?? finite(fp.memory));
  set("hardwareConcurrency", normalizeHardwareConcurrency(fp.hardwareConcurrency) ?? undefined);
  set("deviceMemory", normalizeDeviceMemory(fp.deviceMemory) ?? undefined);
  set("maxTouchPoints", intInRange(fp.maxTouchPoints, 0, 64));
  const mobilePanel = MOBILE_OS_PATTERN.test(String(profileOs || '').trim())
    || MOBILE_OS_PATTERN.test(String(fp.os || '').trim())
    || MOBILE_OS_PATTERN.test(String(fp.clientHints?.os || '').trim());
  set("screenWidth", intInRange(fp.screenWidth, mobilePanel ? 240 : 640, 7680));
  set("screenHeight", intInRange(fp.screenHeight, mobilePanel ? 240 : 480, 4320));
  set("availLeft", intInRange(fp.availLeft, 0, 7680));
  set("availTop", intInRange(fp.availTop, 0, 7680));
  set("availWidth", intInRange(fp.availWidth, 0, 7680));
  set("availHeight", intInRange(fp.availHeight, 0, 7680));
  set("screenX", intInRange(fp.screenX, 0, 7680));
  set("screenY", intInRange(fp.screenY, 0, 7680));
  set("taskbarHeight", intInRange(fp.taskbarHeight, 0, 200));
  const colorDepthNum = Number(fp.colorDepth);
  set("colorDepth", (colorDepthNum === 24 || colorDepthNum === 30) ? colorDepthNum : undefined);
  set("hdr", bool(fp.hdr));
  set("devicePixelRatio", clampScaleFactor(fp.devicePixelRatio, MAX_FINGERPRINT_DPR) ?? undefined);

  if (typeof fp.canvas === "string") set("canvas", oneOf(fp.canvas, TRINARY_MODES));
  else if (fp.canvas && typeof fp.canvas === "object" && !Array.isArray(fp.canvas)) {
    const o = {};
    const noise = Number(fp.canvas.noise);
    if (Number.isFinite(noise) && noise !== 0 && Math.abs(noise) <= 1e12) o.noise = noise;
    const cm = oneOf(fp.canvas.mode, TRINARY_MODES);
    if (cm) o.mode = cm;
    if (Object.keys(o).length) set("canvas", o);
  }
  if (typeof fp.webgl === "string") set("webgl", oneOf(fp.webgl, TRINARY_MODES));
  else if (fp.webgl && typeof fp.webgl === "object" && !Array.isArray(fp.webgl)) {
    const o = {};
    const vendor = String(fp.webgl.vendor ?? "").replace(/[\r\n]/g, " ").slice(0, 200).trim();
    const renderer = String(fp.webgl.renderer ?? "").replace(/[\r\n]/g, " ").slice(0, 400).trim();
    if (vendor) o.vendor = vendor;
    if (renderer) o.renderer = renderer;
    if (Object.keys(o).length) set("webgl", o);
  }
  set("webglMeta", oneOf(fp.webglMeta, WEBGL_META_MODES));
  if (typeof fp.audio === "string") set("audio", oneOf(fp.audio, AUDIO_MODES));
  else if (fp.audio && typeof fp.audio === "object" && !Array.isArray(fp.audio)) {
    const sr = intInRange(fp.audio.sampleRate, 8000, 768000);
    if (sr !== undefined) set("audio", { sampleRate: sr });
  }
  set("clientRects", oneOf(fp.clientRects, REAL_NOISE_MODES));
  set("webrtc", oneOf(fp.webrtc, FP_WEBRTC_MODES));
  set("speech", oneOf(fp.speech, FP_SPEECH_MODES));
  set("bluetooth", oneOf(fp.bluetooth, BLUETOOTH_MODES));
  set("networkMode", oneOf(fp.networkMode, REAL_NOISE_MODES));
  set("macMode", oneOf(fp.macMode, MAC_MODES));
  set("deviceNameMode", oneOf(fp.deviceNameMode, DEVICE_NAME_MODES));

  // --- Dual-form keys: one key, two surfaces (mode string vs data object) ---
  if (typeof fp.battery === "string") set("battery", oneOf(fp.battery, TRINARY_MODES));
  else set("battery", batteryObject(fp.battery));
  if (typeof fp.webgpu === "string") set("webgpu", oneOf(fp.webgpu, WEBGPU_MODES));
  else set("webgpu", webgpuObject(fp.webgpu));
  if (typeof fp.mediaDevices === "string") set("mediaDevices", oneOf(fp.mediaDevices, MEDIA_DEVICE_MODES));
  else set("mediaDevices", mediaDevicesArray(fp.mediaDevices));

  // --- Seeds / WebGL identity ---
  set("canvasId", intSeed(fp.canvasId));
  set("clientRectsId", intSeed(fp.clientRectsId));
  set("audioId", intSeed(fp.audioId, false)); // float seed by design
  set("webglId", intSeed(fp.webglId));
  set("webglVendor", String(fp.webglVendor ?? "").replace(/[\r\n]/g, " ").slice(0, 200));
  set("webglRenderer", String(fp.webglRenderer ?? "").replace(/[\r\n]/g, " ").slice(0, 400));
  set("gpuVendor", str(fp.gpuVendor, 40));
  set("gpuArchitecture", str(fp.gpuArchitecture, 40));
  set("reconcileHost", bool(fp.reconcileHost));
  set("webglReconcileHost", bool(fp.webglReconcileHost));
  set("webglCapabilityGating", bool(fp.webglCapabilityGating));
  set("lazyFontPayload", bool(fp.lazyFontPayload));

  // --- UA-CH / strictness group ---
  if (fp.uaStrict) out.uaStrict = Boolean(fp.uaStrict);
  set("chromeMajor", intInRange(fp.chromeMajor, 1, 999));
  set("ua_full_version", str(fp.ua_full_version, 80));
  set("fullVersion", str(fp.fullVersion, 80));
  set("architecture", str(fp.architecture, 40));
  set("platform_version", str(fp.platform_version, 40));
  set("platformVersion", str(fp.platformVersion, 40));
  set("model", str(fp.model, 120));
  set("mobile", bool(fp.mobile));
  set("wow64", bool(fp.wow64));
  set("bitness", oneOf(fp.bitness, FP_BITNESS_MODES));

  // --- Peripherals / WebRTC / network persona ---
  set("mediaLabels", mediaLabelsObject(fp.mediaLabels));
  set("deviceName", str(fp.deviceName, 120));
  set("mac", normalizeMacAddress(fp.mac));
  set("webrtcAddress", str(fp.webrtcAddress, 80));
  const wlip = str(fp.webrtcLocalIp, 80);
  if (wlip && IPV4_PATTERN.test(wlip)) set("webrtcLocalIp", wlip);
  set("network", networkObject(fp.network));
  set("fonts", strList(fp.fonts, 400, 200)); // string form now splits; entries mirror the old array rule
  set("sslVersionMin", oneOf(String(fp.sslVersionMin || ""), SSL_VERSION_MODES));
  set("sslBlacklist", String(fp.sslBlacklist ?? "").split(/[\s,;，；]+/)
    .map((s) => s.trim()).filter((s) => /^0x[0-9a-fA-F]{4}$/.test(s)).slice(0, 64).join(",") || undefined);

  // --- Stability group (fingerprint-level twins of the privacy-level editor fields) ---
  set("stabilityMode", oneOf(fp.stabilityMode, STABILITY_MODES));
  set("stabilityHost", str(fp.stabilityHost, 200));
  set("stabilityHosts", lowerStrList(fp.stabilityHosts, 800, 200));
  set("stabilitySkipHosts", lowerStrList(fp.stabilitySkipHosts, 200, 200));
  set("stabilityHamming", intInRange(fp.stabilityHamming, 1, 64));
  set("stabilityMaxWidth", intInRange(fp.stabilityMaxWidth, 64, 4096));
  set("stabilityMaxHeight", intInRange(fp.stabilityMaxHeight, 64, 4096));
  set("stabilitySquare", intInRange(fp.stabilitySquare, 2, 64));

  return Object.keys(out).length ? out : undefined;
}
