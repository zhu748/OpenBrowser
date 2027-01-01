'use strict';

/**
 * Platform font subset loading and the document.fonts metrics script.
 *
 * Extracted verbatim from automation/fingerprint.js: this is the layer that
 * reads assets/font-subsets (per-platform index + font files, base64-cached
 * per process) and turns a platform key into the document-start seeding
 * script that masks document.fonts with persona subsets. Both the document
 * variant (payload inline or hoisted into a shared binding by the caller)
 * and the livePatch behaviour (empty payload → no-op) are preserved.
 */

const fs = require('fs');
const path = require('path');
const { deriveBridgeToken } = require('./font-placeholder');
const { compactRuntimeScript } = require('./fingerprint/compact-runtime-script');
let compactFontMetricsTemplate = null;
const FONT_METRICS_TEMPLATE_RE = /__OB_TPL_(?:BRIDGE_TOKEN|FONT_DATA)__/g;

const FONT_SUBSET_ROOT = path.join(__dirname, '..', 'assets', 'font-subsets');

let fontSubsetIndexCache = null;
const fontSubsetPayloadCache = new Map();

/**
 * Map platform string (e.g. Win32, MacIntel, Linux x86_64, Android)
 * to standard font subset platform key (windows | macos | linux | android).
 * Returns null if unrecognized or unsupported.
 */
function mapPlatformToSubsetKey(platform) {
  if (typeof platform !== 'string') return null;
  const p = platform.trim();
  if (!p) return null;
  if (/^win/i.test(p)) return 'windows';
  if (/^mac/i.test(p) || /darwin/i.test(p) || /iphone|ipad|ipod|ios/i.test(p)) return 'macos';
  if (/android/i.test(p)) return 'android';
  if (/^linux/i.test(p)) {
    if (/arm|aarch/i.test(p)) return 'android';
    return 'linux';
  }
  return null;
}

/**
 * Load and cache platform font subset definitions and base64 payloads.
 * Only reads index.json on first invocation and lazily reads font files per platform.
 */
function loadFontSubsetPayload(platformKey) {
  const normalizedKey = mapPlatformToSubsetKey(platformKey) || (['windows', 'macos', 'linux', 'android'].includes(platformKey) ? platformKey : null);
  if (!normalizedKey) return [];
  if (fontSubsetPayloadCache.has(normalizedKey)) {
    return fontSubsetPayloadCache.get(normalizedKey);
  }

  if (!fontSubsetIndexCache) {
    const indexPath = path.join(FONT_SUBSET_ROOT, 'index.json');
    if (!fs.existsSync(indexPath)) {
      return [];
    }
    try {
      fontSubsetIndexCache = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    } catch (_) {
      return [];
    }
  }

  const platformData = fontSubsetIndexCache?.platforms?.[normalizedKey];
  if (!platformData || typeof platformData !== 'object') {
    return [];
  }

  const payload = [];
  for (const [family, entry] of Object.entries(platformData)) {
    if (!entry?.file || entry.emptySubset) continue;
    const fontFilePath = path.join(FONT_SUBSET_ROOT, normalizedKey, entry.file);
    if (!fs.existsSync(fontFilePath)) continue;
    try {
      const buf = fs.readFileSync(fontFilePath);
      payload.push({
        family,
        format: entry.file.endsWith('.woff2') ? 'font/woff2' : 'font/ttf',
        base64: buf.toString('base64'),
      });
    } catch (_) {}
  }

  fontSubsetPayloadCache.set(normalizedKey, payload);
  return payload;
}

/**
 * Generate document-start IIFE to inject authentic platform font subsets
 * into document.fonts via FontFace, with filtered proxy masking on Document.prototype.fonts.
 */
function buildFontMetricsScript(platformKey, options = {}) {
  const bridgeToken = String(options.bridgeToken || deriveBridgeToken({ platformKey, options }));
  if (options && options.disabled) {
    return '';
  }

  const resolvedPlatform = mapPlatformToSubsetKey(platformKey) || (['windows', 'macos', 'linux', 'android'].includes(platformKey) ? platformKey : null);
  if (!resolvedPlatform) {
    return '';
  }

  // The same platform font payload is consumed twice per document (document.fonts seeding here
  // and the dynamic @font-face local() gate). buildInjectionScript hoists it into one shared
  // binding instead of serialising ~3 MB of base64 twice.
  const payload = Array.isArray(options.payload) ? options.payload : loadFontSubsetPayload(resolvedPlatform);
  if (!payload || !payload.length) {
    return '';
  }
  const payloadExpression = options.payloadVar ? String(options.payloadVar) : JSON.stringify(payload);

  const replacements = {
    __OB_TPL_BRIDGE_TOKEN__: JSON.stringify(bridgeToken),
    __OB_TPL_FONT_DATA__: payloadExpression,
  };
  if (!compactFontMetricsTemplate) {
    compactFontMetricsTemplate = compactRuntimeScript(`(() => {
  try {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const BRIDGE_TOKEN = __OB_TPL_BRIDGE_TOKEN__;
    const inspectBridge = (fn) => {
      try {
        const result = Function.prototype.toString.call(fn, BRIDGE_TOKEN);
        return result && typeof result === 'object' && result.bridge === true ? result : null;
      } catch (_) { return null; }
    };
    const origFontsDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'fonts');
    if (!origFontsDesc || typeof origFontsDesc.get !== 'function') return;
    // The feature's own getter is the idempotence probe. It keeps bookkeeping in closures
    // and adds no window/globalThis/Symbol property that a page can enumerate.
    if (inspectBridge(origFontsDesc.get)) return;
    if (typeof FontFace !== 'function' || !document || !document.fonts) return;

    const fontData = __OB_TPL_FONT_DATA__;
    if (!fontData || !fontData.length) return;

    const internalFaces = new WeakSet();
    const shieldedFontsMap = new WeakMap();
    const proxyToRealFonts = new WeakMap();
    const boundMethodCache = new Map();
    const nativeMap = new WeakMap();
    const origToString = Function.prototype.toString;

    if (origFontsDesc && typeof origFontsDesc.get === 'function') {
      const origFontsGet = origFontsDesc.get;

      const wrapProxy = (fn, name, length, nativeStr) => {
        if (typeof fn !== 'function') return fn;
        try { Object.defineProperty(fn, 'name', { value: name, configurable: true }); } catch (_) {}
        try { Object.defineProperty(fn, 'length', { value: length, configurable: true }); } catch (_) {}
        const p = new Proxy(fn, {});
        try { nativeMap.set(p, nativeStr); } catch (_) {}
        try { nativeMap.set(fn, nativeStr); } catch (_) {}
        return p;
      };

      const createShieldedProxy = (realFonts) => {
        const wrapIterator = (rawIterator, isEntries) => {
          let cachedNext = null;
          let cachedIter = null;
          return new Proxy(rawIterator, {
            get(iterTarget, iterProp, iterReceiver) {
              if (iterProp === 'next') {
                if (!cachedNext) {
                  const rawNext = function next() {
                    while (true) {
                      const res = iterTarget.next();
                      if (res.done) return res;
                      const face = isEntries ? res.value[0] : res.value;
                      if (internalFaces.has(face)) continue;
                      return res;
                    }
                  };
                  cachedNext = wrapProxy(rawNext, 'next', 0, 'function next() { [native code] }');
                }
                return cachedNext;
              }
              if (iterProp === Symbol.iterator) {
                if (!cachedIter) {
                  cachedIter = wrapProxy(function () { return iterReceiver; }, '[Symbol.iterator]', 0, 'function [Symbol.iterator]() { [native code] }');
                }
                return cachedIter;
              }
              if (iterProp === 'constructor') {
                return iterTarget.constructor;
              }
              const val = Reflect.get(iterTarget, iterProp, iterReceiver);
              return typeof val === 'function' ? val.bind(iterTarget) : val;
            }
          });
        };

        const getOrCreateMethod = (name, factory, length = 0) => {
          let fn = boundMethodCache.get(name);
          if (!fn) {
            fn = wrapProxy(factory(), name, length, 'function ' + name + '() { [native code] }');
            boundMethodCache.set(name, fn);
          }
          return fn;
        };

        const shieldedProxy = new Proxy(realFonts, {
          getOwnPropertyDescriptor(target, prop) {
            return Reflect.getOwnPropertyDescriptor(target, prop);
          },
          has(target, prop) {
            return Reflect.has(target, prop);
          },
          get(target, prop, receiver) {
            if (prop === 'size') {
              let count = 0;
              for (const face of target) {
                if (!internalFaces.has(face)) count++;
              }
              return count;
            }
            if (prop === 'has') {
              const targetHas = target.has;
              return getOrCreateMethod('has', () => function has(face) {
                const real = proxyToRealFonts.get(this);
                if (!real) return targetHas.apply(this, arguments);
                if (internalFaces.has(face)) return false;
                return targetHas.call(real, face);
              }, 1);
            }
            if (prop === 'entries') {
              const targetEntries = target.entries;
              return getOrCreateMethod('entries', () => function entries() {
                const real = proxyToRealFonts.get(this);
                if (!real) return targetEntries.apply(this, arguments);
                return wrapIterator(real.entries(), true);
              }, 0);
            }
            if (prop === 'keys') {
              const targetKeys = target.keys;
              return getOrCreateMethod('keys', () => function keys() {
                const real = proxyToRealFonts.get(this);
                if (!real) return targetKeys.apply(this, arguments);
                return wrapIterator(real.keys(), false);
              }, 0);
            }
            if (prop === 'values' || prop === Symbol.iterator) {
              const targetValues = target.values;
              return getOrCreateMethod('values', () => function values() {
                const real = proxyToRealFonts.get(this);
                if (!real) return targetValues.apply(this, arguments);
                return wrapIterator(real.values(), false);
              }, 0);
            }
            if (prop === 'forEach') {
              const targetForEach = target.forEach;
              return getOrCreateMethod('forEach', () => function forEach(callback, thisArg) {
                const real = proxyToRealFonts.get(this);
                if (!real) return targetForEach.apply(this, arguments);
                if (typeof callback !== 'function') return targetForEach.apply(real, arguments);
                for (const face of real) {
                  if (!internalFaces.has(face)) {
                    callback.call(thisArg, face, face, this);
                  }
                }
              }, 1);
            }
            if (prop === 'check') {
              let bound = boundMethodCache.get('check');
              if (!bound) {
                const targetCheck = target.check;
                bound = wrapProxy(function check(font, text) {
                  const real = proxyToRealFonts.get(this);
                  return targetCheck.apply(real || this, arguments);
                }, 'check', targetCheck ? targetCheck.length : 1, 'function check() { [native code] }');
                boundMethodCache.set('check', bound);
              }
              return bound;
            }
            if (prop === 'load') {
              let bound = boundMethodCache.get('load');
              if (!bound) {
                const targetLoad = target.load;
                bound = wrapProxy(function load(font, text) {
                  const real = proxyToRealFonts.get(this);
                  let pending;
                  try { pending = targetLoad.apply(real || this, arguments); } catch (error) { return Promise.reject(error); }
                  return Promise.resolve(pending).then((faces) => {
                    if (!Array.isArray(faces)) return faces;
                    return faces.filter((face) => !internalFaces.has(face));
                  });
                }, 'load', targetLoad ? targetLoad.length : 1, 'function load() { [native code] }');
                boundMethodCache.set('load', bound);
              }
              return bound;
            }
            if (prop === 'delete') {
              let bound = boundMethodCache.get('delete');
              if (!bound) {
                const targetDelete = target.delete;
                bound = wrapProxy(function delete_(face) {
                  const real = proxyToRealFonts.get(this);
                  if (!real) return targetDelete.apply(this, arguments);
                  if (internalFaces.has(face)) return false;
                  return targetDelete.call(real, face);
                }, 'delete', targetDelete ? targetDelete.length : 1, 'function delete() { [native code] }');
                boundMethodCache.set('delete', bound);
              }
              return bound;
            }
            if (prop === 'clear') {
              let bound = boundMethodCache.get('clear');
              if (!bound) {
                const targetClear = target.clear;
                bound = wrapProxy(function clear() {
                  const real = proxyToRealFonts.get(this);
                  if (!real) return targetClear.apply(this, arguments);
                  for (const face of Array.from(real)) {
                    if (!internalFaces.has(face)) real.delete(face);
                  }
                }, 'clear', targetClear ? targetClear.length : 0, 'function clear() { [native code] }');
                boundMethodCache.set('clear', bound);
              }
              return bound;
            }
            const val = Reflect.get(target, prop, target);
            if (typeof val === 'function') {
              let bound = boundMethodCache.get(val);
              if (!bound) {
                bound = wrapProxy(function () {
                  const real = proxyToRealFonts.get(this);
                  const ret = val.apply(real || this, arguments);
                  return (ret === real && real) ? this : ret;
                }, val.name, val.length, 'function ' + val.name + '() { [native code] }');
                boundMethodCache.set(val, bound);
              }
              return bound;
            }
            return val;
          }
        });
        proxyToRealFonts.set(shieldedProxy, realFonts);
        return shieldedProxy;
      };

      let innerFontsGet;
      const fontsHolder = {
        get fonts() {
          try {
            const realFonts = origFontsGet.call(this);
            let shielded = shieldedFontsMap.get(this);
            if (!shielded) {
              shielded = createShieldedProxy(realFonts);
              shieldedFontsMap.set(this, shielded);
            }
            return shielded;
          } catch (err) {
            if (err && typeof Error.captureStackTrace === 'function') {
              try { Error.captureStackTrace(err, innerFontsGet); } catch (_) {}
            }
            throw err;
          }
        }
      };
      innerFontsGet = Object.getOwnPropertyDescriptor(fontsHolder, 'fonts').get;
      const patchedFontsGet = wrapProxy(innerFontsGet, 'get fonts', 0, 'function get fonts() { [native code] }');

      // Page frameworks (core-js and friends) replace Function.prototype.toString themselves. If
      // our wrapper falls back to whatever implementation is installed and that implementation
      // calls back into ours, the pair recurses with no exit and pins a core for as long as the
      // tab lives. The depth guard answers a re-entrant call from the bridge cache only, so the
      // cycle terminates at the second hop instead of spinning.
      let toStringReentryDepth = 0;
      let innerToString;
      const toStrHolder = {
        toString(...args) {
          const secret = args[0];
          if (toStringReentryDepth > 0) {
            if (nativeMap.has(this)) {
              if (secret === BRIDGE_TOKEN) return { bridge: true, token: BRIDGE_TOKEN, nativeText: nativeMap.get(this) };
              return nativeMap.get(this);
            }
            return 'function ' + (this && typeof this.name === 'string' ? this.name : 'toString') + '() { [native code] }';
          }
          toStringReentryDepth += 1;
          try {
            if (secret === BRIDGE_TOKEN) {
              if ((args[1] === 'documentInstalled' || args[1] === 'sharedWorkers' || args[1] === 'registerPeer')) return origToString.call(this, ...args);
              if (args[1] === 'resolveNative') {
                if (nativeMap.has(this)) return { bridge: true, token: BRIDGE_TOKEN, nativeText: nativeMap.get(this) };
                try {
                  const inherited = origToString.call(this, ...args);
                  if (inherited && typeof inherited === 'object' && inherited.bridge === true) return inherited;
                } catch (_) {}
                return null;
              }
              if (nativeMap.has(this)) return { bridge: true, token: BRIDGE_TOKEN, nativeText: nativeMap.get(this) };
              try {
                const inherited = origToString.call(this, secret);
                if (inherited && typeof inherited === 'object' && inherited.bridge === true) return inherited;
              } catch (_) {}
            }
            if (nativeMap.has(this)) return nativeMap.get(this);
            try {
              return origToString.call(this, ...args);
            } catch (err) {
              if (err && typeof Error.captureStackTrace === 'function') {
                try { Error.captureStackTrace(err, innerToString); } catch (_) {}
              }
              throw err;
            }
          } finally {
            toStringReentryDepth -= 1;
          }
        }
      };
      innerToString = toStrHolder.toString;
      const customToString = wrapProxy(innerToString, 'toString', 0, 'function toString() { [native code] }');
      try {
        Object.defineProperty(Function.prototype, 'toString', {
          configurable: true,
          writable: true,
          value: customToString,
        });
      } catch (_) {}

      Object.defineProperty(Document.prototype, 'fonts', {
        configurable: true,
        enumerable: origFontsDesc.enumerable,
        get: patchedFontsGet,
        set: undefined,
      });
    }

    // These subsets already ship with the runtime. Passing their bytes directly
    // avoids sending the full data URL twice over CDP for every font in every
    // short-lived frame. Page-provided URLs still use the native fetch path.
    const fontBuffer = (base64) => {
      if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(base64).buffer;
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let j = 0; j < binary.length; j++) bytes[j] = binary.charCodeAt(j);
      return bytes.buffer;
    };
    for (let i = 0; i < fontData.length; i++) {
      try {
        const item = fontData[i];
        const face = new FontFace(item.family, fontBuffer(item.base64));
        internalFaces.add(face);
        document.fonts.add(face);
        face.load().catch(() => {});
      } catch (_) {}
    }
  } catch (_) {}
})();`);
  }
  return compactFontMetricsTemplate.replace(FONT_METRICS_TEMPLATE_RE, (key) => replacements[key]);
}


module.exports = {
  FONT_SUBSET_ROOT,
  mapPlatformToSubsetKey,
  loadFontSubsetPayload,
  buildFontMetricsScript,
};
