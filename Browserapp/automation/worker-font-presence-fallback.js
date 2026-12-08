'use strict';

const { canonicalBridgeToken } = require('./fingerprint/shared');

/**
 * Worker font presence fallback script builder.
 *
 * Dedicated workers expose FontFace and can be probed using plain local() sources.
 * In cross-platform personas (such as a Windows persona running on a macOS host),
 * the underlying host font store answers queries directly, resolving host fonts and
 * rejecting persona fonts. This fallback intercepts plain local() FontFace constructions
 * in DedicatedWorkerGlobalScope, resolving persona fonts and rejecting foreign fonts with
 * DOMException('A network error occurred.', 'NetworkError'), while preserving native
 * pass-through for url(), data:, binary buffer, and mixed candidate sources.
 */

function buildWorkerFontPresenceSource(fp) {
  const list = fp && fp.fonts && Array.isArray(fp.fonts.list) ? fp.fonts.list : null;
  if (!list || !list.length) {
    return '';
  }

  const personaFonts = list.map((name) => String(name));
  const bridgeToken = String(fp.bridgeToken || canonicalBridgeToken(fp));

  return `(() => {
  'use strict';
  try {
    const globalObj = typeof globalThis !== 'undefined' ? globalThis : (typeof self !== 'undefined' ? self : this);
    if (!globalObj) return;
    const BRIDGE_TOKEN = ${JSON.stringify(bridgeToken)};
    const inspectBridge = (fn) => {
      try {
        const result = Function.prototype.toString.call(fn, BRIDGE_TOKEN);
        return result && typeof result === 'object' && result.bridge === true ? result : null;
      } catch (_) { return null; }
    };
    const NativeFontFace = globalObj.FontFace;
    if (inspectBridge(NativeFontFace) || inspectBridge(NativeFontFace?.prototype?.load)) return;
    if (typeof NativeFontFace !== 'function' || typeof NativeFontFace.prototype !== 'object') {
      return;
    }

    const ownFamilies = new Set(${JSON.stringify(personaFonts.map((name) => name.toLowerCase()))});
    const localOnlyFamily = new WeakMap();
    const forcedStatus = new WeakMap();
    const settledLocal = new WeakMap();

    const nativeSource = new WeakMap();
    const originalToString = Function.prototype.toString;

    const nativeLike = (wrapper, original, nameOverride, lengthOverride, isConstructor = false) => {
      if (typeof wrapper !== 'function') return wrapper;
      const fnName = nameOverride !== undefined ? nameOverride : (original ? original.name : (wrapper.name || ''));
      const fnLength = lengthOverride !== undefined ? lengthOverride : (original ? original.length : wrapper.length);
      let clean;
      if (isConstructor) {
        try { Object.defineProperty(wrapper, 'name', { configurable: true, value: fnName }); } catch (_) {}
        try { Object.defineProperty(wrapper, 'length', { configurable: true, value: fnLength }); } catch (_) {}
        clean = new Proxy(wrapper, {});
      } else {
        let innerClean;
        const holder = {
          [fnName](...args) {
            try {
              return wrapper.apply(this, args);
            } catch (err) {
              if (err && typeof Error.captureStackTrace === 'function') {
                try { Error.captureStackTrace(err, innerClean); } catch (_) {}
              }
              throw err;
            }
          },
        };
        innerClean = holder[fnName];
        try { Object.defineProperty(innerClean, 'length', { configurable: true, value: fnLength }); } catch (_) {}
        clean = new Proxy(innerClean, {});
      }
      let nativeStr;
      if (typeof original === 'function') {
        const origStr = nativeSource.get(original) || originalToString.call(original);
        nativeStr = (origStr && origStr.includes('[native code]'))
          ? origStr
          : ('function ' + fnName + '() { [native code] }');
      } else {
        nativeStr = 'function ' + fnName + '() { [native code] }';
      }
      try { nativeSource.set(clean, nativeStr); } catch (_) {}
      try { nativeSource.set(wrapper, nativeStr); } catch (_) {}
      return clean;
    };

    try {
      if (!nativeSource.has(Function.prototype.toString)) {
        let innerToString;
        const holder = {
          toString(...args) {
            const secret = args[0];
            if (secret === BRIDGE_TOKEN) {
              if ((args[1] === 'documentInstalled' || args[1] === 'sharedWorkers') || args[1] === 'workerInstalled') return originalToString.call(this, ...args);
              if (nativeSource.has(this) && !args[1]) return { bridge: true, token: BRIDGE_TOKEN, nativeText: nativeSource.get(this) };
              try {
                const inherited = originalToString.call(this, ...args);
                if (inherited && typeof inherited === 'object' && inherited.bridge === true) return inherited;
                if (args[1] !== undefined) return inherited;
              } catch (_) {}
              if (nativeSource.has(this)) return { bridge: true, token: BRIDGE_TOKEN, nativeText: nativeSource.get(this) };
            }
            if (typeof secret === 'string' && secret.length === 64 && secret !== BRIDGE_TOKEN) {
              try {
                const inherited = originalToString.call(this, ...args);
                if (inherited && inherited.bridge === true && inherited.token === secret) return inherited;
                if (typeof inherited === 'string') return nativeSource.get(this) || inherited;
              } catch (_) {}
            }
            if (nativeSource.has(this)) return nativeSource.get(this);
            try {
              return originalToString.call(this, ...args);
            } catch (err) {
              if (err && typeof Error.captureStackTrace === 'function') {
                try { Error.captureStackTrace(err, innerToString); } catch (_) {}
              }
              throw err;
            }
          },
        };
        innerToString = holder.toString;
        try { Object.defineProperty(innerToString, 'name', { configurable: true, value: 'toString' }); } catch (_) {}
        try { Object.defineProperty(innerToString, 'length', { configurable: true, value: 0 }); } catch (_) {}
        const patchedToString = new Proxy(innerToString, {});
        nativeSource.set(patchedToString, 'function toString() { [native code] }');
        try {
          Object.defineProperty(Function.prototype, 'toString', {
            configurable: true,
            writable: true,
            value: patchedToString,
          });
        } catch (_) {}
      }
    } catch (_) {}

    const isPlainLocalSource = (source) => {
      const text = String(source === undefined || source === null ? '' : source).trim();
      return /^local\\s*\\(\\s*(?:"[^"]*"|'[^']*'|[^)'"]*)\\s*\\)$/i.test(text);
    };

    const missingFontError = () => {
      try {
        return new DOMException('A network error occurred.', 'NetworkError');
      } catch (_) {
        const fallback = new Error('A network error occurred.');
        fallback.name = 'NetworkError';
        return fallback;
      }
    };

    const rejectedFor = (face) => {
      let promise = settledLocal.get(face);
      if (!promise) {
        promise = Promise.reject(missingFontError());
        try { promise.catch(() => {}); } catch (_) {}
        settledLocal.set(face, promise);
      }
      return promise;
    };

    const resolvedFor = (face) => {
      let promise = settledLocal.get(face);
      if (!promise) {
        promise = Promise.resolve(face);
        settledLocal.set(face, promise);
      }
      return promise;
    };

    const parseLocalSourceFamily = (source) => {
      const text = String(source === undefined || source === null ? '' : source).trim();
      const match = text.match(/^local\\s*\\(\\s*(?:"([^"]*)"|'([^']*)'|([^)'"]*))\\s*\\)$/i);
      if (!match) return null;
      return String(match[1] ?? match[2] ?? match[3] ?? '').trim();
    };
    const nativeCtor = function FontFace(family, source, descriptors) {
      if (!new.target) {
        throw new TypeError("Failed to construct 'FontFace': Please use the 'new' operator, this DOM object cannot be initialized without it.");
      }
      const face = Reflect.construct(NativeFontFace, [family, source, descriptors], new.target);
      try {
        const localTarget = parseLocalSourceFamily(source);
        if (localTarget !== null) {
          localOnlyFamily.set(face, localTarget);
        }
      } catch (_) {}
      return face;
    };

    const cleanCtor = nativeLike(nativeCtor, NativeFontFace, 'FontFace', 2, true);
    try {
      Object.defineProperty(cleanCtor, 'prototype', {
        value: NativeFontFace.prototype,
        writable: false,
        enumerable: false,
        configurable: false,
      });
    } catch (_) {}
    try {
      Object.defineProperty(NativeFontFace.prototype, 'constructor', {
        value: cleanCtor,
        writable: true,
        enumerable: false,
        configurable: true,
      });
    } catch (_) {}
    Object.defineProperty(globalObj, 'FontFace', {
      configurable: true,
      enumerable: false,
      writable: true,
      value: cleanCtor,
    });

    const cleanRejectedPromise = (promise) => {
      if (!promise || typeof promise.then !== 'function') return promise;
      const nl = String.fromCharCode(10);
      const callFrames = (new Error().stack || '').split(nl);
      const outerFrame = callFrames[2] || callFrames[1] || '';
      const bridgeFrame = callFrames[3] || '';
      return promise.then(undefined, (err) => {
        if (err && typeof err.stack === 'string') {
          const lines = err.stack.split(nl);
          const cutIdx = (bridgeFrame && lines.indexOf(bridgeFrame, 1) !== -1)
            ? lines.indexOf(bridgeFrame, 1)
            : (outerFrame ? lines.indexOf(outerFrame, 1) : -1);
          if (cutIdx !== -1) {
            try { err.stack = [lines[0], ...lines.slice(cutIdx + 1)].join(nl); } catch (_) {}
          }
        }
        throw err;
      });
    };

    const nativeLoad = NativeFontFace.prototype.load;
    if (typeof nativeLoad === 'function') {
      const replacedLoad = nativeLike(function load() {
        const family = localOnlyFamily.get(this);
        if (family === undefined) return cleanRejectedPromise(nativeLoad.apply(this, arguments));
        if (ownFamilies.has(family.toLowerCase())) {
          forcedStatus.set(this, 'loaded');
          return resolvedFor(this);
        }
        forcedStatus.set(this, 'error');
        return rejectedFor(this);
      }, nativeLoad, 'load', 0, false);
      Object.defineProperty(NativeFontFace.prototype, 'load', {
        configurable: true,
        enumerable: true,
        writable: true,
        value: replacedLoad,
      });
    }

    const nativeLoadedDesc = Object.getOwnPropertyDescriptor(NativeFontFace.prototype, 'loaded');
    if (nativeLoadedDesc && typeof nativeLoadedDesc.get === 'function') {
      const nativeLoadedGet = nativeLoadedDesc.get;
      const replacedLoadedGet = nativeLike(function () {
        const family = localOnlyFamily.get(this);
        if (family === undefined) return nativeLoadedGet.call(this);
        const forced = forcedStatus.get(this);
        if (forced === 'loaded') return resolvedFor(this);
        if (forced === 'error') return rejectedFor(this);
        return nativeLoadedGet.call(this);
      }, nativeLoadedGet, 'get loaded', 0, false);
      Object.defineProperty(NativeFontFace.prototype, 'loaded', {
        configurable: true,
        enumerable: nativeLoadedDesc.enumerable,
        get: replacedLoadedGet,
        set: nativeLoadedDesc.set,
      });
    }

    const nativeStatusDesc = Object.getOwnPropertyDescriptor(NativeFontFace.prototype, 'status');
    if (nativeStatusDesc && typeof nativeStatusDesc.get === 'function') {
      const nativeStatusGet = nativeStatusDesc.get;
      const replacedStatusGet = nativeLike(function () {
        const forced = forcedStatus.get(this);
        if (forced !== undefined) return forced;
        return nativeStatusGet.call(this);
      }, nativeStatusGet, 'get status', 0, false);
      Object.defineProperty(NativeFontFace.prototype, 'status', {
        configurable: true,
        enumerable: nativeStatusDesc.enumerable,
        get: replacedStatusGet,
        set: nativeStatusDesc.set,
      });
    }

    const NativeFontFaceSet = globalObj.FontFaceSet;
    const fontSetProto = (NativeFontFaceSet && NativeFontFaceSet.prototype) ||
      (globalObj.fonts && Object.getPrototypeOf(globalObj.fonts));
    if (fontSetProto) {
      const origCheck = fontSetProto.check;
      if (typeof origCheck === 'function') {
        const cleanCheck = nativeLike(function check(font, text) {
          try {
            const css = String(font || '');
            const match = css.match(/(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9][A-Za-z0-9 _-]*))\s*$/);
            const family = match ? String(match[1] || match[2] || match[3] || '').trim().toLowerCase() : '';
            const generic = new Set(['serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui', 'ui-serif', 'ui-sans-serif', 'ui-monospace']);
            if (family && !generic.has(family) && !ownFamilies.has(family)) {
              let authorFace = false;
              for (const face of this) {
                if (String(face.family || '').trim().toLowerCase() === family) { authorFace = true; break; }
              }
              if (!authorFace) return false;
            }
          } catch (_) {}
          return origCheck.apply(this, arguments);
        }, origCheck, 'check', 1, false);
        try {
          Object.defineProperty(fontSetProto, 'check', {
            configurable: true,
            enumerable: true,
            writable: true,
            value: cleanCheck,
          });
        } catch (_) {}
      }

      const origLoad = fontSetProto.load;
      if (typeof origLoad === 'function') {
        const cleanLoad = nativeLike(function load(font, text) {
          try {
            const css = String(font || '');
            const match = css.match(/(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9][A-Za-z0-9 _-]*))\s*$/);
            const family = match ? String(match[1] || match[2] || match[3] || '').trim().toLowerCase() : '';
            const generic = new Set(['serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui', 'ui-serif', 'ui-sans-serif', 'ui-monospace']);
            if (family && !generic.has(family) && !ownFamilies.has(family)) {
              let authorFace = false;
              for (const face of this) {
                if (String(face.family || '').trim().toLowerCase() === family) { authorFace = true; break; }
              }
              if (!authorFace) return Promise.resolve([]);
            }
          } catch (_) {}
          return cleanRejectedPromise(origLoad.apply(this, arguments));
        }, origLoad, 'load', 1, false);
        try {
          Object.defineProperty(fontSetProto, 'load', {
            configurable: true,
            enumerable: true,
            writable: true,
            value: cleanLoad,
          });
        } catch (_) {}
      }
    }
  } catch (_) {}
})();`;
}

module.exports = {
  buildWorkerFontPresenceSource,
};
