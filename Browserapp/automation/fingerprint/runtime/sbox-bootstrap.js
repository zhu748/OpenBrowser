'use strict';

const crypto = require('crypto');
const { deriveFontPlaceholder } = require('../../font-placeholder');
const { compactRuntimeScript } = require('../compact-runtime-script');
const { normalizeNetworkInformation } = require('../../../shared/profile-values');

// Self-contained bootstrap evaluated inside sandboxed / dynamic srcdoc frames
// before page scripts execute. Serialized cleanly both in Node (for static HTTP
// HTML <iframe srcdoc="..."> rewriting) and in the browser DOM hook layer
// (document-screen.js) via JSON.stringify so escaping stays 1:1.
function sboxRuntimeFn(cfg) {
  try {
    try {
      const curScript = document.currentScript;
      if (curScript && curScript.parentNode) curScript.parentNode.removeChild(curScript);
    } catch (_) {}

    if (cfg && cfg.bridgeToken) {
      try {
        if (Function.prototype.toString.call(Function.prototype.toString, cfg.bridgeToken, 'documentInstalled') === true) return;
      } catch (_) {}
      try {
        if (Function.prototype.toString.call(Function.prototype.toString, cfg.bridgeToken, 'sboxInstalled') === true) return;
      } catch (_) {}
    }

    const sboxNative = new WeakMap();
    const setSboxNative = (fn, str) => {
      sboxNative.set(fn, str);
    };
    const makeSboxGetter = (prop, fn, origGetter, deferOrig) => {
      let inner;
      const h = {
        get [prop]() {
          try {
            const arg = deferOrig
              ? origGetter
              : (typeof origGetter === 'function' ? origGetter.call(this) : undefined);
            return fn.call(this, arg);
          } catch (err) {
            if (err && typeof Error.captureStackTrace === 'function') {
              try { Error.captureStackTrace(err, inner); } catch (_) {}
            }
            throw err;
          }
        },
      };
      inner = Object.getOwnPropertyDescriptor(h, prop).get;
      try { Object.defineProperty(inner, 'name', { configurable: true, value: 'get ' + prop }); } catch (_) {}
      try { Object.defineProperty(inner, 'length', { configurable: true, value: 0 }); } catch (_) {}
      const p = new Proxy(inner, {});
      setSboxNative(p, 'function get ' + prop + '() { [native code] }');
      return p;
    };
    const makeSboxSetter = (prop, fn) => {
      let inner;
      const h = {
        set [prop](val) {
          try {
            return fn.call(this, val);
          } catch (err) {
            if (err && typeof Error.captureStackTrace === 'function') {
              try { Error.captureStackTrace(err, inner); } catch (_) {}
            }
            throw err;
          }
        },
      };
      inner = Object.getOwnPropertyDescriptor(h, prop).set;
      try { Object.defineProperty(inner, 'name', { configurable: true, value: 'set ' + prop }); } catch (_) {}
      try { Object.defineProperty(inner, 'length', { configurable: true, value: 1 }); } catch (_) {}
      const p = new Proxy(inner, {});
      setSboxNative(p, 'function set ' + prop + '() { [native code] }');
      return p;
    };
    const makeSboxMethod = (fnName, fnLength, fn) => {
      let inner;
      const h = {
        [fnName](...args) {
          try {
            return fn.apply(this, args);
          } catch (err) {
            if (err && typeof Error.captureStackTrace === 'function') {
              try { Error.captureStackTrace(err, inner); } catch (_) {}
            }
            throw err;
          }
        },
      };
      inner = h[fnName];
      try { Object.defineProperty(inner, 'name', { configurable: true, value: fnName }); } catch (_) {}
      try { Object.defineProperty(inner, 'length', { configurable: true, value: fnLength }); } catch (_) {}
      const p = new Proxy(inner, {});
      setSboxNative(p, 'function ' + fnName + '() { [native code] }');
      return p;
    };

    const origToString = Function.prototype.toString;
    const peerFns = [];
    const peerSet = new WeakSet();
    const registerPeer = (fn) => {
      if (typeof fn !== 'function' || peerSet.has(fn)) return false;
      try { peerSet.add(fn); } catch (_) { return false; }
      if (peerFns.length < 16) peerFns.push(fn);
      return true;
    };
    let innerSboxToString;
    const holderToString = {
      toString(...args) {
        if (cfg && cfg.bridgeToken && args[0] === cfg.bridgeToken) {
          if (args[1] === 'sboxInstalled') return true;
          if (args[1] === 'registerPeer' && typeof args[2] === 'function') return registerPeer(args[2]);
          if (sboxNative.has(this)) return { bridge: true, token: cfg.bridgeToken, nativeText: sboxNative.get(this) };
          try {
            const inherited = origToString.call(this, ...args);
            if (inherited && typeof inherited === 'object' && inherited.bridge === true) return inherited;
          } catch (_) {}
          return null;
        }
        if (sboxNative.has(this)) return sboxNative.get(this);
        try {
          const out = origToString.call(this, ...args);
          if (!args.length && (out === 'function () { [native code] }' || !out.includes('[native code]'))) {
            for (let i = 0; i < peerFns.length; i++) {
              try {
                const res = peerFns[i].call(this, cfg.bridgeToken, 'resolveNative');
                const text = typeof res === 'string' ? res : (res && typeof res === 'object' && res.nativeText);
                if (typeof text === 'string' && text.includes('[native code]') && text !== 'function () { [native code] }') {
                  try { sboxNative.set(this, text); } catch (_) {}
                  return text;
                }
              } catch (_) {}
            }
          }
          return out;
        } catch (err) {
          if (err && typeof Error.captureStackTrace === 'function') {
            try { Error.captureStackTrace(err, innerSboxToString); } catch (_) {}
          }
          throw err;
        }
      },
    };
    innerSboxToString = holderToString.toString;
    try { Object.defineProperty(innerSboxToString, 'name', { configurable: true, value: 'toString' }); } catch (_) {}
    try { Object.defineProperty(innerSboxToString, 'length', { configurable: true, value: 0 }); } catch (_) {}
    const patchedToString = new Proxy(innerSboxToString, {});
    setSboxNative(patchedToString, 'function toString() { [native code] }');
    try {
      Object.defineProperty(Function.prototype, 'toString', {
        configurable: true,
        writable: true,
        value: patchedToString,
      });
    } catch (_) {}
    if (cfg && cfg.bridgeToken) {
      for (const rel of [window.parent, window.top, window.opener]) {
        try {
          if (!rel || rel === window || rel.closed) continue;
          const relToStr = rel.Function && rel.Function.prototype && rel.Function.prototype.toString;
          if (typeof relToStr === 'function') {
            registerPeer(relToStr);
            try { relToStr.call(relToStr, cfg.bridgeToken, 'registerPeer', patchedToString); } catch (_) {}
          }
        } catch (_) {}
      }
    }

    const isIosPersona = Boolean(cfg.isIos || cfg.platform === 'iPhone');
    if (typeof Navigator !== 'undefined' && Navigator.prototype) {
      const nav = Navigator.prototype;
      const patchSboxNav = (key, getterFn) => {
        if (!(key in nav)) return;
        const d = Object.getOwnPropertyDescriptor(nav, key);
        Object.defineProperty(nav, key, { configurable: true, enumerable: true, get: makeSboxGetter(key, getterFn, d && d.get) });
      };
      if (cfg.platform) patchSboxNav('platform', () => cfg.platform);
      if (cfg.vendor !== undefined) patchSboxNav('vendor', () => cfg.vendor);
      if (cfg.appVersion) patchSboxNav('appVersion', () => cfg.appVersion);
      if (cfg.hardwareConcurrency != null) patchSboxNav('hardwareConcurrency', () => cfg.hardwareConcurrency);
      if (cfg.maxTouchPoints != null) patchSboxNav('maxTouchPoints', () => cfg.maxTouchPoints);
      patchSboxNav('webdriver', () => false);
      if (isIosPersona) {
        for (const k of ['userAgentData', 'connection', 'getBattery', 'usb', 'hid', 'bluetooth', 'serial', 'deviceMemory', 'gpu']) {
          try { delete nav[k]; } catch (_) {}
          try { if (typeof navigator !== 'undefined') delete navigator[k]; } catch (_) {}
        }
        for (const g of ['NavigatorUAData', 'NetworkInformation', 'BatteryManager', 'USB', 'HID', 'Bluetooth', 'Serial', 'GPU', 'GPUAdapter', 'GPUDevice']) {
          try { if (g in window) delete window[g]; } catch (_) {}
        }
        try { delete window.chrome; } catch (_) {}
      } else if (cfg.deviceMemory != null) {
        patchSboxNav('deviceMemory', () => Math.min(8, cfg.deviceMemory));
      }
      if (cfg.userAgent) patchSboxNav('userAgent', () => cfg.userAgent);
      if (Array.isArray(cfg.languages)) {
        const frozen = Object.freeze([...cfg.languages]);
        patchSboxNav('languages', () => frozen);
        patchSboxNav('language', () => frozen[0] || 'en-US');
      }
    }
    if (!isIosPersona && cfg.uaData && typeof Navigator !== 'undefined' && Navigator.prototype) {
      try {
        const u = cfg.uaData;
        const brands = (u.brands || []).map((b) => ({ brand: String(b.brand), version: String(b.version) }));
        const publicBrands = Object.freeze(brands.map((item) => ({ ...item })));
        const fullVersionList = (u.fullVersionList || brands).map((b) => ({ brand: String(b.brand), version: String(b.version) }));
        const copyHintValue = (v) => (Array.isArray(v) ? v.map((item) => (typeof item === 'object' ? { ...item } : item)) : v);
        const fullVer = String(u.uaFullVersion || u.fullVersion || '');
        const highEntropy = {
          brands,
          fullVersionList,
          fullVersion: fullVer,
          platform: String(u.platform || ''),
          platformVersion: String(u.platformVersion || ''),
          architecture: String(u.architecture ?? ''),
          model: String(u.model || ''),
          mobile: Boolean(u.mobile),
          bitness: String(u.bitness ?? ''),
          wow64: Boolean(u.wow64),
          uaFullVersion: fullVer,
          formFactors: Array.isArray(u.formFactors) ? [...u.formFactors] : (u.mobile ? ['Mobile'] : ['Desktop']),
        };
        const parseHints = (hints) => {
          if (hints === null || hints === undefined || typeof hints === 'number' || typeof hints === 'boolean' || typeof hints === 'string' || typeof hints === 'symbol' || typeof hints === 'bigint') {
            throw new TypeError("Failed to execute 'getHighEntropyValues' on 'NavigatorUAData': The provided value cannot be converted to a sequence.");
          }
          const iter = hints[Symbol.iterator];
          if (typeof iter !== 'function') {
            throw new TypeError("Failed to execute 'getHighEntropyValues' on 'NavigatorUAData': The object must have a callable @@iterator property.");
          }
          return Array.from({ [Symbol.iterator]: () => iter.call(hints) }, (item) => {
            if (typeof item === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
            return String(item);
          });
        };
        if (typeof NavigatorUAData !== 'undefined' && NavigatorUAData.prototype) {
          const uProto = NavigatorUAData.prototype;
          const natBrand = Object.getOwnPropertyDescriptor(uProto, 'mobile')?.get;
          const isUaReceiver = (r) => {
            try { if (typeof natBrand === 'function') { natBrand.call(r); return true; } } catch (_) {}
            return false;
          };
          for (const [k, getter] of [
            ['brands', () => publicBrands],
            ['mobile', () => Boolean(u.mobile)],
            ['platform', () => String(u.platform || '')],
          ]) {
            const d = Object.getOwnPropertyDescriptor(uProto, k);
            Object.defineProperty(uProto, k, { configurable: true, enumerable: true, get: makeSboxGetter(k, getter, d && d.get) });
          }
          const origGeh = uProto.getHighEntropyValues;
          const origToJSON = uProto.toJSON;
          let ffReady = Promise.resolve(false);
          try {
            const realUad = navigator.userAgentData;
            if (realUad && typeof origGeh === 'function') {
              ffReady = Promise.resolve(origGeh.call(realUad, ['formFactors']))
                .then((res) => Boolean(res) && Array.isArray(res.formFactors), () => false);
            }
          } catch (_) {}
          Object.defineProperty(uProto, 'getHighEntropyValues', {
            configurable: true,
            writable: true,
            enumerable: true,
            value: makeSboxMethod('getHighEntropyValues', 1, function getHighEntropyValues(hints) {
              if (!isUaReceiver(this)) return Promise.reject(new TypeError("Failed to execute 'getHighEntropyValues' on 'NavigatorUAData': Illegal invocation"));
              if (arguments.length < 1) return Promise.reject(new TypeError("Failed to execute 'getHighEntropyValues' on 'NavigatorUAData': 1 argument required, but only 0 present."));
              let want;
              try { want = parseHints(hints); } catch (err) { return Promise.reject(err); }
              const snap = (ffSupported) => {
                const out = { brands: copyHintValue(brands), mobile: Boolean(u.mobile), platform: String(u.platform || '') };
                for (const h of want) {
                  if (Object.prototype.hasOwnProperty.call(highEntropy, h) && h !== 'fullVersion' && (h !== 'formFactors' || ffSupported)) {
                    out[h] = copyHintValue(highEntropy[h]);
                  }
                  if (h === 'uaFullVersion') out.uaFullVersion = fullVer;
                }
                return out;
              };
              return want.includes('formFactors') ? ffReady.then(snap) : Promise.resolve(snap(false));
            }),
          });
          Object.defineProperty(uProto, 'toJSON', {
            configurable: true,
            writable: true,
            enumerable: true,
            value: makeSboxMethod('toJSON', 0, function toJSON() {
              if (!isUaReceiver(this)) {
                if (typeof origToJSON === 'function') return origToJSON.apply(this, arguments);
                throw new TypeError('Illegal invocation');
              }
              return { brands: copyHintValue(brands), mobile: Boolean(u.mobile), platform: String(u.platform || '') };
            }),
          });
          try {
            const existingUad = navigator.userAgentData;
            if (existingUad) {
              for (const k of ['brands', 'mobile', 'platform', 'getHighEntropyValues', 'toJSON']) {
                try { delete existingUad[k]; } catch (_) {}
              }
            }
          } catch (_) {}
        }
      } catch (_) {}
    }
    if (cfg.screen && typeof Screen !== 'undefined' && Screen.prototype) {
      const scr = Screen.prototype;
      const patchSboxScr = (key, getterFn) => {
        const d = Object.getOwnPropertyDescriptor(scr, key);
        Object.defineProperty(scr, key, { configurable: true, enumerable: true, get: makeSboxGetter(key, getterFn, d && d.get) });
      };
      if (cfg.screen.width) patchSboxScr('width', () => cfg.screen.width);
      if (cfg.screen.height) patchSboxScr('height', () => cfg.screen.height);
      if (cfg.screen.availWidth) patchSboxScr('availWidth', () => cfg.screen.availWidth);
      if (cfg.screen.availHeight) patchSboxScr('availHeight', () => cfg.screen.availHeight);
      if (cfg.screen.availLeft != null) patchSboxScr('availLeft', () => cfg.screen.availLeft);
      if (cfg.screen.availTop != null) patchSboxScr('availTop', () => cfg.screen.availTop);
      if (cfg.screen.colorDepth != null) patchSboxScr('colorDepth', () => cfg.screen.colorDepth);
      if (cfg.screen.pixelDepth != null) patchSboxScr('pixelDepth', () => cfg.screen.pixelDepth);
      if (cfg.screen.devicePixelRatio != null) {
        try {
          const dprDesc = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio') || Object.getOwnPropertyDescriptor(Object.getPrototypeOf(window), 'devicePixelRatio');
          Object.defineProperty(window, 'devicePixelRatio', {
            configurable: (dprDesc && dprDesc.configurable) ?? true,
            enumerable: (dprDesc && dprDesc.enumerable) ?? true,
            get: makeSboxGetter('devicePixelRatio', () => cfg.screen.devicePixelRatio, dprDesc && dprDesc.get),
          });
        } catch (_) {}
      }
      if (!cfg.isMobile && (cfg.screen.availWidth || cfg.screen.availHeight)) {
        for (const [key, availVal, innerKey] of [['outerWidth', Number(cfg.screen.availWidth) || 0, 'innerWidth'], ['outerHeight', Number(cfg.screen.availHeight) || 0, 'innerHeight']]) {
          if (!(availVal > 0)) continue;
          try {
            const desc = Object.getOwnPropertyDescriptor(window, key) || Object.getOwnPropertyDescriptor(Object.getPrototypeOf(window), key);
            if (!desc || typeof desc.get !== 'function' || desc.configurable === false) continue;
            const origGet = desc.get;
            Object.defineProperty(window, key, {
              configurable: true,
              enumerable: desc.enumerable !== false,
              get: makeSboxGetter(key, function (rawVal) {
                const n = Number(rawVal) || 0;
                if (typeof document !== 'undefined' && (document.fullscreenElement || document.webkitFullscreenElement)) return n;
                let floor = 0;
                try { floor = Number(window[innerKey]) || 0; } catch (_) {}
                const cap = floor > 0 ? Math.max(availVal, floor) : availVal;
                return n > cap ? cap : n;
              }, origGet),
            });
          } catch (_) {}
        }
      }
    }
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      try {
        const mediaPrefs = cfg.mediaPrefs || {};
        const isTouchClass = Boolean(cfg.isTouch || cfg.isMobile || isIosPersona);
        const pointerVal = isTouchClass ? 'coarse' : 'fine';
        const hoverVal = isTouchClass ? 'none' : 'hover';
        const RE_PREFS = /\(\s*((?:any-)?(?:pointer|hover)|prefers-color-scheme|prefers-reduced-motion|prefers-contrast|forced-colors)\s*:\s*([a-z-]+)\s*\)/gi;
        const RE_PERSONA = /\(\s*((?:min-|max-)?(?:device-width|device-height|resolution)|-webkit-(?:min-|max-)?device-pixel-ratio)\s*:\s*([+]?(?:\d*\.)?\d+)\s*(px|dppx|dpi|dpcm)?\s*\)/gi;
        const RES_UNITS = new Set(['dppx', 'dpi', 'dpcm']);
        const dynW = () => Number(cfg.screen && cfg.screen.width) || (typeof screen !== 'undefined' ? screen.width : 0) || 0;
        const dynH = () => Number(cfg.screen && cfg.screen.height) || (typeof screen !== 'undefined' ? screen.height : 0) || 0;
        const dprVal = () => Number(cfg.screen && cfg.screen.devicePixelRatio) || window.devicePixelRatio || 1;
        const rewriteQuery = (q) => q
          .replace(RE_PERSONA, (whole, feature, raw, rawUnit) => {
            const name = feature.toLowerCase().replace(/^-webkit-/, '');
            const unit = String(rawUnit || '').toLowerCase();
            let expected = Number(raw), actual;
            if (name.includes('device-width') || name.includes('device-height')) {
              if (unit !== 'px') return whole;
              actual = name.includes('device-width') ? dynW() : dynH();
            } else {
              if (name.includes('resolution') && !RES_UNITS.has(unit)) return whole;
              if (name.includes('device-pixel-ratio') && unit) return whole;
              actual = dprVal();
              if (unit === 'dpi') expected /= 96;
              if (unit === 'dpcm') expected *= 2.54 / 96;
            }
            const ok = name.startsWith('min-') ? actual >= expected : name.startsWith('max-') ? actual <= expected : Math.abs(actual - expected) < 1e-6;
            return ok ? '(min-resolution: 0.001dppx)' : '(max-resolution: 0dppx)';
          })
          .replace(RE_PREFS, (whole, feature, val) => {
            const f = String(feature).toLowerCase();
            let drawn;
            if (f === 'pointer' || f === 'any-pointer') drawn = pointerVal;
            else if (f === 'hover' || f === 'any-hover') drawn = hoverVal;
            else if (f === 'prefers-color-scheme') drawn = String(mediaPrefs.colorScheme || 'light');
            else if (f === 'prefers-reduced-motion') drawn = String(mediaPrefs.reducedMotion || 'no-preference');
            else if (f === 'prefers-contrast') drawn = String(mediaPrefs.contrast || 'no-preference');
            else if (f === 'forced-colors') drawn = String(mediaPrefs.forcedColors || 'none');
            else return whole;
            return String(val).toLowerCase() === drawn ? '(min-resolution: 0.001dppx)' : '(max-resolution: 0dppx)';
          });
        const mqlMedia = new WeakMap();
        const mqlProto = typeof MediaQueryList !== 'undefined' ? MediaQueryList.prototype : null;
        const mqlDesc = mqlProto && Object.getOwnPropertyDescriptor(mqlProto, 'media');
        if (mqlDesc && typeof mqlDesc.get === 'function' && mqlDesc.configurable) {
          const origMqlGet = mqlDesc.get;
          Object.defineProperty(mqlProto, 'media', {
            configurable: true,
            enumerable: mqlDesc.enumerable !== false,
            get: makeSboxGetter('media', function (original) {
              return mqlMedia.has(this) ? mqlMedia.get(this) : original;
            }, origMqlGet),
          });
        }
        const origMM = window.matchMedia;
        const patchedMM = makeSboxMethod('matchMedia', 1, function matchMedia(...args) {
          if (args.length < 1 || typeof args[0] === 'symbol' || (this !== window && this != null)) return origMM.apply(this, args);
          let original = '';
          let rewritten = '';
          const conv = typeof args[0] === 'string'
            ? (original = args[0], rewritten = rewriteQuery(original))
            : { [Symbol.toPrimitive]() { original = '' + args[0]; rewritten = rewriteQuery(original); return rewritten; } };
          const res = origMM.call(this, conv);
          if (res && rewritten !== original) try { mqlMedia.set(res, original); } catch (_) {}
          return res;
        });
        const mmDesc = Object.getOwnPropertyDescriptor(window, 'matchMedia') || Object.getOwnPropertyDescriptor(Object.getPrototypeOf(window), 'matchMedia');
        Object.defineProperty(window, 'matchMedia', {
          configurable: true,
          enumerable: mmDesc ? mmDesc.enumerable !== false : true,
          writable: true,
          value: patchedMM,
        });
      } catch (_) {}
    }
    if (cfg.timezone && typeof Intl !== 'undefined' && Intl.DateTimeFormat) {
      const targetTz = String(cfg.timezone).trim();
      const OrigDTF = Intl.DateTimeFormat;
      const OrigDate = Date;
      const origGetTime = OrigDate.prototype.getTime;
      const origSetTime = OrigDate.prototype.setTime;
      const origGetTzOffset = OrigDate.prototype.getTimezoneOffset;
      const origGetUTCMs = OrigDate.prototype.getUTCMilliseconds;

      const dtfOffset = new OrigDTF('en-US', { timeZone: targetTz, timeZoneName: 'longOffset' });
      const getOffset = (d) => {
        try {
          const ts = origGetTime.call(d);
          if (isNaN(ts)) return NaN;
          const parts = dtfOffset.formatToParts(d);
          const found = parts.find((x) => x.type === 'timeZoneName');
          const raw = ((found && found.value) || '').replace(/^GMT/, '');
          const m = raw.match(/^([+-])(\d{1,2})(?::(\d{2}))?(?::(\d{2}))?$/);
          if (!m) return 0;
          const secs = Number(m[2]) * 3600 + Number(m[3] || 0) * 60 + Number(m[4] || 0);
          return (m[1] === '-' ? 1 : -1) * (secs / 60);
        } catch (_) { return 0; }
      };

      const engineAlreadyZone = (() => {
        try {
          const want = new OrigDTF('en-US', { timeZone: targetTz }).resolvedOptions().timeZone;
          if (new OrigDTF().resolvedOptions().timeZone !== want) return false;
          const jan = new OrigDate(OrigDate.UTC(2026, 0, 15, 12));
          const jul = new OrigDate(OrigDate.UTC(2026, 6, 15, 12));
          return origGetTzOffset.call(jan) === Math.trunc(getOffset(jan)) && origGetTzOffset.call(jul) === Math.trunc(getOffset(jul));
        } catch (_) { return false; }
      })();

      const withDefaultTz = (options) => {
        if (options === undefined) return { timeZone: targetTz };
        if (options === null) return options;
        const boxed = Object(options);
        const opts = Object.create(boxed);
        let read = false;
        let resolved = targetTz;
        Object.defineProperty(opts, 'timeZone', {
          enumerable: true,
          configurable: true,
          get() {
            if (!read) {
              read = true;
              const fromPage = boxed.timeZone;
              resolved = fromPage === undefined ? targetTz : fromPage;
            }
            return resolved;
          },
        });
        return opts;
      };

      let PatchedDTF;
      const innerDTF = function DateTimeFormat(locales, options) {
        const opts = withDefaultTz(options);
        if (!(this instanceof PatchedDTF)) {
          return Reflect.construct(OrigDTF, [locales, opts]);
        }
        return Reflect.construct(OrigDTF, [locales, opts], new.target);
      };
      Object.defineProperty(innerDTF, 'prototype', { value: OrigDTF.prototype, writable: false, enumerable: false, configurable: false });
      if (OrigDTF.supportedLocalesOf) {
        innerDTF.supportedLocalesOf = makeSboxMethod('supportedLocalesOf', 1, function supportedLocalesOf(...args) {
          return OrigDTF.supportedLocalesOf.apply(OrigDTF, args);
        });
      }
      PatchedDTF = new Proxy(innerDTF, {});
      setSboxNative(PatchedDTF, 'function DateTimeFormat() { [native code] }');
      try {
        Object.defineProperty(OrigDTF.prototype, 'constructor', { configurable: true, writable: true, enumerable: false, value: PatchedDTF });
      } catch (_) {}
      Intl.DateTimeFormat = PatchedDTF;

      if (!engineAlreadyZone && typeof OrigDate !== 'undefined' && OrigDate.prototype) {
        const asDate = (self) => { origGetTime.call(self); return self; };
        const getLocalComponents = (date) => {
          const off = getOffset(date);
          const shifted = new OrigDate(origGetTime.call(date) - off * 60000);
          if (!isNaN(shifted.getTime())) return shifted;
          const parts = new OrigDTF('en-US', {
            timeZone: targetTz, era: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
            hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
          }).formatToParts(date);
          const g = (type) => (parts.find((p) => p.type === type) || {}).value || '';
          const year = /BC/i.test(g('era')) ? 1 - parseInt(g('year'), 10) : parseInt(g('year'), 10);
          const month = parseInt(g('month'), 10) - 1;
          const day = parseInt(g('day'), 10);
          const hour = parseInt(g('hour'), 10) % 24;
          const minute = parseInt(g('minute'), 10);
          const second = parseInt(g('second'), 10);
          const ms = ((origGetTime.call(date) % 1000) + 1000) % 1000;
          const weekday = new OrigDate(OrigDate.UTC(year, month, day)).getUTCDay();
          const inv = () => NaN;
          return {
            getUTCFullYear: () => year, getUTCMonth: () => month, getUTCDate: () => day, getUTCDay: () => weekday,
            getUTCHours: () => hour, getUTCMinutes: () => minute, getUTCSeconds: () => second, getUTCMilliseconds: () => ms,
            getTime: inv, setUTCFullYear: inv, setUTCMonth: inv, setUTCDate: inv, setUTCHours: inv, setUTCMinutes: inv, setUTCSeconds: inv, setUTCMilliseconds: inv,
          };
        };

        let longZoneFmt = null;
        const getLongZoneFmt = () => (longZoneFmt || (longZoneFmt = new OrigDTF(undefined, { timeZone: targetTz, timeZoneName: 'long' })));
        const zoneNameRefs = (() => {
          const fmt = getLongZoneFmt();
          const nameAt = (ms) => (fmt.formatToParts(new OrigDate(ms)).find((p) => p.type === 'timeZoneName') || {}).value || '';
          const w = OrigDate.UTC(2026, 0, 15, 12);
          const s = OrigDate.UTC(2026, 6, 15, 12);
          return [{ offset: getOffset(new OrigDate(w)), name: nameAt(w) }, { offset: getOffset(new OrigDate(s)), name: nameAt(s) }];
        })();
        const zoneNameFor = (d, knownOffset) => {
          const name = (getLongZoneFmt().formatToParts(d).find((p) => p.type === 'timeZoneName') || {}).value || '';
          const offset = knownOffset !== undefined ? knownOffset : getOffset(d);
          const exact = zoneNameRefs.find((ref) => ref.offset === offset);
          if (exact) return /^GMT/.test(name) ? (exact.name || name) : name;
          let best = zoneNameRefs[0];
          for (const ref of zoneNameRefs) if (Math.abs(ref.offset - offset) < Math.abs(best.offset - offset)) best = ref;
          return best.name || name;
        };
        let toPartsFmt = null;
        const getToPartsFmt = () => (toPartsFmt || (toPartsFmt = new OrigDTF('en-US', {
          timeZone: targetTz, weekday: 'short', month: 'short', day: '2-digit', year: 'numeric',
          hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
        })));
        const formatDateParts = (date) => {
          const parts = getToPartsFmt().formatToParts(date);
          let weekday = '', month = '', day = '', hour = '', minute = '', second = '';
          for (let i = 0; i < parts.length; i += 1) {
            const p = parts[i];
            if (p.type === 'weekday') weekday = p.value;
            else if (p.type === 'month') month = p.value;
            else if (p.type === 'day') day = p.value;
            else if (p.type === 'hour') hour = p.value;
            else if (p.type === 'minute') minute = p.value;
            else if (p.type === 'second') second = p.value;
          }
          const diffMins = getOffset(date);
          const shifted = new OrigDate(origGetTime.call(date) - diffMins * 60000);
          const localYear = !isNaN(shifted.getTime()) ? shifted.getUTCFullYear() : getLocalComponents(date).getUTCFullYear();
          const year = localYear < 0 ? '-' + String(-localYear).padStart(4, '0') : String(localYear).padStart(4, '0');
          return {
            weekday, month, day, year,
            hour: (hour === '24' ? '00' : hour).padStart(2, '0'),
            minute: minute.padStart(2, '0'),
            second: second.padStart(2, '0'),
            diffMins,
          };
        };
        const formatTzDate = (date) => {
          try {
            const { weekday, month, day, year, hour, minute, second, diffMins } = formatDateParts(date);
            const tzName = zoneNameFor(date, diffMins);
            const sign = diffMins <= 0 ? '+' : '-';
            const absMins = Math.trunc(Math.abs(diffMins));
            const gmt = 'GMT' + sign + String(Math.floor(absMins / 60)).padStart(2, '0') + String(absMins % 60).padStart(2, '0');
            return weekday + ' ' + month + ' ' + day + ' ' + year + ' ' + hour + ':' + minute + ':' + second + ' ' + gmt + ' (' + tzName + ')';
          } catch (_) { return date.toISOString(); }
        };

        const patchDate = (name, len, fn) => {
          const orig = OrigDate.prototype[name];
          OrigDate.prototype[name] = makeSboxMethod(name, len, function (...args) {
            return fn.call(this, orig, ...args);
          });
        };
        patchDate('getTimezoneOffset', 0, function () {
          const minutes = getOffset(asDate(this));
          if (!isFinite(minutes)) return NaN;
          const whole = Math.trunc(minutes);
          return whole === 0 ? 0 : whole;
        });
        patchDate('toString', 0, function () { return isNaN(origGetTime.call(asDate(this))) ? 'Invalid Date' : formatTzDate(this); });
        patchDate('toTimeString', 0, function () {
          if (isNaN(origGetTime.call(asDate(this)))) return 'Invalid Date';
          const full = formatTzDate(this);
          const match = full.match(/[0-9]{4}[ ]+(.*)/);
          return match ? match[1] : full;
        });
        patchDate('toDateString', 0, function () {
          if (isNaN(origGetTime.call(asDate(this)))) return 'Invalid Date';
          try { const { weekday, month, day, year } = formatDateParts(this); return weekday + ' ' + month + ' ' + day + ' ' + year; }
          catch (_) { return formatTzDate(this).split(' ').slice(0, 4).join(' '); }
        });
        patchDate('toLocaleString', 0, function (orig, locales, options) { return orig.call(this, locales, withDefaultTz(options)); });
        patchDate('toLocaleDateString', 0, function (orig, locales, options) { return orig.call(this, locales, withDefaultTz(options)); });
        patchDate('toLocaleTimeString', 0, function (orig, locales, options) { return orig.call(this, locales, withDefaultTz(options)); });
        patchDate('getFullYear', 0, function () { return isNaN(origGetTime.call(asDate(this))) ? NaN : getLocalComponents(this).getUTCFullYear(); });
        patchDate('getYear', 0, function () { return isNaN(origGetTime.call(asDate(this))) ? NaN : getLocalComponents(this).getUTCFullYear() - 1900; });
        patchDate('getMonth', 0, function () { return isNaN(origGetTime.call(asDate(this))) ? NaN : getLocalComponents(this).getUTCMonth(); });
        patchDate('getDate', 0, function () { return isNaN(origGetTime.call(asDate(this))) ? NaN : getLocalComponents(this).getUTCDate(); });
        patchDate('getDay', 0, function () { return isNaN(origGetTime.call(asDate(this))) ? NaN : getLocalComponents(this).getUTCDay(); });
        patchDate('getHours', 0, function () { return isNaN(origGetTime.call(asDate(this))) ? NaN : getLocalComponents(this).getUTCHours(); });
        patchDate('getMinutes', 0, function () { return isNaN(origGetTime.call(asDate(this))) ? NaN : getLocalComponents(this).getUTCMinutes(); });
        patchDate('getSeconds', 0, function () { return isNaN(origGetTime.call(asDate(this))) ? NaN : getLocalComponents(this).getUTCSeconds(); });
        patchDate('getMilliseconds', 0, function () { return isNaN(origGetTime.call(asDate(this))) ? NaN : origGetUTCMs.call(this); });

        const setLocal = (self, mutate) => {
          if (isNaN(origGetTime.call(asDate(self)))) return NaN;
          const shifted = getLocalComponents(self);
          mutate(shifted);
          let guess = shifted.getTime() + getOffset(self) * 60000;
          guess = shifted.getTime() + getOffset(new OrigDate(guess)) * 60000;
          return origSetTime.call(self, guess);
        };
        patchDate('setFullYear', 3, function (_o, y, m, d) {
          return setLocal(this, (x) => { x.setUTCFullYear(y); if (m !== undefined) x.setUTCMonth(m); if (d !== undefined) x.setUTCDate(d); });
        });
        patchDate('setMonth', 2, function (_o, m, d) {
          return setLocal(this, (x) => { x.setUTCMonth(m); if (d !== undefined) x.setUTCDate(d); });
        });
        patchDate('setDate', 1, function (_o, d) { return setLocal(this, (x) => x.setUTCDate(d)); });
        patchDate('setHours', 4, function (_o, h, mi, sec, ms) {
          return setLocal(this, (x) => {
            x.setUTCHours(h);
            if (mi !== undefined) x.setUTCMinutes(mi);
            if (sec !== undefined) x.setUTCSeconds(sec);
            if (ms !== undefined) x.setUTCMilliseconds(ms);
          });
        });
        patchDate('setMinutes', 3, function (_o, mi, sec, ms) {
          return setLocal(this, (x) => { x.setUTCMinutes(mi); if (sec !== undefined) x.setUTCSeconds(sec); if (ms !== undefined) x.setUTCMilliseconds(ms); });
        });
        patchDate('setSeconds', 2, function (_o, sec, ms) {
          return setLocal(this, (x) => { x.setUTCSeconds(sec); if (ms !== undefined) x.setUTCMilliseconds(ms); });
        });
        patchDate('setMilliseconds', 1, function (_o, ms) { return setLocal(this, (x) => x.setUTCMilliseconds(ms)); });

        try {
          const localToUtc = (ms) => {
            if (isNaN(ms)) return NaN;
            let out = ms + getOffset(new OrigDate(ms)) * 60000;
            out = ms + getOffset(new OrigDate(out)) * 60000;
            return out;
          };
          const NO_TZ = new RegExp('^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}(:[0-9]{2}([.][0-9]+)?)?$');
          const parseLocal = (value) => {
            const raw = OrigDate.parse(value);
            if (isNaN(raw)) return raw;
            if (!NO_TZ.test(String(value).trim())) return raw;
            const undo = raw - origGetTzOffset.call(new OrigDate(raw)) * 60000;
            return localToUtc(undo);
          };
          const PatchedDate = function Date(...args) {
            if (!new.target) return formatTzDate(new OrigDate());
            if (args.length === 0) return Reflect.construct(OrigDate, [], new.target);
            if (args.length === 1) {
              const only = args[0];
              if (typeof only === 'string') return Reflect.construct(OrigDate, [parseLocal(only)], new.target);
              return Reflect.construct(OrigDate, args, new.target);
            }
            const y = Number(args[0]);
            const field = (v, fb) => (v === undefined ? fb : Number(v));
            const wall = OrigDate.UTC(
              y >= 0 && y <= 99 ? y + 1900 : y,
              field(args[1], 0), field(args[2], 1), field(args[3], 0), field(args[4], 0), field(args[5], 0), field(args[6], 0)
            );
            return Reflect.construct(OrigDate, [localToUtc(wall)], new.target);
          };
          Object.defineProperty(PatchedDate, 'prototype', { value: OrigDate.prototype, writable: false, enumerable: false, configurable: false });
          try { Object.defineProperty(PatchedDate, 'length', { configurable: true, value: 7 }); } catch (_) {}
          PatchedDate.now = OrigDate.now;
          PatchedDate.UTC = OrigDate.UTC;
          PatchedDate.parse = makeSboxMethod('parse', 1, function parse(value) { return parseLocal(value); });
          const WrappedDate = new Proxy(PatchedDate, {});
          setSboxNative(WrappedDate, 'function Date() { [native code] }');
          try {
            Object.defineProperty(OrigDate.prototype, 'constructor', { configurable: true, writable: true, enumerable: false, value: WrappedDate });
          } catch (_) {}
          Date = WrappedDate;
        } catch (_) {}
      }
    }
    if (cfg.webgl) {
      if (cfg.webgl.mode === 'blocked') {
        const isGlKind = (kind) => {
          const k = String(kind || '').trim().toLowerCase();
          return k === 'webgl' || k === 'experimental-webgl' || k === 'webgl2' || k === 'webgl2-compute';
        };
        for (const CanvasCtor of [typeof HTMLCanvasElement !== 'undefined' ? HTMLCanvasElement : null, typeof OffscreenCanvas !== 'undefined' ? OffscreenCanvas : null]) {
          if (!CanvasCtor || !CanvasCtor.prototype || typeof CanvasCtor.prototype.getContext !== 'function') continue;
          const origGetCtx = CanvasCtor.prototype.getContext;
          CanvasCtor.prototype.getContext = makeSboxMethod('getContext', 1, function (contextId, ...rest) {
            if (!arguments.length) return origGetCtx.apply(this, arguments);
            const normalized = typeof contextId === 'string' ? contextId : String(contextId);
            if (isGlKind(normalized)) {
              origGetCtx.call(this, '__ob_noop_check__');
              return null;
            }
            return origGetCtx.apply(this, arguments);
          });
        }
      } else if (cfg.webgl.mode === 'noise' || (cfg.webgl.metaMode && cfg.webgl.metaMode !== 'real')) {
        const glMetaMode = String(cfg.webgl.metaMode || 'real');
        const enabledDebugExts = new WeakSet();
        const precisionOverrides = new WeakMap();
        const osStr = String(cfg.os || '').toLowerCase();
        const isMobileGl = Boolean(cfg.isMobile || cfg.isTouch || isIosPersona)
          || osStr === 'android' || osStr === 'ios'
          || Boolean(cfg.platform && /Android|iPhone|iPad/i.test(cfg.platform))
          || Boolean(cfg.webgl.gpu && cfg.webgl.gpu.vendor && /qualcomm|arm/i.test(cfg.webgl.gpu.vendor));
        const targetGpuVendor = (() => {
          const gv = String(cfg.webgl.gpu && cfg.webgl.gpu.vendor || '').toLowerCase();
          if (gv) return gv;
          const v = String(cfg.webgl.vendor || '').toLowerCase();
          const r = String(cfg.webgl.renderer || '').toLowerCase();
          if (v.includes('nvidia') || r.includes('nvidia')) return 'nvidia';
          if (v.includes('amd') || v.includes('ati') || r.includes('amd') || r.includes('radeon')) return 'amd';
          if (v.includes('intel') || r.includes('intel')) return 'intel';
          if (v.includes('apple') || r.includes('apple')) return 'apple';
          return '';
        })();
        const isDisallowedExt = (extName) => {
          if (!targetGpuVendor || glMetaMode === 'real') return false;
          const lower = String(extName || '').toLowerCase();
          if (lower.startsWith('nv_') && targetGpuVendor !== 'nvidia') return true;
          if (lower.startsWith('amd_') && targetGpuVendor !== 'amd') return true;
          if (lower.startsWith('intel_') && targetGpuVendor !== 'intel') return true;
          if (lower.startsWith('qcom_') && targetGpuVendor !== 'qualcomm') return true;
          return false;
        };
        const spfProto = typeof WebGLShaderPrecisionFormat !== 'undefined' ? WebGLShaderPrecisionFormat.prototype : null;
        if (spfProto) {
          for (const prop of ['rangeMin', 'rangeMax', 'precision']) {
            const desc = Object.getOwnPropertyDescriptor(spfProto, prop);
            if (desc && typeof desc.get === 'function') {
              const natGet = desc.get;
              Object.defineProperty(spfProto, prop, {
                configurable: desc.configurable,
                enumerable: desc.enumerable,
                get: makeSboxGetter(prop, function (nativeVal) {
                  const custom = precisionOverrides.get(this);
                  return custom && typeof custom[prop] === 'number' ? custom[prop] : nativeVal;
                }, natGet),
                set: desc.set,
              });
            }
          }
        }
        for (const GlCtor of [typeof WebGLRenderingContext !== 'undefined' ? WebGLRenderingContext : null, typeof WebGL2RenderingContext !== 'undefined' ? WebGL2RenderingContext : null]) {
          if (!GlCtor || !GlCtor.prototype) continue;
          const glProto = GlCtor.prototype;
          const nativeIsLost = typeof glProto.isContextLost === 'function' ? glProto.isContextLost : null;
          if (glMetaMode !== 'real') {
            if (typeof glProto.getParameter === 'function') {
              const origGetParam = glProto.getParameter;
              glProto.getParameter = makeSboxMethod('getParameter', 1, function (param) {
                const native = origGetParam.apply(this, arguments);
                const enumVal = Number(param);
                if (enumVal === 0x9245 || enumVal === 0x9246) {
                  if (glMetaMode === 'blocked' || !enabledDebugExts.has(this)) return glMetaMode === 'blocked' ? null : native;
                  try { if (nativeIsLost && nativeIsLost.call(this)) return null; } catch (_) {}
                  if (enumVal === 0x9245 && cfg.webgl.vendor) return cfg.webgl.vendor;
                  if (enumVal === 0x9246 && cfg.webgl.renderer) return cfg.webgl.renderer;
                }
                return native;
              });
            }
            if (typeof glProto.getExtension === 'function') {
              const origGetExt = glProto.getExtension;
              glProto.getExtension = makeSboxMethod('getExtension', 1, function (name) {
                if (!arguments.length) return origGetExt.apply(this, arguments);
                const extName = String(name || '').toLowerCase();
                if ((glMetaMode === 'blocked' && extName === 'webgl_debug_renderer_info') || isDisallowedExt(extName)) {
                  origGetExt.call(this, '__ob_noop_check__');
                  return null;
                }
                let ext = origGetExt.apply(this, arguments);
                if (extName === 'webgl_debug_renderer_info') {
                  if (!ext && (cfg.webgl.vendor || cfg.webgl.renderer)) {
                    const dbgProto = typeof WebGLDebugRendererInfo !== 'undefined' ? WebGLDebugRendererInfo.prototype : Object.prototype;
                    ext = Object.create(dbgProto);
                    Object.defineProperty(ext, 'UNMASKED_VENDOR_WEBGL', { value: 0x9245, enumerable: true, writable: false, configurable: false });
                    Object.defineProperty(ext, 'UNMASKED_RENDERER_WEBGL', { value: 0x9246, enumerable: true, writable: false, configurable: false });
                  }
                  if (ext) enabledDebugExts.add(this);
                }
                return ext;
              });
            }
            if (typeof glProto.getSupportedExtensions === 'function') {
              const origGetSupp = glProto.getSupportedExtensions;
              glProto.getSupportedExtensions = makeSboxMethod('getSupportedExtensions', 0, function () {
                let list = origGetSupp.apply(this, arguments);
                if (!Array.isArray(list)) return list;
                list = list.filter((ext) => !isDisallowedExt(ext));
                if (glMetaMode === 'blocked') {
                  return list.filter((ext) => String(ext).toLowerCase() !== 'webgl_debug_renderer_info');
                }
                if ((cfg.webgl.vendor || cfg.webgl.renderer) && !list.some((ext) => String(ext).toLowerCase() === 'webgl_debug_renderer_info')) {
                  return [...list, 'WEBGL_debug_renderer_info'];
                }
                return list;
              });
            }
          }
          if (typeof glProto.getShaderPrecisionFormat === 'function') {
            const origSpf = glProto.getShaderPrecisionFormat;
            glProto.getShaderPrecisionFormat = makeSboxMethod('getShaderPrecisionFormat', 2, function (shaderType, precisionType) {
              let pType;
              const callArgs = arguments.length >= 2
                ? [shaderType, { valueOf() { const n = Number(precisionType); pType = n >>> 0; return n; } }]
                : arguments;
              const fmt = origSpf.apply(this, callArgs);
              if (!fmt) return null;
              let target = null;
              if (isMobileGl) {
                if (pType === 0x8df1 || pType === 0x8df0) target = { rangeMin: 14, rangeMax: 14, precision: 10 };
                else if (pType === 0x8df2) target = { rangeMin: 127, rangeMax: 127, precision: 23 };
                else if (pType === 0x8df3 || pType === 0x8df4) target = { rangeMin: 15, rangeMax: 14, precision: 0 };
                else if (pType === 0x8df5) target = { rangeMin: 31, rangeMax: 30, precision: 0 };
              } else {
                if (pType === 0x8df0 || pType === 0x8df1 || pType === 0x8df2) target = { rangeMin: 127, rangeMax: 127, precision: 23 };
                else if (pType === 0x8df3 || pType === 0x8df4 || pType === 0x8df5) target = { rangeMin: 31, rangeMax: 30, precision: 0 };
              }
              if (target) {
                for (const key of ['rangeMin', 'rangeMax', 'precision']) target[key] = Math.min(Number(fmt[key]), target[key]);
                precisionOverrides.set(fmt, target);
              }
              return fmt;
            });
          }
        }
      }
    }
    if (cfg.fonts) {
      const allowedList = Array.isArray(cfg.fonts.list) ? cfg.fonts.list : [];
      const foreignList = Array.isArray(cfg.fonts.foreign) ? cfg.fonts.foreign : [];
      const normName = (s) => String(s || '').trim().replace(/\s+/g, ' ').toLowerCase();
      const allowedSet = new Set(allowedList.map(normName).filter(Boolean));
      const blockedFont = String(cfg.fonts.blocked || 'SysFallback0000');

      const rewriteCssLocal = (css) => {
        if (typeof css !== 'string' || !allowedSet.size || css.toLowerCase().indexOf('local') === -1) return css;
        return css.replace(/\blocal\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"]*))\s*\)/gi, (tok, a, b, c) => {
          const fam = normName(a ?? b ?? c ?? '');
          return allowedSet.has(fam) ? tok : 'local("' + blockedFont + '")';
        });
      };
      const sanitizeCss = (css) => {
        if (typeof css !== 'string' || !allowedSet.size || css.toLowerCase().indexOf('@font-face') === -1 || css.toLowerCase().indexOf('local') === -1) return css;
        const lower = css.toLowerCase();
        let out = '';
        let cursor = 0;
        let search = 0;
        while (search < css.length) {
          const at = lower.indexOf('@font-face', search);
          if (at === -1) break;
          let i = at + 10;
          while (i < css.length && /\s/.test(css[i])) i += 1;
          if (css[i] !== '{') { search = at + 10; continue; }
          const bodyStart = i + 1;
          let j = bodyStart;
          let depth = 1;
          while (j < css.length && depth > 0) {
            const ch = css[j];
            if (ch === '"' || ch === "'") {
              j += 1;
              while (j < css.length && css[j] !== ch) { if (css[j] === '\\') j += 1; j += 1; }
            } else if (ch === '{') depth += 1;
            else if (ch === '}') { depth -= 1; if (depth === 0) break; }
            j += 1;
          }
          if (depth !== 0) break;
          out += css.slice(cursor, bodyStart) + rewriteCssLocal(css.slice(bodyStart, j)) + '}';
          cursor = j + 1;
          search = cursor;
        }
        return cursor === 0 ? css : out + css.slice(cursor);
      };

      if (allowedSet.size) {
        if (typeof CSSStyleSheet !== 'undefined' && CSSStyleSheet.prototype) {
          for (const m of ['insertRule', 'replaceSync', 'replace']) {
            const orig = CSSStyleSheet.prototype[m];
            if (typeof orig === 'function') {
              CSSStyleSheet.prototype[m] = makeSboxMethod(m, 1, function (text, ...rest) {
                const s = typeof text === 'string' ? sanitizeCss(text) : text;
                return orig.apply(this, rest.length ? [s, ...rest] : [s]);
              });
            }
          }
        }
        if (typeof CSSGroupingRule !== 'undefined' && CSSGroupingRule.prototype && typeof CSSGroupingRule.prototype.insertRule === 'function') {
          const origGr = CSSGroupingRule.prototype.insertRule;
          CSSGroupingRule.prototype.insertRule = makeSboxMethod('insertRule', 1, function (text, ...rest) {
            const s = typeof text === 'string' ? sanitizeCss(text) : text;
            return origGr.apply(this, rest.length ? [s, ...rest] : [s]);
          });
        }
        if (typeof Node !== 'undefined' && Node.prototype) {
          const tcDesc = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent');
          if (tcDesc && typeof tcDesc.set === 'function') {
            const origTcSet = tcDesc.set;
            const origTcGet = tcDesc.get;
            Object.defineProperty(Node.prototype, 'textContent', {
              configurable: tcDesc.configurable,
              enumerable: tcDesc.enumerable,
              get: makeSboxGetter('textContent', function (v) { return v; }, origTcGet),
              set: makeSboxSetter('textContent', function (v) {
                const isStyle = this && this.nodeName && String(this.nodeName).toUpperCase() === 'STYLE';
                return origTcSet.call(this, isStyle && typeof v === 'string' ? sanitizeCss(v) : v);
              }),
            });
          }
        }
        if (typeof MutationObserver === 'function' && typeof document !== 'undefined') {
          const cleanStyleEl = (el) => {
            try {
              if (!el || !el.nodeName || String(el.nodeName).toUpperCase() !== 'STYLE') return;
              const txt = el.textContent;
              if (txt && txt.toLowerCase().includes('@font-face')) {
                const clean = sanitizeCss(txt);
                if (clean !== txt) el.textContent = clean;
              }
            } catch (_) {}
          };
          try {
            const obs = new MutationObserver((recs) => {
              for (let r = 0; r < recs.length; r += 1) {
                const rec = recs[r];
                if (rec.type === 'characterData') { cleanStyleEl(rec.target && rec.target.parentNode); continue; }
                for (let a = 0; rec.addedNodes && a < rec.addedNodes.length; a += 1) {
                  const n = rec.addedNodes[a];
                  cleanStyleEl(n);
                  if (n && n.querySelectorAll) { try { n.querySelectorAll('style').forEach(cleanStyleEl); } catch (_) {} }
                }
              }
            });
            obs.observe(document, { subtree: true, childList: true, characterData: true });
          } catch (_) {}
        }
        if (typeof FontFace === 'function' && FontFace.prototype) {
          const OrigFontFace = FontFace;
          const localOnlyMap = new WeakMap();
          const forcedStatus = new WeakMap();
          const settledMap = new WeakMap();
          const missingErr = () => {
            try { return new DOMException('A network error occurred.', 'NetworkError'); }
            catch (_) { const e = new Error('A network error occurred.'); e.name = 'NetworkError'; return e; }
          };
          const rejFor = (f) => {
            let p = settledMap.get(f);
            if (!p) { p = Promise.reject(missingErr()); try { p.catch(() => {}); } catch (_) {} settledMap.set(f, p); }
            return p;
          };
          const resFor = (f) => {
            let p = settledMap.get(f);
            if (!p) { p = Promise.resolve(f); settledMap.set(f, p); }
            return p;
          };
          const PatchedFF = function FontFace(family, source, descriptors) {
            if (!new.target) throw new TypeError("Failed to construct 'FontFace': Please use the 'new' operator, this DOM object cannot be initialized without it.");
            const face = Reflect.construct(OrigFontFace, [family, source, descriptors], new.target);
            try {
              const m = String(source == null ? '' : source).trim().match(/^local\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"]*))\s*\)$/i);
              if (m) localOnlyMap.set(face, normName(m[1] ?? m[2] ?? m[3] ?? ''));
            } catch (_) {}
            return face;
          };
          Object.defineProperty(PatchedFF, 'prototype', { value: OrigFontFace.prototype, writable: false, enumerable: false, configurable: false });
          const WrappedFF = new Proxy(PatchedFF, {});
          setSboxNative(WrappedFF, 'function FontFace() { [native code] }');
          try { Object.defineProperty(OrigFontFace.prototype, 'constructor', { configurable: true, writable: true, enumerable: false, value: WrappedFF }); } catch (_) {}
          FontFace = WrappedFF;
          const origLoad = OrigFontFace.prototype.load;
          if (typeof origLoad === 'function') {
            OrigFontFace.prototype.load = makeSboxMethod('load', 0, function () {
              const fam = localOnlyMap.get(this);
              if (fam === undefined) return origLoad.apply(this, arguments);
              if (allowedSet.has(fam)) { forcedStatus.set(this, 'loaded'); return resFor(this); }
              forcedStatus.set(this, 'error');
              return rejFor(this);
            });
          }
          const loadedDesc = Object.getOwnPropertyDescriptor(OrigFontFace.prototype, 'loaded');
          if (loadedDesc && typeof loadedDesc.get === 'function') {
            const origLoaded = loadedDesc.get;
            Object.defineProperty(OrigFontFace.prototype, 'loaded', {
              configurable: true,
              enumerable: loadedDesc.enumerable,
              get: makeSboxGetter('loaded', function (nativeVal) {
                const fam = localOnlyMap.get(this);
                if (fam === undefined) return nativeVal;
                const st = forcedStatus.get(this);
                if (st === 'loaded') return resFor(this);
                if (st === 'error') return rejFor(this);
                return nativeVal;
              }, origLoaded),
              set: loadedDesc.set,
            });
          }
          const statusDesc = Object.getOwnPropertyDescriptor(OrigFontFace.prototype, 'status');
          if (statusDesc && typeof statusDesc.get === 'function') {
            const origStatus = statusDesc.get;
            Object.defineProperty(OrigFontFace.prototype, 'status', {
              configurable: true,
              enumerable: statusDesc.enumerable,
              get: makeSboxGetter('status', function (nativeVal) {
                const st = forcedStatus.get(this);
                return st !== undefined ? st : nativeVal;
              }, origStatus),
              set: statusDesc.set,
            });
          }
        }
      }

      const foreignSet = new Set(foreignList.map((n) => String(n || '').trim().toLowerCase()).filter(Boolean));
      if (foreignSet.size) {
        const RE_SHORTHAND = /^([\s\S]*?\d+(?:\.\d+)?(?:px|pt|em|rem|%)(?:\s*\/\s*[^\s,]+)?\s+)([\s\S]+)$/i;
        const RE_QUOTED = /^(['"])([\s\S]*)\1$/;
        const splitFamilies = (val) => {
          const out = []; let cur = '', q = null;
          for (let i = 0; i < val.length; i += 1) {
            const ch = val[i];
            if (q) { cur += ch; if (ch === q && val[i - 1] !== '\\') q = null; continue; }
            if (ch === '"' || ch === "'") { q = ch; cur += ch; continue; }
            if (ch === ',') { out.push(cur.trim()); cur = ''; continue; }
            cur += ch;
          }
          if (cur.trim()) out.push(cur.trim());
          return out;
        };
        const stripToken = (tok) => String(tok || '').trim().replace(RE_QUOTED, '$2').trim();
        const isForeignTok = (tok) => foreignSet.has(stripToken(tok).toLowerCase());
        const cleanFamilyOnly = (val) => {
          const kept = splitFamilies(String(val || '')).filter((t) => !isForeignTok(t));
          return kept.length ? kept.join(', ') : 'monospace';
        };
        const hasForeign = (val) => splitFamilies(String(val || '')).some(isForeignTok);

        if (typeof FontFaceSet !== 'undefined' && FontFaceSet.prototype && typeof FontFaceSet.prototype.check === 'function') {
          const origCheck = FontFaceSet.prototype.check;
          FontFaceSet.prototype.check = makeSboxMethod('check', 1, function (font, ...rest) {
            const m = String(font || '').match(RE_SHORTHAND);
            if (m) {
              const fams = splitFamilies(m[2]);
              for (const tok of fams) {
                if (!isForeignTok(tok)) continue;
                let reg = false;
                try {
                  for (const face of this) {
                    if (face && stripToken(face.family).toLowerCase() === stripToken(tok).toLowerCase()) { reg = true; break; }
                  }
                } catch (_) {}
                if (!reg) return false;
              }
            }
            return origCheck.call(this, font, ...rest);
          });
        }
        for (const CtxProto of [
          typeof CanvasRenderingContext2D !== 'undefined' ? CanvasRenderingContext2D.prototype : null,
          typeof OffscreenCanvasRenderingContext2D !== 'undefined' ? OffscreenCanvasRenderingContext2D.prototype : null,
        ]) {
          if (!CtxProto) continue;
          const fd = Object.getOwnPropertyDescriptor(CtxProto, 'font');
          if (!fd || typeof fd.get !== 'function' || typeof fd.set !== 'function') continue;
          const origGet = fd.get, origSet = fd.set, origFonts = new WeakMap();
          Object.defineProperty(CtxProto, 'font', {
            configurable: fd.configurable,
            enumerable: fd.enumerable,
            get: makeSboxGetter('font', function (nativeVal) {
              const saved = origFonts.get(this);
              return saved !== undefined ? saved : nativeVal;
            }, origGet),
            set: makeSboxSetter('font', function (v) {
              origGet.call(this);
              const s = String(v);
              const m = s.match(RE_SHORTHAND);
              if (!m || !hasForeign(m[2])) { origFonts.delete(this); return origSet.call(this, v); }
              origFonts.set(this, s);
              return origSet.call(this, m[1] + cleanFamilyOnly(m[2]));
            }),
          });
        }
        let scopeDepth = 0;
        const withCleanFont = (el, fn) => {
          if (!el || typeof el !== 'object' || el.nodeType !== 1 || scopeDepth >= 4) return fn();
          scopeDepth += 1;
          const mods = [];
          try {
            let curr = el;
            while (curr && curr.nodeType === 1) {
              let style = null, inlineFam = '', attrFam = null;
              try { style = curr.style; inlineFam = style ? style.fontFamily : ''; } catch (_) {}
              try { attrFam = curr.getAttribute ? curr.getAttribute('font-family') : null; } catch (_) {}
              let fam = (inlineFam || attrFam || '');
              let bad = fam && hasForeign(fam) ? fam : '';
              if (!bad && typeof getComputedStyle === 'function') {
                try { const cs = getComputedStyle(curr); if (cs && cs.fontFamily && hasForeign(cs.fontFamily)) bad = cs.fontFamily; } catch (_) {}
              }
              if (bad) {
                const clean = cleanFamilyOnly(bad);
                if (style) {
                  mods.push({ style, inlineFam });
                  style.setProperty('font-family', clean, 'important');
                } else if (curr.setAttribute) {
                  mods.push({ curr, attrFam });
                  curr.setAttribute('font-family', clean);
                }
              }
              curr = curr.parentElement || (curr.parentNode && curr.parentNode.nodeType === 1 ? curr.parentNode : null);
            }
            return fn();
          } finally {
            for (let i = mods.length - 1; i >= 0; i -= 1) {
              const m = mods[i];
              try {
                if (m.style) { if (m.inlineFam) m.style.fontFamily = m.inlineFam; else m.style.removeProperty('font-family'); }
                else if (m.curr) { if (m.attrFam != null) m.curr.setAttribute('font-family', m.attrFam); else m.curr.removeAttribute('font-family'); }
              } catch (_) {}
            }
            scopeDepth -= 1;
          }
        };
        if (typeof HTMLElement !== 'undefined' && HTMLElement.prototype) {
          for (const key of ['offsetWidth', 'offsetHeight', 'scrollWidth', 'scrollHeight', 'clientWidth', 'clientHeight']) {
            const d = Object.getOwnPropertyDescriptor(HTMLElement.prototype, key);
            if (!d || typeof d.get !== 'function') continue;
            const origGet = d.get;
            Object.defineProperty(HTMLElement.prototype, key, {
              configurable: d.configurable,
              enumerable: d.enumerable,
              get: makeSboxGetter(key, function () { return withCleanFont(this, () => origGet.call(this)); }),
            });
          }
        }
        if (typeof Element !== 'undefined' && Element.prototype) {
          for (const key of ['getBoundingClientRect', 'getClientRects']) {
            const orig = Element.prototype[key];
            if (typeof orig === 'function') {
              Element.prototype[key] = makeSboxMethod(key, 0, function () { return withCleanFont(this, () => orig.call(this)); });
            }
          }
        }
        if (typeof SVGTextContentElement !== 'undefined' && SVGTextContentElement.prototype && typeof SVGTextContentElement.prototype.getComputedTextLength === 'function') {
          const origSvg = SVGTextContentElement.prototype.getComputedTextLength;
          SVGTextContentElement.prototype.getComputedTextLength = makeSboxMethod('getComputedTextLength', 0, function () {
            return withCleanFont(this, () => origSvg.call(this));
          });
        }
      }
    }
    if (cfg.audio && cfg.audio.os && typeof AudioContext !== 'undefined') {
      const acOs = String(cfg.audio.os).toLowerCase();
      if (acOs.includes('win') || acOs.includes('linux') || acOs.includes('mac')) {
        const mockRate = acOs.includes('mac') ? 44100 : 48000;
        const mockLat = 128 / mockRate;
        // Contexts built with an explicit sampleRate option keep their real rate:
        // masking them would answer a value the constructor never produced.
        const explicitRateCtx = new WeakSet();
        for (const ctorName of ['AudioContext', 'webkitAudioContext']) {
          const NativeCtor = globalThis[ctorName];
          if (typeof NativeCtor !== 'function') continue;
          try {
            const wrapped = new Proxy(NativeCtor, {
              construct(target, args, newTarget) {
                const instance = Reflect.construct(target, args, newTarget);
                try {
                  const opts = args[0];
                  if (opts && typeof opts === 'object' && Number.isFinite(Number(opts.sampleRate))) {
                    explicitRateCtx.add(instance);
                  }
                } catch (_) {}
                return instance;
              },
            });
            setSboxNative(wrapped, 'function ' + ctorName + '() { [native code] }');
            const descriptor = Object.getOwnPropertyDescriptor(globalThis, ctorName);
            if (descriptor) Object.defineProperty(globalThis, ctorName, { ...descriptor, value: wrapped });
          } catch (_) {}
        }
        const acProto = AudioContext.prototype;
        const baseProto = typeof BaseAudioContext !== 'undefined' ? BaseAudioContext.prototype : null;
        const rateProto = (baseProto && Object.getOwnPropertyDescriptor(baseProto, 'sampleRate')) ? baseProto : acProto;
        const latProto = (baseProto && Object.getOwnPropertyDescriptor(baseProto, 'baseLatency')) ? baseProto : acProto;
        const rDesc = Object.getOwnPropertyDescriptor(rateProto, 'sampleRate');
        if (rDesc && typeof rDesc.get === 'function') {
          const origRate = rDesc.get;
          Object.defineProperty(rateProto, 'sampleRate', {
            configurable: true,
            enumerable: rDesc.enumerable !== false,
            get: makeSboxGetter('sampleRate', function (nativeRate) {
              if ((typeof OfflineAudioContext !== 'undefined' && this instanceof OfflineAudioContext)
                || Object.prototype.toString.call(this) === '[object OfflineAudioContext]') {
                return nativeRate;
              }
              if (explicitRateCtx.has(this)) return nativeRate;
              return mockRate;
            }, origRate),
          });
        }
        const lDesc = Object.getOwnPropertyDescriptor(latProto, 'baseLatency');
        if (lDesc && typeof lDesc.get === 'function') {
          const origLat = lDesc.get;
          Object.defineProperty(latProto, 'baseLatency', {
            configurable: true,
            enumerable: lDesc.enumerable !== false,
            get: makeSboxGetter('baseLatency', function (nativeLat) {
              if (explicitRateCtx.has(this)) return nativeLat;
              return mockLat;
            }, origLat),
          });
        }
      }
    }
    if (!isIosPersona && cfg.webgpu && typeof navigator !== 'undefined' && navigator.gpu) {
      try {
        const gpuMode = String(cfg.webgpu.mode || 'real');
        const gpuProto = (typeof GPU !== 'undefined' && GPU.prototype) || Object.getPrototypeOf(navigator.gpu);
        const rawG = cfg.webgpu.gpu;
        const isSwGpu = (v, a, d) => /swiftshader|llvmpipe|software/i.test(String(v) + ' ' + String(a) + ' ' + String(d));
        const gpuInfo = rawG && (rawG.vendor || rawG.architecture)
          ? {
              vendor: String(rawG.vendor || ''),
              architecture: String(rawG.architecture || ''),
              device: String(rawG.device || ''),
              description: String(rawG.description || rawG.architecture || ''),
              ...(isSwGpu(rawG.vendor || '', rawG.architecture || '', rawG.description || '') ? {} : { isFallbackAdapter: false }),
            }
          : null;
        if (gpuMode === 'blocked' && gpuProto && typeof gpuProto.requestAdapter === 'function') {
          const origReq = gpuProto.requestAdapter;
          gpuProto.requestAdapter = makeSboxMethod('requestAdapter', 0, function requestAdapter(...args) {
            return origReq.apply(this, args).then(() => null);
          });
        } else if (gpuMode === 'webgl' && gpuInfo && gpuProto && typeof gpuProto.requestAdapter === 'function') {
          const infoOverrides = new WeakMap();
          const adapterInfos = new WeakMap();
          const featuresMap = new WeakMap();
          const featureIters = new WeakMap();
          const patchedIterProtos = new WeakSet();
          const limitsMap = new WeakMap();
          const deviceAdapters = new WeakSet();
          const patchedInfoKeys = new WeakMap();
          const patchedFeatProtos = new WeakSet();
          const patchedLimProtos = new WeakSet();
          const patchedAdapterProtos = new WeakSet();
          const patchedDeviceProtos = new WeakSet();
          const tv = String(gpuInfo.vendor || '').toLowerCase().trim();
          const ta = String(gpuInfo.architecture || '').toLowerCase().trim();
          const disallowedFeat = new Set();
          if (tv === 'intel' || tv === 'nvidia' || tv === 'amd') {
            disallowedFeat.add('texture-compression-astc');
            disallowedFeat.add('texture-compression-etc2');
            if (tv === 'intel' && (ta.includes('gen9') || ta.includes('gen7') || ta.includes('gen11') || ta.includes('gen-9') || ta.includes('gen-7'))) {
              disallowedFeat.add('shader-f16');
              disallowedFeat.add('subgroups-f16');
            }
          } else if (tv === 'qualcomm' || tv === 'arm' || tv === 'samsung') {
            disallowedFeat.add('texture-compression-bc');
          }
          const rememberFeatures = (features) => {
            if (!features || !disallowedFeat.size || featuresMap.has(features)) return;
            try {
              const allowed = new Set();
              let removed = false;
              for (const val of features) {
                if (disallowedFeat.has(val)) removed = true;
                else allowed.add(val);
              }
              featuresMap.set(features, removed ? allowed : null);
            } catch (_) {}
          };
          const filterIter = (iter, allowed, entries) => {
            const p = Object.getPrototypeOf(iter);
            if (!patchedIterProtos.has(p)) {
              const d = Object.getOwnPropertyDescriptor(p, 'next');
              if (d && typeof d.value === 'function') {
                const origNext = d.value;
                Object.defineProperty(p, 'next', {
                  ...d,
                  value: makeSboxMethod('next', 0, function nextFeature(...args) {
                    let item = origNext.apply(this, args);
                    const f = featureIters.get(this);
                    while (f && !item.done && !f.allowed.has(f.entries ? item.value[0] : item.value)) {
                      item = origNext.apply(this, args);
                    }
                    return item;
                  }),
                });
              }
              patchedIterProtos.add(p);
            }
            featureIters.set(iter, { allowed, entries });
            return iter;
          };
          const getFamLimits = (v) => {
            if (v === 'nvidia' || v === 'amd') {
              return { maxTextureDimension1D: 16384, maxTextureDimension2D: 16384, maxTextureDimension3D: 2048, maxTextureArrayLayers: 2048, maxBufferSize: 2147483648, maxStorageBufferBindingSize: 2147483648, minUniformBufferOffsetAlignment: 256, minStorageBufferOffsetAlignment: 256, maxComputeWorkgroupStorageSize: 32768, maxComputeInvocationsPerWorkgroup: 1024, maxComputeWorkgroupSizeX: 1024, maxComputeWorkgroupSizeY: 1024, maxComputeWorkgroupSizeZ: 64 };
            }
            if (v === 'intel' || v === 'apple') {
              return { maxTextureDimension1D: 16384, maxTextureDimension2D: 16384, maxTextureDimension3D: 2048, maxTextureArrayLayers: 2048, maxBufferSize: 2147483648, maxStorageBufferBindingSize: 1073741824, minUniformBufferOffsetAlignment: 256, minStorageBufferOffsetAlignment: 256, maxComputeWorkgroupStorageSize: 32768, maxComputeInvocationsPerWorkgroup: 1024, maxComputeWorkgroupSizeX: 1024, maxComputeWorkgroupSizeY: 1024, maxComputeWorkgroupSizeZ: 64 };
            }
            if (v === 'qualcomm' || v === 'arm') {
              return { maxTextureDimension1D: 8192, maxTextureDimension2D: 8192, maxTextureDimension3D: 2048, maxTextureArrayLayers: 2048, maxBufferSize: 268435456, maxStorageBufferBindingSize: 134217728, minUniformBufferOffsetAlignment: 256, minStorageBufferOffsetAlignment: 256, maxComputeWorkgroupStorageSize: 16384, maxComputeInvocationsPerWorkgroup: 256, maxComputeWorkgroupSizeX: 256, maxComputeWorkgroupSizeY: 256, maxComputeWorkgroupSizeZ: 64 };
            }
            return {};
          };
          const resolveLimits = (hostLimits) => {
            const fam = getFamLimits(tv);
            const out = {};
            for (const [k, fv] of Object.entries(fam)) {
              try {
                const hv = hostLimits[k];
                if (typeof hv === 'number') out[k] = k.startsWith('min') ? Math.max(fv, hv) : Math.min(fv, hv);
              } catch (_) {}
            }
            return out;
          };
          const patchInfoAccessors = (iProto) => {
            const p = iProto || (typeof GPUAdapterInfo !== 'undefined' && GPUAdapterInfo.prototype) || null;
            if (!p) return;
            let seen = patchedInfoKeys.get(p);
            if (!seen) { seen = new Set(); patchedInfoKeys.set(p, seen); }
            for (const key of Object.keys(gpuInfo)) {
              if (seen.has(key)) continue;
              const d = Object.getOwnPropertyDescriptor(p, key);
              if (!d || typeof d.get !== 'function') continue;
              const natGet = d.get;
              Object.defineProperty(p, key, {
                configurable: d.configurable,
                enumerable: d.enumerable,
                get: makeSboxGetter(key, function (nativeVal) {
                  const val = infoOverrides.get(this);
                  return val && Object.prototype.hasOwnProperty.call(val, key) ? val[key] : nativeVal;
                }, natGet),
                set: d.set,
              });
              seen.add(key);
            }
          };
          const patchFeaturesProto = (fProto) => {
            if (!fProto || patchedFeatProtos.has(fProto)) return;
            patchedFeatProtos.add(fProto);
            const sd = Object.getOwnPropertyDescriptor(fProto, 'size');
            if (sd && typeof sd.get === 'function') {
              const natSize = sd.get;
              Object.defineProperty(fProto, 'size', {
                configurable: sd.configurable,
                enumerable: sd.enumerable,
                get: makeSboxGetter('size', function (nativeVal) {
                  return featuresMap.get(this)?.size ?? nativeVal;
                }, natSize),
                set: sd.set,
              });
            }
            const hd = Object.getOwnPropertyDescriptor(fProto, 'has');
            if (hd && typeof hd.value === 'function') {
              const natHas = hd.value;
              Object.defineProperty(fProto, 'has', {
                ...hd,
                value: makeSboxMethod('has', 1, function has(arg) {
                  const flt = featuresMap.get(this);
                  if (!flt || arguments.length < 1) return natHas.apply(this, arguments);
                  if (typeof arg === 'string') return natHas.call(this, arg) && flt.has(arg);
                  let keyStr = '';
                  const res = natHas.call(this, { toString() { keyStr = String(arg); return keyStr; } });
                  return res && flt.has(keyStr);
                }),
              });
            }
            const iterCache = new Map();
            for (const key of ['entries', 'keys', 'values', Symbol.iterator]) {
              const desc = Object.getOwnPropertyDescriptor(fProto, key);
              const orig = desc && desc.value;
              if (typeof orig !== 'function') continue;
              let wrapped = iterCache.get(orig);
              if (!wrapped) {
                wrapped = makeSboxMethod(typeof key === 'string' ? key : 'values', 0, function (...args) {
                  const iter = orig.apply(this, args);
                  const allowed = featuresMap.get(this);
                  return allowed ? filterIter(iter, allowed, key === 'entries') : iter;
                });
                iterCache.set(orig, wrapped);
              }
              Object.defineProperty(fProto, key, { ...desc, value: wrapped });
            }
            const fd = Object.getOwnPropertyDescriptor(fProto, 'forEach');
            if (fd && typeof fd.value === 'function') {
              const natFE = fd.value;
              Object.defineProperty(fProto, 'forEach', {
                ...fd,
                value: makeSboxMethod('forEach', 1, function forEach(cb, thisArg) {
                  const flt = featuresMap.get(this);
                  if (!flt || typeof cb !== 'function') return natFE.apply(this, arguments);
                  return natFE.call(this, function (v, k, owner) {
                    if (flt.has(v)) cb.call(this, v, k, owner);
                  }, thisArg);
                }),
              });
            }
          };
          const patchLimitsProto = (lProto) => {
            if (!lProto || patchedLimProtos.has(lProto)) return;
            patchedLimProtos.add(lProto);
            for (const key of Object.getOwnPropertyNames(lProto)) {
              if (key === 'constructor') continue;
              const d = Object.getOwnPropertyDescriptor(lProto, key);
              if (!d || typeof d.get !== 'function') continue;
              const natGet = d.get;
              Object.defineProperty(lProto, key, {
                configurable: d.configurable,
                enumerable: d.enumerable,
                get: makeSboxGetter(key, function (nativeVal) {
                  const c = limitsMap.get(this);
                  return c && Object.prototype.hasOwnProperty.call(c, key) ? c[key] : nativeVal;
                }, natGet),
                set: d.set,
              });
            }
          };
          const prepareDevice = (dev) => {
            if (!dev || typeof dev !== 'object') return;
            deviceAdapters.add(dev);
            const dp = Object.getPrototypeOf(dev);
            if (dp && !patchedDeviceProtos.has(dp)) {
              patchedDeviceProtos.add(dp);
              const did = Object.getOwnPropertyDescriptor(dp, 'adapterInfo');
              if (did && typeof did.get === 'function') {
                const nat = did.get;
                Object.defineProperty(dp, 'adapterInfo', {
                  configurable: did.configurable,
                  enumerable: did.enumerable,
                  get: makeSboxGetter('adapterInfo', function (info) {
                    if (info && typeof info === 'object' && deviceAdapters.has(this)) {
                      patchInfoAccessors(Object.getPrototypeOf(info));
                      infoOverrides.set(info, gpuInfo);
                    }
                    return info;
                  }, nat),
                  set: did.set,
                });
              }
              const dfd = Object.getOwnPropertyDescriptor(dp, 'features');
              if (dfd && typeof dfd.get === 'function') {
                const nat = dfd.get;
                Object.defineProperty(dp, 'features', {
                  configurable: dfd.configurable,
                  enumerable: dfd.enumerable,
                  get: makeSboxGetter('features', function (f) {
                    if (f && typeof f === 'object' && deviceAdapters.has(this)) {
                      patchFeaturesProto(Object.getPrototypeOf(f));
                      rememberFeatures(f);
                    }
                    return f;
                  }, nat),
                  set: dfd.set,
                });
              }
              const dld = Object.getOwnPropertyDescriptor(dp, 'limits');
              if (dld && typeof dld.get === 'function') {
                const nat = dld.get;
                Object.defineProperty(dp, 'limits', {
                  configurable: dld.configurable,
                  enumerable: dld.enumerable,
                  get: makeSboxGetter('limits', function (l) {
                    if (l && typeof l === 'object' && deviceAdapters.has(this)) {
                      patchLimitsProto(Object.getPrototypeOf(l));
                      if (!limitsMap.has(l)) limitsMap.set(l, resolveLimits(l));
                    }
                    return l;
                  }, nat),
                  set: dld.set,
                });
              }
            }
            try { if (dev.adapterInfo) { patchInfoAccessors(Object.getPrototypeOf(dev.adapterInfo)); infoOverrides.set(dev.adapterInfo, gpuInfo); } } catch (_) {}
            try { if (dev.features) { patchFeaturesProto(Object.getPrototypeOf(dev.features)); rememberFeatures(dev.features); } } catch (_) {}
            try { if (dev.limits) { patchLimitsProto(Object.getPrototypeOf(dev.limits)); if (!limitsMap.has(dev.limits)) limitsMap.set(dev.limits, resolveLimits(dev.limits)); } } catch (_) {}
          };
          const patchAdapterProto = (aProto) => {
            if (!aProto || patchedAdapterProtos.has(aProto)) return;
            patchedAdapterProtos.add(aProto);
            const id = Object.getOwnPropertyDescriptor(aProto, 'info');
            if (id && typeof id.get === 'function') {
              const nat = id.get;
              Object.defineProperty(aProto, 'info', {
                configurable: id.configurable,
                enumerable: id.enumerable,
                get: makeSboxGetter('info', function (nativeVal) { return adapterInfos.get(this) || nativeVal; }, nat),
                set: id.set,
              });
            }
            if (gpuInfo.isFallbackAdapter === false) {
              const fbd = Object.getOwnPropertyDescriptor(aProto, 'isFallbackAdapter');
              if (fbd && typeof fbd.get === 'function' && fbd.configurable) {
                const nat = fbd.get;
                Object.defineProperty(aProto, 'isFallbackAdapter', {
                  configurable: fbd.configurable,
                  enumerable: fbd.enumerable,
                  get: makeSboxGetter('isFallbackAdapter', function (nativeVal) { return adapterInfos.has(this) ? false : nativeVal; }, nat),
                  set: fbd.set,
                });
              }
            }
            const fd = Object.getOwnPropertyDescriptor(aProto, 'features');
            if (fd && typeof fd.get === 'function') {
              const nat = fd.get;
              Object.defineProperty(aProto, 'features', {
                configurable: fd.configurable,
                enumerable: fd.enumerable,
                get: makeSboxGetter('features', function (f) { rememberFeatures(f); return f; }, nat),
                set: fd.set,
              });
            }
            const ld = Object.getOwnPropertyDescriptor(aProto, 'limits');
            if (ld && typeof ld.get === 'function') {
              const nat = ld.get;
              Object.defineProperty(aProto, 'limits', {
                configurable: ld.configurable,
                enumerable: ld.enumerable,
                get: makeSboxGetter('limits', function (l) { if (l && !limitsMap.has(l)) limitsMap.set(l, resolveLimits(l)); return l; }, nat),
                set: ld.set,
              });
            }
            if (typeof aProto.requestAdapterInfo === 'function') {
              const origInfo = aProto.requestAdapterInfo;
              aProto.requestAdapterInfo = makeSboxMethod('requestAdapterInfo', 0, function (...args) {
                const self = this;
                return origInfo.apply(self, args).then((info) => {
                  if (!info || typeof info !== 'object') return info;
                  patchInfoAccessors(Object.getPrototypeOf(info));
                  infoOverrides.set(info, gpuInfo);
                  adapterInfos.set(self, info);
                  return info;
                });
              });
            }
            if (typeof aProto.requestDevice === 'function') {
              const origDev = aProto.requestDevice;
              aProto.requestDevice = makeSboxMethod('requestDevice', 0, function (...args) {
                return origDev.apply(this, args).then((dev) => { prepareDevice(dev); return dev; });
              });
            }
          };
          if (typeof GPUAdapter !== 'undefined' && GPUAdapter.prototype) patchAdapterProto(GPUAdapter.prototype);
          if (typeof GPUAdapterInfo !== 'undefined' && GPUAdapterInfo.prototype) patchInfoAccessors(GPUAdapterInfo.prototype);
          const origReq = gpuProto.requestAdapter;
          gpuProto.requestAdapter = makeSboxMethod('requestAdapter', 0, function requestAdapter(...args) {
            return origReq.apply(this, args).then((adapter) => {
              if (!adapter) return adapter;
              patchAdapterProto(Object.getPrototypeOf(adapter));
              try { if (adapter.info) { patchInfoAccessors(Object.getPrototypeOf(adapter.info)); infoOverrides.set(adapter.info, gpuInfo); adapterInfos.set(adapter, adapter.info); } } catch (_) {}
              try { if (adapter.features) { patchFeaturesProto(Object.getPrototypeOf(adapter.features)); rememberFeatures(adapter.features); } } catch (_) {}
              try { if (adapter.limits) { patchLimitsProto(Object.getPrototypeOf(adapter.limits)); if (!limitsMap.has(adapter.limits)) limitsMap.set(adapter.limits, resolveLimits(adapter.limits)); } } catch (_) {}
              return adapter;
            });
          });
        }
      } catch (_) {}
    }
    if (cfg.webrtc) {
      try {
        if (cfg.webrtc.mode === 'disabled') {
          const OrigRTC = window.RTCPeerConnection || window.webkitRTCPeerConnection;
          if (typeof OrigRTC === 'function') {
            const origProto = OrigRTC.prototype;
            const PatchedDisabled = function RTCPeerConnection(...args) {
              if (!new.target) return OrigRTC.apply(this, args);
              throw new DOMException('WebRTC is disabled by permissions policy', 'NotAllowedError');
            };
            if (origProto) {
              try { Object.defineProperty(PatchedDisabled, 'prototype', { value: origProto, writable: false, enumerable: false, configurable: false }); } catch (_) {}
            }
            try { Object.setPrototypeOf(PatchedDisabled, Object.getPrototypeOf(OrigRTC)); } catch (_) {}
            for (const key of Object.getOwnPropertyNames(OrigRTC)) {
              if (key === 'prototype' || key === 'name' || key === 'length') continue;
              try { const d = Object.getOwnPropertyDescriptor(OrigRTC, key); if (d) Object.defineProperty(PatchedDisabled, key, d); } catch (_) {}
            }
            try { Object.defineProperty(PatchedDisabled, 'length', { configurable: true, value: 0 }); } catch (_) {}
            const blocked = new Proxy(PatchedDisabled, {});
            setSboxNative(blocked, 'function RTCPeerConnection() { [native code] }');
            if (origProto) try { Object.defineProperty(origProto, 'constructor', { value: blocked, writable: true, configurable: true, enumerable: false }); } catch (_) {}
            window.RTCPeerConnection = blocked;
            if ('webkitRTCPeerConnection' in window) window.webkitRTCPeerConnection = blocked;
          }
        } else if (cfg.webrtc.mode === 'proxy' && cfg.webrtc.address) {
          const targetIp = String(cfg.webrtc.address || '');
          const localMdns = String(cfg.webrtc.localMdns || '').trim();
          const candRe = /^(a=)?candidate:(\S+) (\d+) (\S+) (\d+) (\S+) (\d+) typ (\S+)([\s\S]*)$/;
          const raddrRe = / raddr (\S+)/;
          const connRe = /^(c=IN IP[46] )([^\s]+)([\s]*)$/;
          const rewriteCandLine = (line, m0) => {
            if (typeof line !== 'string' || !targetIp) return line;
            const m = m0 || line.match(candRe);
            if (!m) return line;
            let changed = false;
            let addr = m[6];
            if (String(m[8] || '') !== 'relay' && addr !== targetIp) {
              addr = (String(m[8]) === 'host' && localMdns) ? localMdns : targetIp;
              changed = true;
            }
            const tail = m[9].replace(raddrRe, (w, base) => {
              if (base === '0.0.0.0' || base === '::') return w;
              changed = true;
              return ' raddr 0.0.0.0';
            });
            return changed ? (m[1] || '') + 'candidate:' + m[2] + ' ' + m[3] + ' ' + m[4] + ' ' + m[5] + ' ' + addr + ' ' + m[7] + ' typ ' + m[8] + tail : line;
          };
          const rewriteSdp = (desc) => {
            if (!desc || typeof desc.sdp !== 'string' || !targetIp) return desc;
            try {
              const nl = String.fromCharCode(10);
              const lines = desc.sdp.split(nl);
              const relayAddrs = new Set();
              const matches = new Array(lines.length);
              for (let i = 0; i < lines.length; i++) {
                if (lines[i].startsWith('a=candidate:') || lines[i].startsWith('candidate:')) {
                  const m = lines[i].match(candRe);
                  if (m) { matches[i] = m; if (String(m[8] || '') === 'relay') relayAddrs.add(m[6]); }
                }
              }
              let changed = false;
              for (let i = 0; i < lines.length; i++) {
                let next = lines[i];
                if (matches[i]) next = rewriteCandLine(next, matches[i]);
                else if (next.startsWith('c=IN ')) {
                  const cm = next.match(connRe);
                  if (cm && !relayAddrs.has(cm[2]) && cm[2] !== '0.0.0.0' && cm[2] !== '::' && cm[2] !== targetIp) next = 'c=IN IP4 ' + targetIp + cm[3];
                }
                if (next !== lines[i]) { lines[i] = next; changed = true; }
              }
              return changed ? Object.assign({}, desc, { sdp: lines.join(nl) }) : desc;
            } catch (_) { return desc; }
          };
          const rewriteDesc = (desc) => {
            const next = rewriteSdp(desc);
            if (next === desc) return desc;
            try { return new RTCSessionDescription({ type: next.type, sdp: next.sdp }); } catch (_) { return next; }
          };
          const rebuildCand = (c, rawLine) => {
            const line = rewriteCandLine(rawLine);
            if (line === rawLine) return null;
            return new RTCIceCandidate({ candidate: line, sdpMid: c.sdpMid, sdpMLineIndex: c.sdpMLineIndex, usernameFragment: c.usernameFragment });
          };
          const evCands = new WeakMap();
          const iceEvProto = typeof RTCPeerConnectionIceEvent !== 'undefined' ? RTCPeerConnectionIceEvent.prototype : null;
          const iceEvDesc = iceEvProto && Object.getOwnPropertyDescriptor(iceEvProto, 'candidate');
          if (iceEvDesc && typeof iceEvDesc.get === 'function' && iceEvDesc.configurable !== false) {
            const natGet = iceEvDesc.get;
            Object.defineProperty(iceEvProto, 'candidate', {
              configurable: true,
              enumerable: iceEvDesc.enumerable !== false,
              get: makeSboxGetter('candidate', function (origCand) {
                if (!origCand || typeof origCand !== 'object' || !this || this.isTrusted !== true) return origCand;
                let hit;
                try { hit = evCands.get(this); } catch (_) { return origCand; }
                if (hit !== undefined) return hit;
                let rb = null;
                try { rb = rebuildCand(origCand, origCand.candidate); } catch (_) {}
                try { evCands.set(this, rb || origCand); } catch (_) {}
                return rb || origCand;
              }, natGet),
            });
          }
          const pcProto = window.RTCPeerConnection && RTCPeerConnection.prototype;
          if (pcProto) {
            const verbatim = new WeakSet();
            const descCache = new WeakMap();
            const natDescs = new Map();
            for (const k of ['localDescription', 'currentLocalDescription', 'pendingLocalDescription']) {
              const d = Object.getOwnPropertyDescriptor(pcProto, k);
              if (d && typeof d.get === 'function') natDescs.set(k, d);
            }
            if (typeof pcProto.createOffer === 'function') {
              const orig = pcProto.createOffer;
              pcProto.createOffer = makeSboxMethod('createOffer', orig.length, function (...args) {
                return orig.apply(this, args).then((o) => rewriteSdp(o));
              });
            }
            if (typeof pcProto.createAnswer === 'function') {
              const orig = pcProto.createAnswer;
              pcProto.createAnswer = makeSboxMethod('createAnswer', orig.length, function (...args) {
                return orig.apply(this, args).then((a) => rewriteSdp(a));
              });
            }
            if (typeof pcProto.setLocalDescription === 'function') {
              const orig = pcProto.setLocalDescription;
              pcProto.setLocalDescription = makeSboxMethod('setLocalDescription', orig.length, function (desc, ...args) {
                const supplied = Boolean(desc) && typeof desc.sdp === 'string';
                return orig.call(this, desc, ...args).then((res) => {
                  if (supplied) {
                    for (const [k, d] of natDescs) {
                      try { const r = d.get.call(this); if (r && typeof r === 'object') verbatim.add(r); } catch (_) {}
                    }
                  }
                  return res;
                });
              });
            }
            for (const [k, d] of natDescs) {
              if (d.configurable === false) continue;
              const natGet = d.get;
              Object.defineProperty(pcProto, k, {
                configurable: true,
                enumerable: d.enumerable !== false,
                get: makeSboxGetter(k, function (raw) {
                  if (!raw || typeof raw !== 'object') return raw;
                  try { if (verbatim.has(raw)) return raw; } catch (_) {}
                  let hit = null;
                  try { hit = descCache.get(raw); } catch (_) {}
                  if (hit) return hit;
                  const w = rewriteDesc(raw);
                  try { descCache.set(raw, w); } catch (_) {}
                  return w;
                }, natGet),
              });
            }
            if (typeof pcProto.getStats === 'function') {
              const origStats = pcProto.getStats;
              const statsEntries = new WeakMap();
              const statsIters = new WeakMap();
              const spProto = typeof RTCStatsReport !== 'undefined' ? RTCStatsReport.prototype : null;
              const natForEach = spProto && Object.getOwnPropertyDescriptor(spProto, 'forEach')?.value;
              const rwEntry = (e) => {
                if (!e || e.type !== 'local-candidate' || String(e.candidateType || '') === 'relay') return e;
                const copy = Object.assign({}, e);
                const nextAddr = (String(e.candidateType || '') === 'host' && localMdns) ? localMdns : targetIp;
                if ('address' in copy) copy.address = nextAddr;
                if ('ip' in copy) copy.ip = nextAddr;
                if ('relatedAddress' in copy && copy.relatedAddress && copy.relatedAddress !== '0.0.0.0' && copy.relatedAddress !== '::') copy.relatedAddress = '0.0.0.0';
                return copy;
              };
              const entryFor = (m, val) => {
                if (!val) return val;
                if (Array.isArray(val)) { const e = m.get(val[0]); return e ? [val[0], Object.assign({}, e)] : val; }
                return val.id !== undefined && m.has(val.id) ? Object.assign({}, m.get(val.id)) : val;
              };
              if (spProto) {
                for (const key of ['get', 'forEach', 'values', 'entries', Symbol.iterator]) {
                  const d = Object.getOwnPropertyDescriptor(spProto, key);
                  const nat = d && d.value;
                  if (typeof nat !== 'function' || d.configurable === false) continue;
                  const fn = key === 'get'
                    ? function get(id) { const m = statsEntries.get(this); const e = m && m.get(id); return e ? Object.assign({}, e) : nat.call(this, id); }
                    : key === 'forEach'
                      ? function forEach(cb, ta) {
                          const m = statsEntries.get(this);
                          if (typeof cb !== 'function' || !m || !m.size) return nat.call(this, cb, ta);
                          return nat.call(this, function (v, k, r) { return cb.call(ta, entryFor(m, v), k, r); }, ta);
                        }
                      : function () {
                          const iter = nat.call(this);
                          const m = statsEntries.get(this);
                          if (m && m.size && iter && typeof iter === 'object') {
                            statsIters.set(iter, m);
                            const ip = Object.getPrototypeOf(iter);
                            const nd = ip && Object.getOwnPropertyDescriptor(ip, 'next');
                            if (nd && typeof nd.value === 'function' && !sboxNative.has(nd.value) && nd.configurable !== false) {
                              const natNext = nd.value;
                              Object.defineProperty(ip, 'next', {
                                ...nd,
                                value: makeSboxMethod('next', 0, function next() {
                                  const res = natNext.call(this);
                                  const rm = statsIters.get(this);
                                  if (!rm || !res || res.done) return res;
                                  const sub = entryFor(rm, res.value);
                                  return sub === res.value ? res : { ...res, value: sub };
                                }),
                              });
                            }
                          }
                          return iter;
                        };
                  Object.defineProperty(spProto, key, { ...d, value: makeSboxMethod(nat.name || String(key), nat.length, fn) });
                }
              }
              pcProto.getStats = makeSboxMethod('getStats', origStats.length, function (...args) {
                return origStats.apply(this, args).then((report) => {
                  if (report && typeof report === 'object' && natForEach) {
                    const m = new Map();
                    natForEach.call(report, (e) => {
                      const rw = rwEntry(e);
                      if (rw !== e && e && e.id !== undefined) m.set(e.id, rw);
                    });
                    if (m.size) statsEntries.set(report, m);
                  }
                  return report;
                });
              });
              // Sender/receiver-level getStats() carry the same local-candidate
              // entries; leave them alone and a detector reading only
              // sender.getStats() sees the machine's real candidates.
              for (const statsOwner of [globalThis.RTCRtpSender, globalThis.RTCRtpReceiver]) {
                const ownerProto = statsOwner && statsOwner.prototype;
                if (ownerProto && typeof ownerProto.getStats === 'function') {
                  const origOwnerStats = ownerProto.getStats;
                  ownerProto.getStats = makeSboxMethod('getStats', origOwnerStats.length, function (...args) {
                    return origOwnerStats.apply(this, args).then((report) => {
                      if (report && typeof report === 'object' && natForEach) {
                        const m = new Map();
                        natForEach.call(report, (e) => {
                          const rw = rwEntry(e);
                          if (rw !== e && e && e.id !== undefined) m.set(e.id, rw);
                        });
                        if (m.size) statsEntries.set(report, m);
                      }
                      return report;
                    });
                  });
                }
              }
            }
          }
          const tpProto = typeof RTCIceTransport !== 'undefined' ? RTCIceTransport.prototype : null;
          if (tpProto && typeof tpProto.getLocalCandidates === 'function') {
            const origLC = tpProto.getLocalCandidates;
            const tpCache = new WeakMap();
            tpProto.getLocalCandidates = makeSboxMethod('getLocalCandidates', 0, function (...args) {
              const list = origLC.apply(this, args);
              if (!Array.isArray(list)) return list;
              return list.map((c) => {
                if (!c || typeof c !== 'object') return c;
                let hit;
                try { hit = tpCache.get(c); } catch (_) { return c; }
                if (hit !== undefined) return hit;
                let rb = null;
                try { rb = rebuildCand(c, String(c.candidate || '')); } catch (_) {}
                try { tpCache.set(c, rb || c); } catch (_) {}
                return rb || c;
              });
            });
          }
        }
      } catch (_) {}
    }
    if (!isIosPersona && cfg.connection && typeof navigator !== 'undefined' && navigator.connection) {
      try {
        const netProto = Object.getPrototypeOf(navigator.connection);
        const netState = cfg.connection;
        for (const key of ['type', 'effectiveType', 'downlink', 'downlinkMax', 'rtt', 'saveData']) {
          const d = Object.getOwnPropertyDescriptor(netProto, key);
          if (!d || typeof d.get !== 'function' || !d.configurable) continue;
          const origGet = d.get;
          Object.defineProperty(netProto, key, {
            configurable: d.configurable,
            enumerable: d.enumerable !== false,
            get: makeSboxGetter(key, function (nativeVal) {
              return Object.prototype.hasOwnProperty.call(netState, key) ? netState[key] : nativeVal;
            }, origGet),
          });
        }
      } catch (_) {}
    }
    if (!isIosPersona && cfg.battery && typeof Navigator !== 'undefined' && Navigator.prototype && typeof navigator !== 'undefined') {
      try {
        const navProto = Navigator.prototype;
        const navBrand = Object.getOwnPropertyDescriptor(navProto, 'hardwareConcurrency')?.get;
        const isNavObj = (r) => {
          if (r === navigator) return true;
          try { if (navBrand) { navBrand.call(r); return true; } } catch (_) {}
          return false;
        };
        if (cfg.battery.mode === 'blocked' && typeof navProto.getBattery === 'function') {
          const origGB = navProto.getBattery;
          navProto.getBattery = makeSboxMethod('getBattery', 0, function getBattery() {
            if (!isNavObj(this)) return origGB.apply(this, arguments);
            return Promise.reject(new DOMException('Battery status is not allowed by Permissions Policy', 'NotAllowedError'));
          });
        } else if (cfg.battery.mode === 'noise' && cfg.battery.value && !cfg.battery.value.blocked && typeof navProto.getBattery === 'function') {
          const snap = cfg.battery.value;
          const bState = {
            charging: Boolean(snap.charging),
            chargingTime: snap.chargingTime == null ? Infinity : Number(snap.chargingTime),
            dischargingTime: snap.dischargingTime == null ? Infinity : Number(snap.dischargingTime),
            level: Math.min(1, Math.max(0, Number(snap.level) || 0)),
          };
          const bProto = typeof BatteryManager !== 'undefined' ? BatteryManager.prototype : null;
          const bStates = new WeakMap();
          if (bProto) {
            for (const key of Object.keys(bState)) {
              const d = Object.getOwnPropertyDescriptor(bProto, key);
              if (!d || typeof d.get !== 'function') continue;
              const natGet = d.get;
              Object.defineProperty(bProto, key, {
                configurable: d.configurable,
                enumerable: d.enumerable,
                get: makeSboxGetter(key, function (nativeVal) {
                  const st = bStates.get(this);
                  return st && Object.prototype.hasOwnProperty.call(st, key) ? st[key] : nativeVal;
                }, natGet),
                set: d.set,
              });
            }
          }
          const origGB = navProto.getBattery;
          navProto.getBattery = makeSboxMethod('getBattery', 0, function getBattery() {
            if (!isNavObj(this)) return origGB.apply(this, arguments);
            return origGB.call(this).then((mgr) => {
              if (mgr) bStates.set(mgr, bState);
              return mgr;
            });
          });
        }
      } catch (_) {}
    }
    if (cfg.mediaDevices && typeof navigator !== 'undefined' && navigator.mediaDevices) {
      try {
        const md = navigator.mediaDevices;
        const mdProto = typeof MediaDevices !== 'undefined' ? MediaDevices.prototype : Object.getPrototypeOf(md);
        const mdBrand = mdProto && Object.getOwnPropertyDescriptor(mdProto, 'ondevicechange')?.get;
        const isMdObj = (r) => {
          if (r === md) return true;
          try { if (mdBrand) { mdBrand.call(r); return true; } } catch (_) {}
          return false;
        };
        if ((cfg.mediaDevices.blockCapture || cfg.mediaDevices.mode === 'empty') && mdProto && typeof mdProto.getUserMedia === 'function') {
          const origGUM = mdProto.getUserMedia;
          mdProto.getUserMedia = makeSboxMethod('getUserMedia', 1, function getUserMedia() {
            if (!isMdObj(this)) return origGUM.apply(this, arguments);
            return Promise.reject(new DOMException('Media capture is unavailable for this profile', cfg.mediaDevices.blockCapture ? 'NotAllowedError' : 'NotFoundError'));
          });
        }
        if (cfg.mediaDevices.mode && cfg.mediaDevices.mode !== 'real' && Array.isArray(cfg.mediaDevices.devices) && mdProto && typeof mdProto.enumerateDevices === 'function') {
          const devProto = typeof MediaDeviceInfo !== 'undefined' ? MediaDeviceInfo.prototype : Object.prototype;
          const dStates = new WeakMap();
          for (const key of ['deviceId', 'kind', 'label', 'groupId']) {
            const d = Object.getOwnPropertyDescriptor(devProto, key);
            if (!d || typeof d.get !== 'function') continue;
            const natGet = d.get;
            Object.defineProperty(devProto, key, {
              configurable: d.configurable,
              enumerable: d.enumerable,
              get: makeSboxGetter(key, function (orig) {
                const st = dStates.get(this);
                return st ? st[key] : orig.call(this);
              }, natGet, true),
              set: d.set,
            });
          }
          const toJsonDesc = Object.getOwnPropertyDescriptor(devProto, 'toJSON');
          if (toJsonDesc && typeof toJsonDesc.value === 'function') {
            const natToJson = toJsonDesc.value;
            Object.defineProperty(devProto, 'toJSON', {
              ...toJsonDesc,
              value: makeSboxMethod('toJSON', 0, function toJSON() {
                const st = dStates.get(this);
                return st ? { deviceId: st.deviceId, kind: st.kind, label: st.label, groupId: st.groupId } : natToJson.apply(this, arguments);
              }),
            });
          }
          const mkDev = (d, blind) => {
            const item = Object.create(devProto);
            dStates.set(item, {
              deviceId: blind ? '' : String(d.deviceId || ''),
              kind: String(d.kind || ''),
              label: blind ? '' : String(d.label || ''),
              groupId: blind ? '' : String(d.groupId || ''),
            });
            return item;
          };
          const devKinds = cfg.mediaDevices.devices.map((d) => String(d.kind || ''));
          const fullDevs = cfg.mediaDevices.devices.map((d) => mkDev(d, false));
          const withheldDevs = cfg.mediaDevices.devices.map((d) => mkDev(d, true));
          const origEnum = mdProto.enumerateDevices;
          mdProto.enumerateDevices = makeSboxMethod('enumerateDevices', 0, function enumerateDevices(...args) {
            if (!isMdObj(this)) return origEnum.apply(this, args);
            return origEnum.apply(this, args).then((nativeList) => {
              const present = new Set(), exposed = new Set(), withheld = new Set();
              for (const dev of nativeList) {
                present.add(dev.kind);
                if (dev.label) exposed.add(dev.kind);
              }
              return fullDevs.flatMap((dev, i) => {
                const kind = devKinds[i];
                if (!present.has(kind)) return [];
                if (exposed.has(kind)) return [dev];
                if (withheld.has(kind)) return [];
                withheld.add(kind);
                return [withheldDevs[i]];
              });
            });
          });
        }
      } catch (_) {}
    }
    if (cfg.speech && typeof SpeechSynthesis !== 'undefined' && SpeechSynthesis.prototype) {
      try {
        const spProto = SpeechSynthesis.prototype;
        const pausedGet = Object.getOwnPropertyDescriptor(spProto, 'paused')?.get;
        const isSpObj = (r) => {
          if (!r || typeof r !== 'object') return false;
          if (pausedGet) { try { pausedGet.call(r); return true; } catch (_) { return false; } }
          return r === window.speechSynthesis;
        };
        if (cfg.speech.mode === 'blocked' && typeof spProto.getVoices === 'function') {
          const origGV = spProto.getVoices;
          spProto.getVoices = makeSboxMethod('getVoices', 0, function getVoices() {
            if (!isSpObj(this)) return origGV.apply(this, arguments);
            return [];
          });
        } else if (cfg.speech.mode === 'noise' && Array.isArray(cfg.speech.voices) && typeof spProto.getVoices === 'function') {
          const vProto = typeof SpeechSynthesisVoice !== 'undefined' ? SpeechSynthesisVoice.prototype : Object.prototype;
          const vStates = new WeakMap();
          for (const key of ['name', 'lang', 'default', 'localService', 'voiceURI']) {
            const d = Object.getOwnPropertyDescriptor(vProto, key);
            if (!d || typeof d.get !== 'function') continue;
            const natGet = d.get;
            Object.defineProperty(vProto, key, {
              configurable: d.configurable,
              enumerable: d.enumerable,
              get: makeSboxGetter(key, function (orig) {
                const st = vStates.get(this);
                return st ? st[key] : orig.call(this);
              }, natGet, true),
              set: d.set,
            });
          }
          const voices = cfg.speech.voices.map((v) => {
            const obj = Object.create(vProto);
            vStates.set(obj, {
              name: String(v.name || ''),
              lang: String(v.lang || 'en-US'),
              default: Boolean(v.default),
              localService: v.localService !== false,
              voiceURI: String(v.voiceURI || v.name || ''),
            });
            return obj;
          });
          let voicesReady = false;
          const markReady = () => { voicesReady = true; };
          try {
            if (window.speechSynthesis && typeof window.speechSynthesis.addEventListener === 'function') {
              window.speechSynthesis.addEventListener('voiceschanged', markReady, { once: true });
            }
          } catch (_) {}
          try { setTimeout(markReady, 1000); } catch (_) { markReady(); }
          const origGV = spProto.getVoices;
          spProto.getVoices = makeSboxMethod('getVoices', 0, function getVoices() {
            if (!isSpObj(this)) return origGV.apply(this, arguments);
            return voicesReady ? voices.slice() : [];
          });
        }
      } catch (_) {}
    }
  } catch (_) {}
}

const sboxRuntimeSource = compactRuntimeScript('(' + String(sboxRuntimeFn) + ')');

function buildSandboxConfig(fp = {}, bridgeToken = '') {
  const token = String(bridgeToken || fp.bridgeToken || crypto.createHash('sha256').update(JSON.stringify({
    s: fp.seed || '',
    ua: fp.userAgent || '',
    p: fp.platform || '',
  })).digest('hex'));
  const claimedOs = String(fp.os || fp.uaProfile?.os || '');
  const isIos = Boolean(fp.os === 'ios' || fp.platform === 'iPhone' || fp.mobileDevice?.os === 'ios' || (fp.platform && /iphone|ipad|ipod/i.test(fp.platform)));
  const uaMeta = (() => {
    if (isIos) return null;
    const uaProf = fp.uaProfile || (fp.userAgent ? require('../../user-agent').buildUaProfile({ userAgent: fp.userAgent, platform: fp.platform }) : null);
    const meta = uaProf?.metadata || fp.userAgentMetadata || null;
    if (!meta) return null;
    return {
      brands: meta.brands || [],
      fullVersionList: meta.fullVersionList || [],
      uaFullVersion: meta.uaFullVersion || uaProf?.chromeFull || '',
      platform: meta.platform || 'Windows',
      platformVersion: meta.platformVersion || '',
      architecture: meta.architecture ?? 'x86',
      model: meta.model || '',
      mobile: Boolean(meta.mobile),
      bitness: meta.bitness ?? '64',
      wow64: Boolean(meta.wow64),
      formFactors: meta.formFactors || (meta.mobile ? ['Mobile'] : ['Desktop']),
    };
  })();
  return {
    platform: fp.platform,
    vendor: fp.vendor,
    userAgent: fp.userAgent,
    // The document runtime patches navigator.appVersion; a srcdoc frame that
    // only the sandbox layer covers would otherwise answer the host value.
    appVersion: fp.uaProfile?.appVersion || String(fp.userAgent || '').replace(/^Mozilla\//, ''),
    hardwareConcurrency: fp.hardwareConcurrency,
    maxTouchPoints: fp.maxTouchPoints,
    deviceMemory: fp.deviceMemory,
    isMobile: Boolean(fp.mobile),
    isTouch: Boolean(fp.mobile || fp.mobileDevice),
    isIos,
    os: claimedOs,
    languages: fp.languages,
    timezone: fp.timezone,
    screen: fp.screen,
    mediaPrefs: fp.mediaPreferences || null,
    uaData: uaMeta,
    webrtc: fp.webrtc === 'disabled'
      ? { mode: 'disabled' }
      : (fp.webrtc === 'proxy' && fp.webrtcAddress
        ? { mode: 'proxy', address: String(fp.webrtcAddress), localMdns: String(fp.webrtcLocalMdns || '') }
        : null),
    webgpu: !isIos && fp.webgpu && fp.webgpu.mode && fp.webgpu.mode !== 'real'
      ? { mode: fp.webgpu.mode, gpu: fp.webgpu.gpu || null }
      : null,
    connection: !isIos && fp.connection ? normalizeNetworkInformation(fp.connection) : null,
    battery: !isIos && fp.battery && fp.battery.mode && fp.battery.mode !== 'real'
      ? fp.battery : null,
    mediaDevices: fp.mediaDevices && ((fp.mediaDevices.mode && fp.mediaDevices.mode !== 'real') || fp.mediaDevices.blockCapture)
      ? fp.mediaDevices : null,
    speech: fp.speech && (fp.speech.mode === 'blocked' || (fp.speech.mode === 'noise' && Array.isArray(fp.speech.voices)))
      ? fp.speech : null,
    webgl: fp.webgl && (fp.webgl.mode === 'blocked' || fp.webgl.mode === 'noise' || (fp.webgl.metaMode && fp.webgl.metaMode !== 'real'))
      ? { mode: fp.webgl.mode || 'real', metaMode: fp.webgl.metaMode || 'real', vendor: fp.webgl.vendor || '', renderer: fp.webgl.renderer || '', gpu: fp.webgl.gpu || null }
      : null,
    fonts: fp.fonts && ((Array.isArray(fp.fonts.list) && fp.fonts.list.length) || (Array.isArray(fp.fonts.foreign) && fp.fonts.foreign.length))
      ? {
          list: Array.isArray(fp.fonts.list) ? fp.fonts.list : [],
          foreign: Array.isArray(fp.fonts.foreign) ? fp.fonts.foreign : [],
          blocked: deriveFontPlaceholder(fp),
        }
      : null,
    audio: fp.audio && fp.audio.mode === 'noise' && /(win|linux|mac)/i.test(claimedOs)
      ? { os: claimedOs }
      : null,
    bridgeToken: token,
  };
}

function buildSandboxBootstrapInlineCode(fp = {}, bridgeToken = '') {
  const cfg = buildSandboxConfig(fp, bridgeToken);
  return `${sboxRuntimeSource}(${JSON.stringify(cfg).replace(/</g, '\\u003c')});`;
}

function buildSandboxBootstrapScript(fp = {}, options = {}) {
  if (!fp || typeof fp !== 'object') return '';
  const code = buildSandboxBootstrapInlineCode(fp, options.bridgeToken);
  const nonce = typeof options.nonce === 'string' && options.nonce ? options.nonce.replace(/[^A-Za-z0-9+/_=-]/g, '') : '';
  const openTag = nonce ? `<script nonce="${nonce}">` : '<script>';
  return `${openTag}${code}<${'/script>'}`;
}

function insertBootstrapBeforeScripts(html, scriptTag) {
  if (!scriptTag) return html;
  const source = String(html || '');
  if (!source) return scriptTag;
  let pos = 0;
  const len = source.length;
  const skipWsAndComments = () => {
    while (pos < len) {
      const ch = source.charCodeAt(pos);
      if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 12 || ch === 0xfeff) {
        pos++;
        continue;
      }
      if (source.startsWith('<!--', pos)) {
        const endComment = source.indexOf('-->', pos + 4);
        pos = endComment === -1 ? len : endComment + 3;
        continue;
      }
      break;
    }
  };
  skipWsAndComments();
  if (source.slice(pos, pos + 9).toLowerCase() === '<!doctype') {
    const gt = source.indexOf('>', pos + 9);
    if (gt !== -1) {
      pos = gt + 1;
      skipWsAndComments();
    }
  }
  for (const containerTag of ['html', 'head']) {
    const prefix = '<' + containerTag;
    if (source.slice(pos, pos + prefix.length).toLowerCase() === prefix) {
      const nextCode = source.charCodeAt(pos + prefix.length);
      if (nextCode === 62 || nextCode === 32 || nextCode === 9 || nextCode === 10 || nextCode === 13 || nextCode === 12 || nextCode === 47) {
        const gt = source.indexOf('>', pos + prefix.length);
        if (gt !== -1) {
          pos = gt + 1;
          skipWsAndComments();
        }
      }
    }
  }
  return source.slice(0, pos) + scriptTag + source.slice(pos);
}

module.exports = {
  sboxRuntimeFn,
  sboxRuntimeSource,
  buildSandboxConfig,
  buildSandboxBootstrapInlineCode,
  buildSandboxBootstrapScript,
  insertBootstrapBeforeScripts,
};
