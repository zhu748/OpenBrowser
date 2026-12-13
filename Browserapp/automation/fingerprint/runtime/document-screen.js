'use strict';

const { MAX_HTML_BYTES, MAX_SRCDOC_DEPTH, quoteSrcdoc } = require('../../html-font-parser');
const { sboxRuntimeSource, insertBootstrapBeforeScripts } = require('./sbox-bootstrap');

// Ordered fragment of one emitted IIFE; runtime-source.js owns assembly.
module.exports = `  // --- screen ---
  try {
    const s = CFG.screen || {};
    const baseScreenWidth = Number(s.width) || 0;
    const baseScreenHeight = Number(s.height) || 0;
    const baseAvailWidth = Number(s.availWidth) || baseScreenWidth;
    const baseAvailHeight = Number(s.availHeight) || (baseScreenHeight ? Math.max(0, baseScreenHeight - 40) : 0);

    const rawWinWidthDesc = Object.getOwnPropertyDescriptor(window, 'innerWidth') || Object.getOwnPropertyDescriptor(Object.getPrototypeOf(window), 'innerWidth');
    const rawInnerWidthGet = rawWinWidthDesc?.get ? () => rawWinWidthDesc.get.call(window) : null;
    const rawWinHeightDesc = Object.getOwnPropertyDescriptor(window, 'innerHeight') || Object.getOwnPropertyDescriptor(Object.getPrototypeOf(window), 'innerHeight');
    const rawInnerHeightGet = rawWinHeightDesc?.get ? () => rawWinHeightDesc.get.call(window) : null;

    // Keep native mobile outer metrics: without a viewport meta tag the layout
    // viewport may be 980px wide while the device window is only 320px wide.
    const captureOuter = (key, fallback) => {
      const desc = Object.getOwnPropertyDescriptor(window, key)
        || Object.getOwnPropertyDescriptor(Object.getPrototypeOf(window), key);
      const initial = Number(window[key]) || fallback;
      return () => {
        try { return Number(desc?.get ? desc.get.call(window) : initial) || fallback; }
        catch (_) { return fallback; }
      };
    };
    const nativeOuterWidth = captureOuter('outerWidth', Number(CFG.mobileDevice?.viewport?.width) || baseScreenWidth);
    const nativeOuterHeight = captureOuter('outerHeight', Number(CFG.mobileDevice?.viewport?.height) || baseScreenHeight);

    const rawVisualViewport = window.visualViewport;
    const rawVisualWidthDesc = rawVisualViewport ? (Object.getOwnPropertyDescriptor(rawVisualViewport, 'width') || Object.getOwnPropertyDescriptor(Object.getPrototypeOf(rawVisualViewport), 'width')) : null;
    const rawVisualWidthGet = rawVisualWidthDesc?.get ? () => rawVisualWidthDesc.get.call(rawVisualViewport) : null;
    const rawVisualHeightDesc = rawVisualViewport ? (Object.getOwnPropertyDescriptor(rawVisualViewport, 'height') || Object.getOwnPropertyDescriptor(Object.getPrototypeOf(rawVisualViewport), 'height')) : null;
    const rawVisualHeightGet = rawVisualHeightDesc?.get ? () => rawVisualHeightDesc.get.call(rawVisualViewport) : null;

    const liveViewportSize = (axis, fallback) => {
      try {
        // Preserve the layout viewport and native rounding under mobile page
        // scaling; visualViewport can be narrower by a fractional pixel.
        const mobileInner = axis === 'width' ? rawInnerWidthGet : rawInnerHeightGet;
        if (MOBILE && typeof mobileInner === 'function') {
          const size = Number(mobileInner());
          if (Number.isFinite(size) && size > 0) return size;
        }
        if (axis === 'width') {
          if (typeof rawVisualWidthGet === 'function') {
            const vw = Number(rawVisualWidthGet());
            if (Number.isFinite(vw) && vw > 0) return Math.round(vw);
          }
          if (typeof rawInnerWidthGet === 'function') {
            const rawW = Number(rawInnerWidthGet());
            if (Number.isFinite(rawW) && rawW > 0) return Math.round(rawW);
          }
        } else {
          if (typeof rawVisualHeightGet === 'function') {
            const vh = Number(rawVisualHeightGet());
            if (Number.isFinite(vh) && vh > 0) return Math.round(vh);
          }
          if (typeof rawInnerHeightGet === 'function') {
            const rawH = Number(rawInnerHeightGet());
            if (Number.isFinite(rawH) && rawH > 0) return Math.round(rawH);
          }
        }
        const root = document && document.documentElement;
        const rootVal = axis === 'width' ? Number(root?.clientWidth) : Number(root?.clientHeight);
        if (Number.isFinite(rootVal) && rootVal > 0) return Math.round(rootVal);
        const body = document && document.body;
        const bodyVal = axis === 'width' ? Number(body?.clientWidth) : Number(body?.clientHeight);
        if (Number.isFinite(bodyVal) && bodyVal > 0) return Math.round(bodyVal);
      } catch (_) {}
      return fallback;
    };

    // A phone has no desktop title bar or window chrome: outerWidth/outerHeight track the device
    // window, the touch surface has to exist as own properties rather than only through
    // navigator.maxTouchPoints, and screen.* stays the panel instead of growing with the window.
    const dynamicScreen = {
      // A display is stable when its window is resized. Growing screen.* with
      // the live viewport contradicted the native CSS device metrics and also
      // changed the profile identity mid-session on oversized windows.
      width: () => baseScreenWidth || liveViewportSize('width', 1920),
      height: () => baseScreenHeight || liveViewportSize('height', 1080),
      availWidth: () => baseAvailWidth || liveViewportSize('width', 1920),
      availHeight: () => baseAvailHeight || liveViewportSize('height', 1040),
      availLeft: () => s.availLeft ?? 0,
      availTop: () => s.availTop ?? 0,
      colorDepth: () => s.colorDepth ?? 24,
      pixelDepth: () => s.pixelDepth ?? 24,
    };

    for (const [key, getter] of Object.entries(dynamicScreen)) {
      try {
        const nativeG = makeNativeGetter(key, getter, "screen");
        Object.defineProperty(Screen.prototype, key, { configurable: true, enumerable: true, get: nativeG });
        if (typeof screen !== "undefined") {
          try { delete screen[key]; } catch (_) {}
        }
      } catch (_) {}
    }
    // Preserve the descriptor's original owner, flags, setter and brand check.
    // Chromium Window metrics are replaceable own accessors on WindowProxy.
    const defineWindowMetric = (key, desc) => {
      try {
        let owner = window;
        let original;
        while (owner && !(original = Object.getOwnPropertyDescriptor(owner, key))) owner = Object.getPrototypeOf(owner);
        if (!owner) owner = window;
        const read = desc.get;
        const nativeGet = original?.get;
        const getter = typeof nativeGet === 'function'
          ? nativeLike(function () {
            const native = Reflect.apply(nativeGet, this, []);
            return this === window ? read.call(this) : native;
          }, nativeGet, nativeGet.name, nativeGet.length)
          : read;
        Object.defineProperty(owner, key, {
          configurable: original?.configurable ?? true,
          enumerable: original?.enumerable ?? true,
          get: getter,
          set: original?.set || desc.set,
        });
      } catch (_) {}
    };
    try { defineWindowMetric('devicePixelRatio', nativeAccessor('devicePixelRatio', { configurable: true, get: () => s.devicePixelRatio || 1 })); } catch (_) {}
    for (const [key, value] of Object.entries({ screenX: s.screenX, screenY: s.screenY, screenLeft: s.screenX, screenTop: s.screenY })) {
      try { defineWindowMetric(key, nativeAccessor(key, { configurable: true, get: () => value || 0 })); } catch (_) {}
    }

    const initialInnerWidth = Number(window.innerWidth) || Number(s.availWidth) || Number(s.width) || 1;
    const initialInnerHeight = Number(window.innerHeight) || Number(s.availHeight) || Number(s.height) || 1;
    try { defineWindowMetric('innerWidth', nativeAccessor('innerWidth', { configurable: true, get: () => liveViewportSize('width', initialInnerWidth) })); } catch (_) {}
    try { defineWindowMetric('innerHeight', nativeAccessor('innerHeight', { configurable: true, get: () => liveViewportSize('height', initialInnerHeight) })); } catch (_) {}
    const isFullscreen = () => Boolean(document && (document.fullscreenElement || document.webkitFullscreenElement));
    const clampDesktopOuter = (raw, avail, innerFn) => {
      if (MOBILE || isFullscreen() || !(avail > 0)) return raw;
      let floor = 0;
      try { floor = Number(innerFn()) || 0; } catch (_) {}
      const cap = floor > 0 ? Math.max(avail, floor) : avail;
      return raw > cap ? cap : raw;
    };
    const getOuterHeight = () => clampDesktopOuter(nativeOuterHeight(), Number(window.screen?.availHeight) || baseAvailHeight, () => window.innerHeight);
    const getOuterWidth = () => clampDesktopOuter(nativeOuterWidth(), Number(window.screen?.availWidth) || baseAvailWidth, () => window.innerWidth);
    try { defineWindowMetric('outerWidth', nativeAccessor('outerWidth', { configurable: true, get: getOuterWidth })); } catch (_) {}
    try { defineWindowMetric('outerHeight', nativeAccessor('outerHeight', { configurable: true, get: getOuterHeight })); } catch (_) {}
    if (MOBILE) {
      // ontouchstart genuinely is an own window property in stock browsers
      // (it round-trips through the attribute), so it stays on the instance —
      // but enumerable, matching the real shape.
      try { Object.defineProperty(window, 'ontouchstart', nativeAccessor('ontouchstart', { configurable: true, enumerable: true, get: () => null })); } catch (_) {}
      try { defineWindowMetric('orientation', nativeAccessor('orientation', { configurable: true, get: () => 0 })); } catch (_) {}

    }

    try {
      if (typeof window.matchMedia === "function") {
        const origMatchMedia = window.matchMedia.bind(window);
        const mediaEvents = new WeakMap();
        try {
          const eventProto = typeof MediaQueryListEvent !== 'undefined' ? MediaQueryListEvent.prototype : null;
          const descriptor = eventProto && Object.getOwnPropertyDescriptor(eventProto, 'media');
          if (descriptor?.get && descriptor.configurable) {
            const originalGet = descriptor.get;
            Object.defineProperty(eventProto, 'media', { ...descriptor,
              get: nativeLike(function media() {
                const original = originalGet.call(this);
                return mediaEvents.has(this) ? mediaEvents.get(this) : original;
              }, originalGet, 'get media', 0),
            });
          }
        } catch (_) {}
        // Replace individual persona predicates, then let the native CSS parser
        // evaluate the complete expression. Returning the first regex match loses
        // conjunctions, negation, media types, comma lists and invalid syntax.
        const RE_PERSONA_MEDIA = /\\(\\s*((?:min-|max-)?(?:device-width|device-height|resolution)|-webkit-(?:min-|max-)?device-pixel-ratio)\\s*:\\s*([+]?(?:\\d*\\.)?\\d+)\\s*(px|dppx|dpi|dpcm)?\\s*\\)/gi;
        // Preference features (prefers-color-scheme etc.) report the persona's draw, not
        // the host's: a dark-mode host answering "light" (or the reverse) is a single-read
        // mismatch the detector gets for free. Mapped to always-true/always-false
        // tautologies the native parser then composes with the rest of the query.
        const mediaPrefs = CFG.mediaPreferences || {};
        // Pointer/hover follow the DEVICE CLASS, not a draw: a phone or tablet answers
        // (any-)pointer:coarse and (any-)hover:none; a desktop with a mouse answers fine
        // and hover. The host's actual input devices are invisible to the persona.
        const isTouchClass = Boolean(CFG.mobile || CFG.mobileDevice);
        const pointerValue = isTouchClass ? 'coarse' : 'fine';
        const hoverValue = isTouchClass ? 'none' : 'hover';
        const RE_PREFS_MEDIA = /\\(\\s*((?:any-)?(?:pointer|hover)|prefers-color-scheme|prefers-reduced-motion|prefers-contrast|forced-colors|prefers-reduced-transparency|inverted-colors|prefers-reduced-data)\\s*:\\s*([a-z-]+)\\s*\\)/gi;
        const rewritePrefMedia = (query) => query.replace(RE_PREFS_MEDIA, (whole, feature, value) => {
          const f = String(feature).toLowerCase();
          let drawn;
          if (f === 'pointer' || f === 'any-pointer') drawn = pointerValue;
          else if (f === 'hover' || f === 'any-hover') drawn = hoverValue;
          else switch (f) {
            case 'prefers-color-scheme': drawn = String(mediaPrefs.colorScheme || 'light'); break;
            case 'prefers-reduced-motion': drawn = String(mediaPrefs.reducedMotion || 'no-preference'); break;
            case 'prefers-contrast': drawn = String(mediaPrefs.contrast || 'no-preference'); break;
            case 'forced-colors': drawn = String(mediaPrefs.forcedColors || 'none'); break;
            default: return whole; // reduced-transparency/inverted-colors/reduced-data: host default
          }
          return String(value).toLowerCase() === drawn ? '(min-resolution: 0.001dppx)' : '(max-resolution: 0dppx)';
        });
        const RESOLUTION_UNITS = new Set(['dppx', 'dpi', 'dpcm']);
        const rewriteMediaQuery = (query) => rewritePrefMedia(query.replace(RE_PERSONA_MEDIA, (whole, feature, raw, rawUnit) => {
          const name = feature.toLowerCase().replace(/^-webkit-/, '');
          const unit = String(rawUnit || '').toLowerCase();
          let expected = Number(raw), actual;
          if (name.includes('device-width') || name.includes('device-height')) {
            if (unit !== 'px') return whole;
            actual = name.includes('device-width') ? dynamicScreen.width() : dynamicScreen.height();
          } else {
            if (name.includes('resolution') && !RESOLUTION_UNITS.has(unit)) return whole;
            if (name.includes('device-pixel-ratio') && unit) return whole;
            actual = Number(s.devicePixelRatio) || 1;
            if (unit === 'dpi') expected /= 96;
            if (unit === 'dpcm') expected *= 2.54 / 96;
          }
          const matches = name.startsWith('min-') ? actual >= expected
            : name.startsWith('max-') ? actual <= expected : Math.abs(actual - expected) < 0.000001;
          return matches ? '(min-resolution: 0.001dppx)' : '(max-resolution: 0dppx)';
        }));
        const mqlMedia = new WeakMap();
        try {
          const mqlProto = typeof MediaQueryList !== 'undefined' ? MediaQueryList.prototype : null;
          const mqlDesc = mqlProto && Object.getOwnPropertyDescriptor(mqlProto, 'media');
          if (mqlDesc?.get && mqlDesc.configurable) {
            const origMqlGet = mqlDesc.get;
            Object.defineProperty(mqlProto, 'media', { ...mqlDesc,
              get: nativeLike(function media() {
                const original = origMqlGet.call(this);
                return mqlMedia.has(this) ? mqlMedia.get(this) : original;
              }, origMqlGet, 'get media', 0),
            });
          }
        } catch (_) {}
        const rawOrigMatchMedia = window.matchMedia;
        const patchedMatchMedia = nativeLike(function matchMedia(...args) {
          if (args.length < 1 || typeof args[0] === 'symbol' || (this !== window && this != null)) return applyNative(rawOrigMatchMedia, this, args);
          let original = '';
          let rewritten = '';
          const converted = typeof args[0] === 'string'
            ? (original = args[0], rewritten = rewriteMediaQuery(original))
            : { [Symbol.toPrimitive]() { original = '' + args[0]; rewritten = rewriteMediaQuery(original); return rewritten; } };
          const result = applyNative(rawOrigMatchMedia, this, [converted]);
          if (rewritten !== original) {
            try { result.addEventListener('change', (event) => {
              if (event.isTrusted === true) mediaEvents.set(event, original);
            }); } catch (_) {}
            try { mqlMedia.set(result, original); } catch (_) {}
          }
          return result;
        }, rawOrigMatchMedia, 'matchMedia', 1);
        Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: patchedMatchMedia });
      }
    } catch (_) {}

    const patchedSubDocuments = new WeakSet();
    const patchSubWindow = (subWin) => {
      if (!subWin || subWin === window) return;
      try {
        try {
          const subToString = subWin.Function?.prototype?.toString;
          if (typeof subToString === 'function') {
            subToString.call(subToString, BRIDGE_TOKEN, 'registerPeer', Function.prototype.toString);
            Function.prototype.toString.call(Function.prototype.toString, BRIDGE_TOKEN, 'registerPeer', subToString);
          }
        } catch (_) {}
        // A WindowProxy survives navigation. Record the document that received
        // the fallback, and keep an already completed document-start install.
        const subDocument = subWin.document;
        const trackKey = subDocument || (subWin && subWin.navigator ? subWin : null);
        if (!trackKey || patchedSubDocuments.has(trackKey)) return;
        patchedSubDocuments.add(trackKey);
        try {
          const subToString = subWin.Function?.prototype?.toString;
          if (subToString?.call(subToString, BRIDGE_TOKEN, 'documentInstalled') === true) return;
        } catch (_) {}
        // Register the sub-window's GENUINE instances before this realm's getters are
        // installed into the child: the getters close over this closure's predicates, and
        // only the registered real navigator/screen may read through them — synthetic
        // receivers built on the child's prototypes stay rejected with "Illegal invocation".
        if (subWin.navigator) {
          try { crossRealmApproved.add(subWin.navigator); } catch (_) {}
        }
        if (subWin.screen) {
          try { crossRealmApproved.add(subWin.screen); } catch (_) {}
        }
        const subNav = subWin.Navigator && subWin.Navigator.prototype;
        if (subNav) {
          for (const [key, desc] of Object.entries(navPatch)) {
            if (!(key in subNav)) continue;
            const g = makeNativeGetter(key, desc.get, "navigator", subWin);
            Object.defineProperty(subNav, key, { configurable: true, enumerable: true, get: g });
            if (subWin.navigator) {
              try { delete subWin.navigator[key]; } catch (_) {}
            }
          }
          if (typeof Navigator !== "undefined" && Navigator.prototype) {
            for (const k of ['userAgentData', 'plugins', 'mimeTypes']) {
              if (!(k in subNav)) continue;
              const d = Object.getOwnPropertyDescriptor(Navigator.prototype, k);
              if (d) {
                try { Object.defineProperty(subNav, k, d); } catch (_) {}
                if (subWin.navigator) { try { delete subWin.navigator[k]; } catch (_) {} }
              }
            }
          }
          const subUa = CFG.userAgent || (typeof navigator !== "undefined" ? navigator.userAgent : "");
          const subAppVer = subUa.startsWith("Mozilla/") ? subUa.slice(8) : subUa;
          const gUa = makeNativeGetter("userAgent", () => subUa, "navigator", subWin);
          const gApp = makeNativeGetter("appVersion", () => subAppVer, "navigator", subWin);
          Object.defineProperty(subNav, "userAgent", { configurable: true, enumerable: true, get: gUa });
          Object.defineProperty(subNav, "appVersion", { configurable: true, enumerable: true, get: gApp });
          if (subWin.navigator) {
            try { delete subWin.navigator.userAgent; } catch (_) {}
            try { delete subWin.navigator.appVersion; } catch (_) {}
          }
        }
        const subScreen = subWin.Screen && subWin.Screen.prototype;
        if (subScreen) {
          for (const [key, getter] of Object.entries(dynamicScreen)) {
            const g = makeNativeGetter(key, getter, "screen", subWin);
            Object.defineProperty(subScreen, key, { configurable: true, enumerable: true, get: g });
            if (subWin.screen) {
              try { delete subWin.screen[key]; } catch (_) {}
            }
          }
        }
        if (!MOBILE) {
          for (const [key, availKey, innerKey] of [['outerWidth', 'availWidth', 'innerWidth'], ['outerHeight', 'availHeight', 'innerHeight']]) {
            try {
              let subOwner = subWin;
              let origDesc;
              while (subOwner && !(origDesc = subWin.Object.getOwnPropertyDescriptor(subOwner, key))) subOwner = subWin.Object.getPrototypeOf(subOwner);
              if (subOwner && origDesc && typeof origDesc.get === 'function' && origDesc.configurable !== false) {
                const subNativeGet = origDesc.get;
                subWin.Object.defineProperty(subOwner, key, {
                  configurable: true,
                  enumerable: origDesc.enumerable !== false,
                  get: nativeLike(function () {
                    const native = subNativeGet.call(this);
                    if (this !== subWin) return native;
                    const subAvail = Number(subWin.screen?.[availKey]) || (key === 'outerWidth' ? baseAvailWidth : baseAvailHeight);
                    return clampDesktopOuter(native, subAvail, () => subWin[innerKey]);
                  }, subNativeGet, 'get ' + key, 0),
                });
              }
            } catch (_) {}
          }
        }
        if (isIosPersona) {
          try { delete subWin.chrome; } catch (_) {}
          try {
            if (subWin.globalThis && subWin.globalThis !== subWin) {
              delete subWin.globalThis.chrome;
            }
          } catch (_) {}
          try {
            if (subWin.Window && subWin.Window.prototype && Object.prototype.hasOwnProperty.call(subWin.Window.prototype, "chrome")) {
              delete subWin.Window.prototype.chrome;
            }
          } catch (_) {}
          const hasSubChrome = (() => {
            try { return ("chrome" in subWin) || Object.prototype.hasOwnProperty.call(subWin, "chrome"); } catch (_) { return typeof subWin.chrome !== "undefined"; }
          })();
          if (hasSubChrome) {
            try {
              // Never fall back to the main realm's Object.prototype: a missing
              // Window constructor must skip the patch, not define "chrome" on
              // every object in the frame tree.
              if (subWin.Window?.prototype) {
                Object.defineProperty(subWin.Window.prototype, "chrome", {
                  get: nativeGetter("chrome", () => undefined),
                  configurable: true,
                });
              }
            } catch (_) {}
            try { delete subWin.chrome; } catch (_) {}
            try { subWin.chrome = undefined; } catch (_) {}
            if (typeof subWin.chrome !== "undefined" || subWin.chrome) {
              try { delete subWin.chrome.app; } catch (_) {}
              try { delete subWin.chrome.loadTimes; } catch (_) {}
              try { delete subWin.chrome.csi; } catch (_) {}
              try { subWin.chrome = undefined; } catch (_) {}
            }
          }
        } else if (subWin.chrome) {
          if (isAndroidPersona) {
            try { delete subWin.chrome.app; } catch (_) {}
          }
          if (typeof subWin.chrome.csi !== 'function') {
            try {
              subWin.chrome.csi = nativeLike(function () {
                const timing = (typeof performance !== 'undefined' && performance.timing) || {};
                const startE = timing.navigationStart || Date.now();
                const onloadT = timing.loadEventEnd || timing.domContentLoadedEventEnd || startE;
                const pageT = (typeof performance !== 'undefined' && performance['now']) ? performance['now']() : (Date.now() - startE);
                return { startE, onloadT, pageT, tran: 15 };
              }, null, '', 0);
            } catch (_) {}
          }
          if (typeof subWin.chrome.loadTimes !== 'function') {
            try {
              subWin.chrome.loadTimes = nativeLike(function () {
                const timing = (typeof performance !== 'undefined' && performance.timing) || {};
                const navStart = (timing.navigationStart || Date.now()) / 1000;
                const commit = (timing.responseStart || timing.domLoading || timing.navigationStart || Date.now()) / 1000;
                const loadEnd = (timing.loadEventEnd || timing.domContentLoadedEventEnd || Date.now()) / 1000;
                let firstPaint = 0;
                try {
                  const paint = typeof performance !== 'undefined' && performance.getEntriesByType
                    ? performance.getEntriesByType('paint') : [];
                  const fp = paint && paint.length ? paint[0] : null;
                  if (fp && Number.isFinite(fp.startTime)) firstPaint = fp.startTime / 1000;
                } catch (_) {}
                if (!firstPaint) firstPaint = Math.max(commit - navStart, 0.01);
                return {
                  requestTime: navStart,
                  startLoadTime: navStart,
                  commitLoadTime: commit || navStart,
                  finishDocumentLoadTime: loadEnd,
                  finishLoadTime: loadEnd,
                  firstPaintTime: navStart + firstPaint,
                  firstPaintAfterLoadTime: navStart + firstPaint,
                  navigationType: 'Other',
                  wasFetchedViaSpdy: false,
                  wasNpnNegotiated: false,
                  npnNegotiatedProtocol: '',
                  wasAlternateProtocolAvailable: false,
                  connectionInfo: 'unknown',
                };
              }, null, '', 0);
            } catch (_) {}
          }
        } else if (!subWin.chrome && typeof window !== "undefined" && window.chrome) {
          try { subWin.chrome = window.chrome; } catch (_) {}
        }
        if (subWin.Function && subWin.Function.prototype) {
          try {
            const origSubToString = subWin.Function.prototype.toString;
            // The frame can carry its own framework that replaced toString and calls back into
            // this wrapper. A re-entrant call is answered from the bridge cache so the cycle
            // cannot grow past the second hop.
            let subToStringReentryDepth = 0;
            const subHolder = {
              toString(...args) {
                const secret = args[0];
                if (subToStringReentryDepth > 0) {
                  if (nativeSource.has(this)) {
                    if (secret === BRIDGE_TOKEN) return { bridge: true, token: BRIDGE_TOKEN, nativeText: nativeSource.get(this) };
                    return nativeSource.get(this);
                  }
                  return "function " + (this && typeof this.name === "string" ? this.name : "toString") + "() { [native code] }";
                }
                subToStringReentryDepth += 1;
                try {
                  if (secret === BRIDGE_TOKEN) {
                    if (nativeSource.has(this)) return { bridge: true, token: BRIDGE_TOKEN, nativeText: nativeSource.get(this) };
                    try {
                      const inherited = origSubToString.call(this, ...args);
                      if (inherited && typeof inherited === "object" && inherited.bridge === true) return inherited;
                    } catch (_) {}
                    return null;
                  }
                  if (typeof secret === 'string' && secret.length === 64 && secret !== BRIDGE_TOKEN) {
                    try {
                      const inherited = origSubToString.call(this, ...args);
                      if (inherited && inherited.bridge === true && inherited.token === secret) return inherited;
                      if (typeof inherited === 'string') return nativeSource.get(this) || inherited;
                    } catch (_) {}
                  }
                  if (nativeSource.has(this)) return nativeSource.get(this);
                  const subOut = origSubToString.call(this, ...args);
                  if (!args.length && (subOut === "function () { [native code] }" || !subOut.includes("[native code]"))) {
                    const resolved = Function.prototype.toString.call(this, BRIDGE_TOKEN, "resolveNative");
                    const text = typeof resolved === "string" ? resolved : (resolved && typeof resolved === "object" && resolved.nativeText);
                    if (typeof text === "string" && text.includes("[native code]") && text !== "function () { [native code] }") {
                      try { nativeSource.set(this, text); } catch (_) {}
                      return text;
                    }
                  }
                  return subOut;
                } finally {
                  subToStringReentryDepth -= 1;
                }
              }
            };
            const innerSubToString = subHolder.toString;
            try { Object.defineProperty(innerSubToString, "length", { configurable: true, value: 0 }); } catch (_) {}
            try { Object.defineProperty(innerSubToString, "name", { configurable: true, value: "toString" }); } catch (_) {}
            const patchedSubToString = new Proxy(innerSubToString, {});
            nativeSource.set(patchedSubToString, "function toString() { [native code] }");
            Object.defineProperty(subWin.Function.prototype, "toString", {
              configurable: true,
              writable: true,
              value: patchedSubToString,
            });
            // Re-arm the font-blob token channel that this wrapper just buried. The gate exposes
            // its installer on the realm global; without it the lazy payload handshake dead-ends
            // and Local Font Access blob() returns empty inside child frames.
            try {
              const rearm = subWin.__obFontGateReinstallToString;
              if (typeof rearm === "function") rearm.call(subWin);
            } catch (_) {}
          } catch (_) {}
        }
        if (isIosPersona) {
          try {
            if (subNav) {
              delete subNav.userAgentData;
              delete subNav.connection;
              delete subNav.getBattery;
              delete subNav.usb;
              delete subNav.hid;
              delete subNav.bluetooth;
              delete subNav.serial;
              delete subNav.deviceMemory;
            }
            if (subWin.navigator) {
              delete subWin.navigator.userAgentData;
              delete subWin.navigator.connection;
              delete subWin.navigator.getBattery;
              delete subWin.navigator.usb;
              delete subWin.navigator.hid;
              delete subWin.navigator.bluetooth;
              delete subWin.navigator.serial;
              delete subWin.navigator.deviceMemory;
            }
            if ('NavigatorUAData' in subWin) delete subWin.NavigatorUAData;
            delete subWin.NetworkInformation;
            delete subWin.BatteryManager;
            delete subWin.USB;
            delete subWin.HID;
            delete subWin.Bluetooth;
            delete subWin.Serial;
            delete subWin.GPU;
            delete subWin.GPUAdapter;
            delete subWin.GPUDevice;
            if (subWin.Navigator?.prototype) {
              delete subWin.Navigator.prototype.gpu;
            }
            if (subNav) {
              delete subNav.gpu;
            }
            delete subWin.chrome;
            if (typeof subWin.GestureEvent === "undefined" && typeof window.GestureEvent !== "undefined") {
              subWin.GestureEvent = window.GestureEvent;
            }
          } catch (_) {}
        }
        if (isMobilePersona && subNav) {
          try {
            const emptyPlugins = Object.create(typeof PluginArray !== "undefined" ? PluginArray.prototype : Object.prototype);
            Object.defineProperty(emptyPlugins, "length", { value: 0, configurable: true, enumerable: false, writable: false });
            const emptyMimeTypes = Object.create(typeof MimeTypeArray !== "undefined" ? MimeTypeArray.prototype : Object.prototype);
            Object.defineProperty(emptyMimeTypes, "length", { value: 0, configurable: true, enumerable: false, writable: false });
            const pGetter = makeNativeGetter("plugins", () => emptyPlugins, "navigator", subWin);
            Object.defineProperty(subNav, "plugins", { configurable: true, enumerable: true, get: pGetter, set: undefined });
            const mGetter = makeNativeGetter("mimeTypes", () => emptyMimeTypes, "navigator", subWin);
            Object.defineProperty(subNav, "mimeTypes", { configurable: true, enumerable: true, get: mGetter, set: undefined });
            const pdfG = makeNativeGetter("pdfViewerEnabled", () => false, "navigator", subWin);
            Object.defineProperty(subNav, "pdfViewerEnabled", { configurable: true, enumerable: true, get: pdfG, set: undefined });
          } catch (_) {}
        }
        if (subWin.HTMLIFrameElement) {
          try {
            const desc = Object.getOwnPropertyDescriptor(subWin.HTMLIFrameElement.prototype, "contentWindow");
            if (desc && typeof desc.get === "function") {
              const origCW = desc.get;
              let innerSubCW;
              const subHolderCW = {
                get contentWindow() {
                  try {
                    const nestedWin = origCW.call(this);
                    if (nestedWin) patchSubWindow(nestedWin);
                    return nestedWin;
                  } catch (err) {
                    stripStackFrame(err, innerSubCW, "get contentWindow");
                    throw err;
                  }
                }
              };
              innerSubCW = Object.getOwnPropertyDescriptor(subHolderCW, "contentWindow").get;
              try { Object.defineProperty(innerSubCW, "name", { configurable: true, value: "get contentWindow" }); } catch (_) {}
              try { Object.defineProperty(innerSubCW, "length", { configurable: true, value: 0 }); } catch (_) {}
              const patchedSubCW = new Proxy(innerSubCW, {});
              nativeSource.set(patchedSubCW, "function get contentWindow() { [native code] }");
              Object.defineProperty(subWin.HTMLIFrameElement.prototype, "contentWindow", {
                configurable: true,
                enumerable: true,
                get: patchedSubCW,
              });
            }
            const docDesc = Object.getOwnPropertyDescriptor(subWin.HTMLIFrameElement.prototype, "contentDocument");
            if (docDesc && typeof docDesc.get === "function") {
              const origCD = docDesc.get;
              let innerSubCD;
              const subHolderCD = {
                get contentDocument() {
                  try {
                    const nestedDoc = origCD.call(this);
                    if (nestedDoc && nestedDoc.defaultView) patchSubWindow(nestedDoc.defaultView);
                    return nestedDoc;
                  } catch (err) {
                    stripStackFrame(err, innerSubCD, "get contentDocument");
                    throw err;
                  }
                }
              };
              innerSubCD = Object.getOwnPropertyDescriptor(subHolderCD, "contentDocument").get;
              try { Object.defineProperty(innerSubCD, "name", { configurable: true, value: "get contentDocument" }); } catch (_) {}
              try { Object.defineProperty(innerSubCD, "length", { configurable: true, value: 0 }); } catch (_) {}
              const patchedSubCD = new Proxy(innerSubCD, {});
              nativeSource.set(patchedSubCD, "function get contentDocument() { [native code] }");
              Object.defineProperty(subWin.HTMLIFrameElement.prototype, "contentDocument", {
                configurable: true,
                enumerable: true,
                get: patchedSubCD,
              });
            }
          } catch (_) {}
        }
        if (typeof subWin.open === "function") {
          const origSubOpen = subWin.open;
          const origSubDesc = Object.getOwnPropertyDescriptor(subWin, "open");
          const patchedSubOpen = nativeLike(function open(...args) {
            const nestedWin = origSubOpen.apply(this, args);
            if (nestedWin) {
              try { patchSubWindow(nestedWin); } catch (_) {}
            }
            return nestedWin;
          }, origSubOpen, "open", origSubOpen.length);
          Object.defineProperty(subWin, "open", {
            configurable: origSubDesc ? origSubDesc.configurable : true,
            writable: origSubDesc ? origSubDesc.writable : true,
            enumerable: origSubDesc ? origSubDesc.enumerable : false,
            value: patchedSubOpen,
          });
        }
        for (const hook of subWindowSyncHooks) {
          try { hook(subWin); } catch (_) {}
        }
      } catch (_) {}
    };

    try {
      if (typeof HTMLIFrameElement !== "undefined") {
        const desc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, "contentWindow");
        if (desc && typeof desc.get === "function") {
          const origCW = desc.get;
          let innerCW;
          const holderCW = {
            get contentWindow() {
              try {
                const subWin = origCW.call(this);
                if (subWin) patchSubWindow(subWin);
                return subWin;
              } catch (err) {
                stripStackFrame(err, innerCW, "get contentWindow");
                throw err;
              }
            }
          };
          innerCW = Object.getOwnPropertyDescriptor(holderCW, "contentWindow").get;
          try { Object.defineProperty(innerCW, "name", { configurable: true, value: "get contentWindow" }); } catch (_) {}
          try { Object.defineProperty(innerCW, "length", { configurable: true, value: 0 }); } catch (_) {}
          const patchedCW = new Proxy(innerCW, {});
          nativeSource.set(patchedCW, "function get contentWindow() { [native code] }");
          Object.defineProperty(HTMLIFrameElement.prototype, "contentWindow", {
            configurable: true,
            enumerable: true,
            get: patchedCW,
          });
        }
        const docDesc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, "contentDocument");
        if (docDesc && typeof docDesc.get === "function") {
          const origCD = docDesc.get;
          let innerCD;
          const holderCD = {
            get contentDocument() {
              try {
                const subDoc = origCD.call(this);
                if (subDoc && subDoc.defaultView) patchSubWindow(subDoc.defaultView);
                return subDoc;
              } catch (err) {
                stripStackFrame(err, innerCD, "get contentDocument");
                throw err;
              }
            }
          };
          innerCD = Object.getOwnPropertyDescriptor(holderCD, "contentDocument").get;
          try { Object.defineProperty(innerCD, "name", { configurable: true, value: "get contentDocument" }); } catch (_) {}
          try { Object.defineProperty(innerCD, "length", { configurable: true, value: 0 }); } catch (_) {}
          const patchedCD = new Proxy(innerCD, {});
          nativeSource.set(patchedCD, "function get contentDocument() { [native code] }");
          Object.defineProperty(HTMLIFrameElement.prototype, "contentDocument", {
            configurable: true,
            enumerable: true,
            get: patchedCD,
          });
        }

        let sboxBootstrapCache = null;
        const getSboxBootstrap = () => {
          if (sboxBootstrapCache !== null) return sboxBootstrapCache;
          const claimedOs = String(CFG.os || "").toLowerCase();
          sboxBootstrapCache = '<script>' + ${JSON.stringify(sboxRuntimeSource)} + '(' + JSON.stringify({
            platform: CFG.platform,
            vendor: CFG.vendor,
            userAgent: CFG.userAgent,
            hardwareConcurrency: CFG.hardwareConcurrency,
            maxTouchPoints: CFG.maxTouchPoints,
            deviceMemory: CFG.deviceMemory,
            isMobile: MOBILE,
            isTouch: Boolean(CFG.mobile || CFG.mobileDevice),
            isIos: isIosPersona,
            os: CFG.os || "",
            languages: CFG.languages,
            timezone: CFG.timezone,
            screen: CFG.screen,
            mediaPrefs: CFG.mediaPreferences || null,
            uaData: !isIosPersona && CFG.uaMeta ? CFG.uaMeta : null,
            webrtc: CFG.webrtc === "disabled"
              ? { mode: "disabled" }
              : (CFG.webrtc === "proxy" && CFG.webrtcAddress
                ? { mode: "proxy", address: String(CFG.webrtcAddress), localMdns: String(CFG.webrtcLocalMdns || "") }
                : null),
            webgpu: !isIosPersona && CFG.webgpu && CFG.webgpu.mode && CFG.webgpu.mode !== "real"
              ? { mode: CFG.webgpu.mode, gpu: CFG.webgpu.gpu || null }
              : null,
            connection: !isIosPersona && CFG.connection ? CFG.connection : null,
            battery: !isIosPersona && CFG.battery && CFG.battery.mode && CFG.battery.mode !== "real"
              ? CFG.battery : null,
            mediaDevices: CFG.mediaDevices && ((CFG.mediaDevices.mode && CFG.mediaDevices.mode !== "real") || CFG.mediaDevices.blockCapture)
              ? CFG.mediaDevices : null,
            speech: CFG.speech && (CFG.speech.mode === "blocked" || (CFG.speech.mode === "noise" && Array.isArray(CFG.speech.voices)))
              ? CFG.speech : null,
            webgl: CFG.webgl && (CFG.webgl.mode === "blocked" || CFG.webgl.mode === "noise" || (CFG.webgl.metaMode && CFG.webgl.metaMode !== "real"))
              ? { mode: CFG.webgl.mode || "real", metaMode: CFG.webgl.metaMode || "real", vendor: CFG.webgl.vendor || "", renderer: CFG.webgl.renderer || "", gpu: CFG.webgl.gpu || null }
              : null,
            fonts: CFG.fonts && ((Array.isArray(CFG.fonts.list) && CFG.fonts.list.length) || (Array.isArray(CFG.fonts.foreign) && CFG.fonts.foreign.length))
              ? { list: CFG.fonts.list || [], foreign: CFG.fonts.foreign || [], blocked: CFG.fonts.blocked || "" }
              : null,
            audio: CFG.audio && CFG.audio.mode === "noise" && (claimedOs.includes("win") || claimedOs.includes("linux") || claimedOs.includes("mac"))
              ? { os: CFG.os || "" }
              : null,
            bridgeToken: BRIDGE_TOKEN
          }).replace(/</g, "\\u003c") + ');<\/script>';
          return sboxBootstrapCache;
        };

        const allowedSrcdocFonts = new Set(
          CFG.fonts && Array.isArray(CFG.fonts.list)
            ? CFG.fonts.list.map((n) => String(n || "").trim().replace(/\\s+/g, " ").toLowerCase()).filter(Boolean)
            : []
        );
        const blockedSrcdocFont = String((CFG.fonts && CFG.fonts.blocked) || "SysFallback0000");
        const sanitizeSrcdocCssBlock = (css) => {
          if (!allowedSrcdocFonts.size || typeof css !== "string") return css;
          const lower = css.toLowerCase();
          if (lower.indexOf("@font-face") === -1 || lower.indexOf("local") === -1) return css;
          let out = "", cursor = 0, search = 0;
          while (search < css.length) {
            const at = lower.indexOf("@font-face", search);
            if (at === -1) break;
            let i = at + 10;
            while (i < css.length && /\\s/.test(css[i])) i += 1;
            if (css[i] !== "{") { search = at + 10; continue; }
            const bodyStart = i + 1;
            let j = bodyStart, depth = 1;
            while (j < css.length && depth > 0) {
              const ch = css[j];
              if (ch === '"' || ch === "'") {
                j += 1;
                while (j < css.length && css[j] !== ch) { if (css[j] === "\\\\") j += 1; j += 1; }
              } else if (ch === "{") depth += 1;
              else if (ch === "}") { depth -= 1; if (depth === 0) break; }
              j += 1;
            }
            if (depth !== 0) break;
            const cleanBody = css.slice(bodyStart, j).replace(/\\blocal\\s*\\(\\s*(?:"([^"]*)"|'([^']*)'|([^)'"]*))\\s*\\)/gi, (tok, a, b, c) => {
              const fam = String(a ?? b ?? c ?? "").trim().replace(/\\s+/g, " ").toLowerCase();
              return allowedSrcdocFonts.has(fam) ? tok : 'local("' + blockedSrcdocFont + '")';
            });
            out += css.slice(cursor, bodyStart) + cleanBody + "}";
            cursor = j + 1;
            search = cursor;
          }
          return cursor === 0 ? css : out + css.slice(cursor);
        };
        const sanitizeSrcdocFontStyles = (html) => {
          if (!allowedSrcdocFonts.size || typeof html !== "string") return html;
          const low = html.toLowerCase();
          if (low.indexOf("@font-face") === -1 || low.indexOf("local") === -1) return html;
          return html.replace(/(<style\\b[^>]*>)([\\s\\S]*?)(<\\/style>)/gi, (_m, open, body, close) => open + sanitizeSrcdocCssBlock(body) + close);
        };

        const isSrcdocName = (name) => name === "srcdoc" || (typeof name === "string" && name.length === 6 && name.toLowerCase() === "srcdoc");
        ${String(insertBootstrapBeforeScripts)}
        const cleanSrcdoc = (val) => {
          if (typeof val !== "string" || (!val.includes(BRIDGE_TOKEN) && !val.includes("sboxNative") && !val.includes("setSboxNative"))) return val;
          let out = val;
          while (true) {
            const lower = out.toLowerCase();
            const start = lower.indexOf("<script");
            if (start === -1) break;
            let cur = start;
            let matched = false;
            while (cur !== -1) {
              const gt = out.indexOf(">", cur + 7);
              if (gt === -1) break;
              const end = lower.indexOf("</script>", gt + 1);
              if (end === -1) break;
              const head = out.slice(cur, gt + 1);
              const body = out.slice(gt + 1, end);
              if (/^<script(?:[\\s]+nonce="[A-Za-z0-9+\\/_=-]*")?>$/i.test(head) && body.startsWith("(") && (body.includes(BRIDGE_TOKEN) || body.includes("sboxNative") || body.includes("setSboxNative"))) {
                out = out.slice(0, cur) + out.slice(end + 9);
                matched = true;
                break;
              }
              cur = lower.indexOf("<script", cur + 7);
            }
            if (!matched) break;
          }
          return out;
        };

        const decodeBasicHtmlAttr = (value) => value.replace(/&(#x[\\da-f]+|#\\d+|amp|quot|apos|lt|gt);/gi, (match, ent) => {
          const low = ent.toLowerCase();
          if (low === "amp") return "&";
          if (low === "quot") return '"';
          if (low === "apos") return "'";
          if (low === "lt") return "<";
          if (low === "gt") return ">";
          if (low[0] === "#") {
            const code = low[1] === "x" ? parseInt(low.slice(2), 16) : parseInt(low.slice(1), 10);
            if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return match;
            return String.fromCodePoint(code);
          }
          return match;
        });
        ${quoteSrcdoc.toString()}
        const isHtmlSpace = (ch) => ch === " " || ch === "\\t" || ch === "\\n" || ch === "\\r" || ch === "\\f";
        const isTagEndBoundary = (ch) => !ch || isHtmlSpace(ch) || ch === "/" || ch === ">";
        const RAW_TAGS = new Set(["script", "style", "textarea", "title", "xmp", "noembed", "noframes", "noscript"]);
        const htmlLimit = ${MAX_HTML_BYTES};
        const htmlEncoder = new TextEncoder();
        const htmlBytes = value => htmlEncoder.encode(value).length;
        const transformSrcdocHtml = (html, mode) => {
          if (typeof html !== "string" || !html) return html;
          if (mode === "inject" && (html.length > htmlLimit || !/srcdoc/i.test(html))) return html;
          const remaining = mode === "inject" ? htmlLimit - htmlBytes(html) : Infinity;
          if (remaining < 0) return html;
          return rewriteSrcdocTree(html, mode, 0, remaining) ?? html;
        };
        const rewriteSrcdocTree = (html, mode, depth, remaining) => {
          if (depth > ${MAX_SRCDOC_DEPTH}) return mode === "inject" ? null : html;
          if (mode === "inject") {
            if (html.toLowerCase().indexOf("srcdoc") === -1) return html;
          } else {
            if (!html.includes(BRIDGE_TOKEN) && !html.includes("sboxNative") && !html.includes("setSboxNative")) return html;
          }
          const edits = [];
          const len = html.length;
          for (let i = 0; i < len;) {
            const start = html.indexOf("<", i);
            if (start < 0) break;
            if (html.startsWith("<!--", start)) {
              const closeIdx = html.indexOf("-->", start + 4);
              if (closeIdx < 0) break;
              i = closeIdx + 3;
              continue;
            }
            if (html[start + 1] === "!" || html[start + 1] === "?") {
              const gt = html.indexOf(">", start + 2);
              if (gt < 0) break;
              i = gt + 1;
              continue;
            }
            let p = start + 1;
            const closing = html[p] === "/";
            if (closing) p += 1;
            const nameStart = p;
            if (!/[a-z]/i.test(html[p] || "")) { i = start + 1; continue; }
            while (p < len && !isTagEndBoundary(html[p])) p += 1;
            const tagName = html.slice(nameStart, p).toLowerCase();
            let srcdocSpan = null;
            let tagEnd = -1;
            while (p < len) {
              while (p < len && (isHtmlSpace(html[p]) || html[p] === "/")) p += 1;
              if (html[p] === ">") { tagEnd = p + 1; break; }
              if (p >= len) break;
              const aBegin = p;
              while (p < len && !isHtmlSpace(html[p]) && html[p] !== "/" && html[p] !== "=" && html[p] !== "<" && html[p] !== ">") p += 1;
              if (aBegin === p) { p += 1; continue; }
              const attrName = html.slice(aBegin, p).toLowerCase();
              while (p < len && isHtmlSpace(html[p])) p += 1;
              let valStart = p, valEnd = p, rawVal = "";
              if (html[p] === "=") {
                p += 1;
                while (p < len && isHtmlSpace(html[p])) p += 1;
                valStart = p;
                if (html[p] === '"' || html[p] === "'") {
                  const q = html[p++];
                  const from = p;
                  while (p < len && html[p] !== q) p += 1;
                  if (p >= len) { tagEnd = -1; break; }
                  rawVal = html.slice(from, p++);
                } else {
                  const from = p;
                  while (p < len && !isHtmlSpace(html[p]) && html[p] !== ">") p += 1;
                  rawVal = html.slice(from, p);
                }
                valEnd = p;
              }
              if (!closing && tagName === "iframe" && attrName === "srcdoc" && !srcdocSpan && valStart < valEnd) {
                srcdocSpan = { start: valStart, end: valEnd, decoded: decodeBasicHtmlAttr(rawVal) };
              }
            }
            if (tagEnd < 0) { i = start + 1; continue; }
            i = tagEnd;
            if (closing) continue;
            if (tagName === "plaintext") break;
            if (srcdocSpan) {
              const cur = srcdocSpan.decoded;
              const cleanedCur = cleanSrcdoc(cur);
              const inject = mode === "inject" && cleanedCur.length > 0;
              const child = rewriteSrcdocTree(inject ? sanitizeSrcdocFontStyles(cleanedCur) : cleanedCur, mode, depth + 1, remaining);
              if (child === null) return null;
              const next = inject ? insertBootstrapBeforeScripts(child, getSboxBootstrap()) : child;
              if (next !== cur) {
                const { start, end } = srcdocSpan;
                const oldBytes = mode === "inject" ? htmlBytes(html.slice(start, end)) : 0;
                const result = quoteSrcdoc(next, remaining + oldBytes, htmlBytes);
                if (!result) return null;
                remaining -= Math.max(0, result.bytes - oldBytes);
                edits.push({ start, end, value: result.quoted });
              }
            }
            if (RAW_TAGS.has(tagName) || tagName === "iframe") {
              const closeTag = new RegExp("</" + tagName + "(?=[\\\\t\\\\n\\\\f\\\\r />])", "gi");
              closeTag.lastIndex = tagEnd;
              const mClose = closeTag.exec(html);
              if (!mClose) break;
              const gtClose = html.indexOf(">", mClose.index);
              i = gtClose >= 0 ? gtClose + 1 : mClose.index + tagName.length + 3;
            }
          }
          if (!edits.length) return html;
          let out = "", cursor = 0;
          for (let e = 0; e < edits.length; e += 1) {
            out += html.slice(cursor, edits[e].start) + edits[e].value;
            cursor = edits[e].end;
          }
          return out + html.slice(cursor);
        };

        // Validate cached originals against the current DOM value. Native
        // removal, replacement and Attr edits may bypass Element setters.
        const rawSrcdocMap = new WeakMap();
        const readSrcdoc = (el, current) => {
          const entry = rawSrcdocMap.get(el);
          if (entry && current === entry.patched) return entry.raw;
          if (entry) rawSrcdocMap.delete(el);
          return cleanSrcdoc(current);
        };
        const patchSrcdocValue = (val) => {
          if (typeof val !== "string" || !val || val.length > htmlLimit) return val;
          const sanitized = sanitizeSrcdocFontStyles(cleanSrcdoc(val));
          const tag = getSboxBootstrap();
          const remaining = htmlLimit - htmlBytes(sanitized) - htmlBytes(tag);
          if (remaining < 0) return val;
          const child = rewriteSrcdocTree(sanitized, "inject", 1, remaining);
          return child === null ? val : insertBootstrapBeforeScripts(child, tag);
        };
        const writeSrcdoc = (el, raw, write) => {
          let patched = raw;
          try { patched = patchSrcdocValue(raw); } catch (_) {}
          const result = write(patched);
          if (patched !== raw) rawSrcdocMap.set(el, { raw, patched });
          else rawSrcdocMap.delete(el);
          return result;
        };
        const attrValue = typeof Attr !== "undefined" && Object.getOwnPropertyDescriptor(Attr.prototype, "value");
        const bindSrcdocAttr = (attr) => {
          if (!attrValue?.get || !attrValue?.set || Object.hasOwn(attr, "value")) return;
          try {
            Object.defineProperty(attr, "value", {
              configurable: true, enumerable: attrValue.enumerable,
              get() { return readSrcdoc(this.ownerElement, attrValue.get.call(this)); },
              set(val) {
                const el = this.ownerElement;
                if (!(el instanceof HTMLIFrameElement)) return attrValue.set.call(this, val);
                return writeSrcdoc(el, val, patched => attrValue.set.call(this, patched));
              },
            });
          } catch (_) {}
        };
        const srcdocDesc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, "srcdoc");
        if (srcdocDesc && typeof srcdocDesc.set === "function") {
          const origSetSrcdoc = srcdocDesc.set;
          const origGetSrcdoc = srcdocDesc.get;
          Object.defineProperty(HTMLIFrameElement.prototype, "srcdoc", {
            configurable: true,
            enumerable: true,
            get: nativeGetter("srcdoc", function() {
              return readSrcdoc(this, origGetSrcdoc.call(this));
            }),
            set: nativeSetter("srcdoc", function(val) {
              return writeSrcdoc(this, val, patched => origSetSrcdoc.call(this, patched));
            }),
          });
        }
        if (typeof Element !== "undefined" && Element.prototype.getAttribute) {
          const origGetAttribute = Element.prototype.getAttribute;
          Element.prototype.getAttribute = nativeLike(function getAttribute(name, ...args) {
            const val = origGetAttribute.call(this, name, ...args);
            if (isSrcdocName(name)) return readSrcdoc(this, val);
            return val;
          }, origGetAttribute, "getAttribute", 1);
        }
        if (typeof Element !== "undefined" && Element.prototype.getAttributeNS) {
          const origGetAttributeNS = Element.prototype.getAttributeNS;
          Element.prototype.getAttributeNS = nativeLike(function getAttributeNS(ns, name, ...args) {
            const val = origGetAttributeNS.call(this, ns, name, ...args);
            if (!ns && isSrcdocName(name)) return readSrcdoc(this, val);
            return val;
          }, origGetAttributeNS, "getAttributeNS", 2);
        }
        if (typeof Element !== "undefined" && Element.prototype.getAttributeNode) {
          const origGetAttributeNode = Element.prototype.getAttributeNode;
          Element.prototype.getAttributeNode = nativeLike(function getAttributeNode(name, ...args) {
            const node = origGetAttributeNode.call(this, name, ...args);
            if (node && !node.namespaceURI && isSrcdocName(name)) bindSrcdocAttr(node);
            return node;
          }, origGetAttributeNode, "getAttributeNode", 1);
        }
        if (typeof Element !== "undefined" && Element.prototype.setAttribute) {
          const origSetAttribute = Element.prototype.setAttribute;
          Element.prototype.setAttribute = nativeLike(function setAttribute(name, val, ...args) {
            if (isSrcdocName(name) && typeof HTMLIFrameElement !== "undefined" && this instanceof HTMLIFrameElement) {
              return writeSrcdoc(this, val, patched => origSetAttribute.call(this, name, patched, ...args));
            }
            return origSetAttribute.call(this, name, val, ...args);
          }, origSetAttribute, "setAttribute", 2);
        }
        if (typeof Element !== "undefined" && Element.prototype.setAttributeNS) {
          const origSetAttributeNS = Element.prototype.setAttributeNS;
          Element.prototype.setAttributeNS = nativeLike(function setAttributeNS(ns, name, val, ...args) {
            if (!ns && isSrcdocName(name) && typeof HTMLIFrameElement !== "undefined" && this instanceof HTMLIFrameElement) {
              return writeSrcdoc(this, val, patched => origSetAttributeNS.call(this, ns, name, patched, ...args));
            }
            return origSetAttributeNS.call(this, ns, name, val, ...args);
          }, origSetAttributeNS, "setAttributeNS", 3);
        }
        for (const methodName of ["setAttributeNode", "setAttributeNodeNS"]) {
          if (typeof Element !== "undefined" && typeof Element.prototype[methodName] === "function") {
            const origSetNode = Element.prototype[methodName];
            Element.prototype[methodName] = nativeLike(function (attr, ...args) {
              if (attr && !attr.ownerElement && !attr.namespaceURI && isSrcdocName(attr.name)
                && this instanceof HTMLIFrameElement && attrValue?.set) {
                const raw = attr.value;
                const result = writeSrcdoc(this, raw, patched => {
                  if (patched !== raw) attrValue.set.call(attr, patched);
                  try { return origSetNode.call(this, attr, ...args); }
                  catch (error) {
                    if (patched !== raw) attrValue.set.call(attr, raw);
                    throw error;
                  }
                });
                bindSrcdocAttr(attr);
                return result;
              }
              return origSetNode.call(this, attr, ...args);
            }, origSetNode, methodName, 1);
          }
        }
        if (typeof Element !== "undefined" && typeof Element.prototype.removeAttribute === "function") {
          const origRemoveAttr = Element.prototype.removeAttribute;
          Element.prototype.removeAttribute = nativeLike(function removeAttribute(name, ...args) {
            if (isSrcdocName(name)) rawSrcdocMap.delete(this);
            return origRemoveAttr.call(this, name, ...args);
          }, origRemoveAttr, "removeAttribute", 1);
        }
        if (typeof Element !== "undefined" && typeof Element.prototype.removeAttributeNS === "function") {
          const origRemoveAttrNS = Element.prototype.removeAttributeNS;
          Element.prototype.removeAttributeNS = nativeLike(function removeAttributeNS(ns, name, ...args) {
            if (!ns && isSrcdocName(name)) rawSrcdocMap.delete(this);
            return origRemoveAttrNS.call(this, ns, name, ...args);
          }, origRemoveAttrNS, "removeAttributeNS", 2);
        }
        for (const [proto, propName] of [
          [typeof Element !== "undefined" ? Element.prototype : null, "innerHTML"],
          [typeof Element !== "undefined" ? Element.prototype : null, "outerHTML"],
          [typeof ShadowRoot !== "undefined" ? ShadowRoot.prototype : null, "innerHTML"],
        ]) {
          if (!proto) continue;
          const desc = Object.getOwnPropertyDescriptor(proto, propName);
          if (!desc || typeof desc.set !== "function" || typeof desc.get !== "function" || !desc.configurable) continue;
          const origGet = desc.get;
          const origSet = desc.set;
          Object.defineProperty(proto, propName, {
            configurable: desc.configurable,
            enumerable: desc.enumerable,
            get: nativeLike(function () {
              return transformSrcdocHtml(origGet.call(this), "clean");
            }, origGet, "get " + propName, 0),
            set: nativeLike(function (val) {
              const rewritten = typeof val === "string" ? transformSrcdocHtml(val, "inject") : val;
              return origSet.call(this, rewritten);
            }, origSet, "set " + propName, 1),
          });
        }
        if (typeof Element !== "undefined" && typeof Element.prototype.insertAdjacentHTML === "function") {
          const origInsertAdj = Element.prototype.insertAdjacentHTML;
          Element.prototype.insertAdjacentHTML = nativeLike(function insertAdjacentHTML(position, text) {
            const rewritten = typeof text === "string" ? transformSrcdocHtml(text, "inject") : text;
            return origInsertAdj.call(this, position, rewritten);
          }, origInsertAdj, "insertAdjacentHTML", 2);
        }
        if (typeof Range !== "undefined" && Range.prototype && typeof Range.prototype.createContextualFragment === "function") {
          const origCreateFrag = Range.prototype.createContextualFragment;
          Range.prototype.createContextualFragment = nativeLike(function createContextualFragment(fragment) {
            const rewritten = typeof fragment === "string" ? transformSrcdocHtml(fragment, "inject") : fragment;
            return origCreateFrag.call(this, rewritten);
          }, origCreateFrag, "createContextualFragment", 1);
        }
        if (typeof DOMParser !== "undefined" && DOMParser.prototype && typeof DOMParser.prototype.parseFromString === "function") {
          const origParse = DOMParser.prototype.parseFromString;
          DOMParser.prototype.parseFromString = nativeLike(function parseFromString(str, type) {
            const isHtmlType = type === "text/html" || type === "application/xhtml+xml";
            const rewritten = isHtmlType && typeof str === "string" ? transformSrcdocHtml(str, "inject") : str;
            return origParse.call(this, rewritten, type);
          }, origParse, "parseFromString", 2);
        }
        const elGetAttrForSrcdoc = typeof Element !== "undefined" && Element.prototype && Element.prototype.getAttribute;
        const shadowModeGetForSrcdoc = typeof ShadowRoot !== "undefined" && ShadowRoot.prototype
          ? Object.getOwnPropertyDescriptor(ShadowRoot.prototype, "mode")?.get
          : null;
        const docCompatGetForSrcdoc = typeof Document !== "undefined" && Document.prototype
          ? Object.getOwnPropertyDescriptor(Document.prototype, "compatMode")?.get
          : null;
        const isTrustedHtmlValue = (val) => typeof TrustedHTML === "function" && val instanceof TrustedHTML;
        for (const [proto, label, checkReceiver] of [
          [typeof Element !== "undefined" ? Element.prototype : null, "Element", elGetAttrForSrcdoc],
          [typeof ShadowRoot !== "undefined" ? ShadowRoot.prototype : null, "ShadowRoot", shadowModeGetForSrcdoc],
        ]) {
          if (!proto || typeof proto.setHTMLUnsafe !== "function") continue;
          const origDesc = Object.getOwnPropertyDescriptor(proto, "setHTMLUnsafe");
          const origSetHtmlUnsafe = proto.setHTMLUnsafe;
          const wrappedSetHtmlUnsafe = nativeLike(function setHTMLUnsafe(html, ...rest) {
            if (!arguments.length) return origSetHtmlUnsafe.apply(this, arguments);
            if (typeof checkReceiver === "function") {
              try { checkReceiver.call(this, ""); } catch (_) { return origSetHtmlUnsafe.apply(this, arguments); }
            }
            if (isTrustedHtmlValue(html)) return origSetHtmlUnsafe.apply(this, arguments);
            const rawHtml = typeof html === "string" ? html : String(html);
            const rewritten = transformSrcdocHtml(rawHtml, "inject");
            return origSetHtmlUnsafe.call(this, rewritten, ...rest);
          }, origSetHtmlUnsafe, "setHTMLUnsafe", origSetHtmlUnsafe.length);
          try {
            Object.defineProperty(proto, "setHTMLUnsafe", {
              configurable: origDesc ? origDesc.configurable : true,
              enumerable: origDesc ? origDesc.enumerable : true,
              writable: origDesc ? origDesc.writable : true,
              value: wrappedSetHtmlUnsafe,
            });
          } catch (_) {}
        }
        if (typeof Document !== "undefined" && typeof Document.parseHTMLUnsafe === "function") {
          const origParseUnsafe = Document.parseHTMLUnsafe;
          const origDesc = Object.getOwnPropertyDescriptor(Document, "parseHTMLUnsafe");
          const wrappedParseUnsafe = nativeLike(function parseHTMLUnsafe(html, ...rest) {
            if (!arguments.length || isTrustedHtmlValue(html)) return origParseUnsafe.apply(this, arguments);
            const rawHtml = typeof html === "string" ? html : String(html);
            const rewritten = transformSrcdocHtml(rawHtml, "inject");
            return origParseUnsafe.call(this, rewritten, ...rest);
          }, origParseUnsafe, "parseHTMLUnsafe", origParseUnsafe.length);
          try {
            Object.defineProperty(Document, "parseHTMLUnsafe", {
              configurable: origDesc ? origDesc.configurable : true,
              enumerable: origDesc ? origDesc.enumerable : true,
              writable: origDesc ? origDesc.writable : true,
              value: wrappedParseUnsafe,
            });
          } catch (_) {}
        }
        for (const docWriteName of ["write", "writeln"]) {
          if (typeof Document !== "undefined" && Document.prototype && typeof Document.prototype[docWriteName] === "function") {
            const origDocWrite = Document.prototype[docWriteName];
            Document.prototype[docWriteName] = nativeLike(function (...chunks) {
              if (!chunks.length) return origDocWrite.apply(this, arguments);
              if (typeof docCompatGetForSrcdoc === "function") {
                try { docCompatGetForSrcdoc.call(this); } catch (_) { return origDocWrite.apply(this, arguments); }
              }
              if (chunks.some(isTrustedHtmlValue)) return origDocWrite.apply(this, arguments);
              const joined = chunks.map((c) => (typeof c === "string" ? c : String(c))).join("");
              const rewritten = transformSrcdocHtml(joined, "inject");
              return origDocWrite.call(this, rewritten);
            }, origDocWrite, docWriteName, origDocWrite.length);
          }
        }
        if ((isIosPersona || allowedSrcdocFonts.size) && typeof Blob === "function" && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
          const OrigHtmlBlob = Blob;
          const nativeBlobTypeGet = Object.getOwnPropertyDescriptor(OrigHtmlBlob.prototype, "type")?.get;
          const htmlBlobInfo = new WeakMap();
          const rawToCleanHtmlBlob = new Map();
          const cleanToRawHtmlBlob = new Map();
          const extractHtmlBlobText = (parts) => {
            if (!Array.isArray(parts) || Object.getPrototypeOf(parts) !== Array.prototype) return null;
            if (Object.getOwnPropertyDescriptor(parts, Symbol.iterator)) return null;
            try {
              const chunks = [];
              let totalLen = 0;
              for (let i = 0; i < parts.length; i += 1) {
                const d = Object.getOwnPropertyDescriptor(parts, String(i));
                if (!d || !Object.prototype.hasOwnProperty.call(d, "value")) return null;
                const p = d.value;
                if (typeof p === "string") {
                  const enc = new TextEncoder().encode(p);
                  chunks.push(enc); totalLen += enc.byteLength;
                } else if (p instanceof ArrayBuffer) {
                  const u8 = new Uint8Array(p);
                  chunks.push(u8); totalLen += u8.byteLength;
                } else if (ArrayBuffer.isView(p)) {
                  const u8 = new Uint8Array(p.buffer, p.byteOffset, p.byteLength);
                  chunks.push(u8); totalLen += u8.byteLength;
                } else if (p && htmlBlobInfo.has(p)) {
                  const enc = new TextEncoder().encode(htmlBlobInfo.get(p).text);
                  chunks.push(enc); totalLen += enc.byteLength;
                } else {
                  return null;
                }
                if (totalLen > 2097152) return null;
              }
              const joined = new Uint8Array(totalLen);
              let off = 0;
              for (let i = 0; i < chunks.length; i += 1) { joined.set(chunks[i], off); off += chunks[i].byteLength; }
              return new TextDecoder("utf-8").decode(joined);
            } catch (_) { return null; }
          };
          const looksLikeHtmlText = (t) => {
            if (typeof t !== "string") return false;
            const trimmed = t.trimStart();
            return trimmed.startsWith("<") && /<(?:!doctype|html|head|body|script|style|iframe)\\b/i.test(trimmed);
          };
          let PatchedHtmlBlob;
          PatchedHtmlBlob = new Proxy(OrigHtmlBlob, {
            construct(target, args, newTarget) {
              const instance = Reflect.construct(target, args, newTarget === PatchedHtmlBlob ? target : newTarget);
              let typeStr = "";
              try { typeStr = typeof nativeBlobTypeGet === "function" ? nativeBlobTypeGet.call(instance) : String(instance.type || ""); } catch (_) {}
              const lowType = typeStr.toLowerCase();
              if (!lowType || lowType.includes("text/html") || lowType.includes("xhtml")) {
                const text = extractHtmlBlobText(args[0]);
                if (text !== null && (lowType.includes("html") || looksLikeHtmlText(text))) {
                  htmlBlobInfo.set(instance, { text, type: typeStr || "text/html" });
                }
              }
              return instance;
            },
          });
          nativeLike(PatchedHtmlBlob, OrigHtmlBlob, "Blob", OrigHtmlBlob.length, true);
          try {
            const bDesc = Object.getOwnPropertyDescriptor(window, "Blob");
            if (bDesc) Object.defineProperty(window, "Blob", { ...bDesc, value: PatchedHtmlBlob });
            const cDesc = Object.getOwnPropertyDescriptor(OrigHtmlBlob.prototype, "constructor");
            if (cDesc) Object.defineProperty(OrigHtmlBlob.prototype, "constructor", { ...cDesc, value: PatchedHtmlBlob });
          } catch (_) {}

          const origCreateBlobUrl = URL.createObjectURL;
          const origRevokeBlobUrl = URL.revokeObjectURL;
          const rememberHtmlBlobPair = (rawUrl, cleanUrl) => {
            if (!rawUrl || !cleanUrl) return;
            if (!rawToCleanHtmlBlob.has(rawUrl) && rawToCleanHtmlBlob.size >= 256) {
              const oldRaw = rawToCleanHtmlBlob.keys().next().value;
              const oldClean = rawToCleanHtmlBlob.get(oldRaw);
              rawToCleanHtmlBlob.delete(oldRaw);
              if (oldClean) cleanToRawHtmlBlob.delete(oldClean);
            }
            rawToCleanHtmlBlob.set(rawUrl, cleanUrl);
            cleanToRawHtmlBlob.set(cleanUrl, rawUrl);
          };
          const iosBlobChromeCleaner = "<script>(function(){try{delete window.chrome;delete globalThis.chrome;var s=document.currentScript;if(s&&s.parentNode)s.parentNode.removeChild(s)}catch(_){}})()<" + "/script>";
          const createUrlDesc = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
          const wrappedCreateUrl = nativeLike(function createObjectURL(obj) {
            const rawUrl = origCreateBlobUrl.apply(this, arguments);
            const info = htmlBlobInfo.get(obj);
            if (!info) return rawUrl;
            let clean = info.text;
            if (allowedSrcdocFonts.size) clean = sanitizeSrcdocFontStyles(clean);
            if (isIosPersona && (info.type.toLowerCase().includes("html") || looksLikeHtmlText(clean)) && !clean.includes("delete window.chrome")) {
              clean = insertBootstrapBeforeScripts(clean, iosBlobChromeCleaner);
            }
            if (clean !== info.text) {
              const cleanBlob = new OrigHtmlBlob([clean], { type: info.type || "text/html" });
              const cleanUrl = origCreateBlobUrl.call(URL, cleanBlob);
              rememberHtmlBlobPair(rawUrl, cleanUrl);
              return cleanUrl;
            }
            return rawUrl;
          }, origCreateBlobUrl, "createObjectURL", 1);
          try {
            Object.defineProperty(URL, "createObjectURL", {
              configurable: createUrlDesc ? createUrlDesc.configurable : true,
              enumerable: createUrlDesc ? createUrlDesc.enumerable : true,
              writable: createUrlDesc ? createUrlDesc.writable : true,
              value: wrappedCreateUrl,
            });
          } catch (_) {}
          if (typeof origRevokeBlobUrl === "function") {
            const revokeDesc = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");
            const wrappedRevokeUrl = nativeLike(function revokeObjectURL(url) {
              let normalized;
              const args = Array.from(arguments);
              if (args.length) args[0] = { [Symbol.toPrimitive]() { normalized = "" + url; return normalized; } };
              const res = origRevokeBlobUrl.apply(this, args);
              if (cleanToRawHtmlBlob.has(normalized)) {
                const rawUrl = cleanToRawHtmlBlob.get(normalized);
                cleanToRawHtmlBlob.delete(normalized);
                rawToCleanHtmlBlob.delete(rawUrl);
                origRevokeBlobUrl.call(URL, rawUrl);
              } else if (rawToCleanHtmlBlob.has(normalized)) {
                const cleanUrl = rawToCleanHtmlBlob.get(normalized);
                rawToCleanHtmlBlob.delete(normalized);
                cleanToRawHtmlBlob.delete(cleanUrl);
                origRevokeBlobUrl.call(URL, cleanUrl);
              }
              return res;
            }, origRevokeBlobUrl, "revokeObjectURL", 1);
            try {
              Object.defineProperty(URL, "revokeObjectURL", {
                configurable: revokeDesc ? revokeDesc.configurable : true,
                enumerable: revokeDesc ? revokeDesc.enumerable : true,
                writable: revokeDesc ? revokeDesc.writable : true,
                value: wrappedRevokeUrl,
              });
            } catch (_) {}
          }
        }
      }
      if (typeof window !== "undefined" && typeof window.open === "function") {
        const origWindowOpen = window.open;
        const origDesc = Object.getOwnPropertyDescriptor(window, "open");
        const patchedWindowOpen = nativeLike(function open(...args) {
          const subWin = origWindowOpen.apply(this, args);
          if (subWin) {
            try {
              const targetUrl = typeof args[0] === "string" ? args[0].trim() : "";
              const baseTargetUrl = targetUrl.split(/[?#]/, 1)[0];
              if (!targetUrl || baseTargetUrl === "about:blank" || baseTargetUrl.startsWith("blob:")) {
                patchSubWindow(subWin);
              }
            } catch (_) {}
          }
          return subWin;
        }, origWindowOpen, "open", origWindowOpen.length);
        Object.defineProperty(window, "open", {
          configurable: origDesc ? origDesc.configurable : true,
          writable: origDesc ? origDesc.writable : true,
          enumerable: origDesc ? origDesc.enumerable : false,
          value: patchedWindowOpen,
        });
      }
    } catch (_) {}
    // These live on the prototype in a real build. Shadowing them on the instance added own
    // properties that a real document/viewport never carries, so the replacements are installed on
    // the prototype and keep the original enumerability.
    try {
      const viewport = window.visualViewport;
      const viewportProto = viewport ? Object.getPrototypeOf(viewport) : null;
      if (viewportProto) {
        const baseSizes = new WeakMap();
        const baselineFor = (instance, key, nativeDesc, fallback) => {
          let record = baseSizes.get(instance);
          if (!record) { record = {}; baseSizes.set(instance, record); }
          if (record[key] === undefined) {
            let value = fallback;
            try {
              if (nativeDesc && typeof nativeDesc.get === 'function') {
                const native = Number(nativeDesc.get.call(instance));
                if (Number.isFinite(native) && native > 0) value = native;
              }
            } catch (_) {}
            record[key] = value;
          }
          return record[key];
        };
        const widthDesc = rawVisualWidthDesc || Object.getOwnPropertyDescriptor(viewportProto, 'width');
        const heightDesc = rawVisualHeightDesc || Object.getOwnPropertyDescriptor(viewportProto, 'height');
        // A receiver other than the viewport we serve goes back to the original accessor, which keeps
        // the native brand check (and its TypeError) intact.
        if (widthDesc && typeof widthDesc.get === 'function') {
          Object.defineProperty(viewportProto, 'width', nativeAccessor('width', {
            configurable: true,
            enumerable: widthDesc.enumerable,
            get() {
              if (this !== viewport) return widthDesc.get.call(this);
              return liveViewportSize('width', baselineFor(this, 'w', widthDesc, initialInnerWidth));
            }
          }));
        }
        if (heightDesc && typeof heightDesc.get === 'function') {
          Object.defineProperty(viewportProto, 'height', nativeAccessor('height', {
            configurable: true,
            enumerable: heightDesc.enumerable,
            get() {
              if (this !== viewport) return heightDesc.get.call(this);
              return liveViewportSize('height', baselineFor(this, 'h', heightDesc, initialInnerHeight));
            }
          }));
        }
      }
    } catch (_) {}
    try {
      const docProto = (typeof Document !== 'undefined' && Document.prototype) || Object.getPrototypeOf(document);
      const forceDocFlag = (key) => {
        const existing = docProto ? Object.getOwnPropertyDescriptor(docProto, key) : null;
        if (!existing) return; // never invent an entry point the build does not expose
        const nativeGet = typeof existing.get === 'function' ? existing.get : null;
        Object.defineProperty(docProto, key, nativeAccessor(key, {
          configurable: true,
          enumerable: existing.enumerable,
          get() {
            // Foreign receivers are answered by the original accessor so its brand check still fires.
            if (this !== document) {
              if (nativeGet) return nativeGet.call(this);
              return false;
            }
            return true;
          }
        }));
      };
      forceDocFlag('fullscreenEnabled');
      forceDocFlag('webkitFullscreenEnabled');
    } catch (_) {}
    try {
      const listenedSubFrames = new WeakSet();
      const ensureSubWindow = (node) => {
        if (!node || node.nodeType !== 1) return;
        if (node.tagName === 'IFRAME' || node.tagName === 'FRAME') {
          try {
            if (node.contentWindow) patchSubWindow(node.contentWindow);
          } catch (_) {}
          if (!listenedSubFrames.has(node)) {
            listenedSubFrames.add(node);
            try {
              node.addEventListener('load', () => {
                try { if (node.contentWindow) patchSubWindow(node.contentWindow); } catch (_) {}
              }, true);
            } catch (_) {}
          }
        }
      };
      const observeRoot = document || document.documentElement;
      if (typeof MutationObserver === 'function' && observeRoot) {
        const observer = new MutationObserver((mutations) => {
          for (const m of mutations) {
            for (const n of m.addedNodes) {
              ensureSubWindow(n);
              if (n.nodeType === 1 && n.firstElementChild && n.querySelectorAll) {
                try {
                  n.querySelectorAll('iframe, frame').forEach(ensureSubWindow);
                } catch (_) {}
              }
            }
          }
        });
        observer.observe(observeRoot, { childList: true, subtree: true });
      }
    } catch (_) {}
  } catch (_) {}

`;
