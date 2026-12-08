'use strict';

const { compactRuntimeScript } = require('../compact-runtime-script');
const stabilityRuntime = compactRuntimeScript(require('../noise-policy').runtimeSource);
const canvasNoiseRuntime = compactRuntimeScript(require('./canvas-noise').runtimeSource);
const bootstrapPreamble = compactRuntimeScript(`  const nativeTypeError = TypeError;
  const applyNative = Reflect.apply;
  const nativeNavigator = typeof navigator !== 'undefined' ? navigator : null;
  const nativeScreen = typeof screen !== 'undefined' ? screen : null;
  const nativeNavBrand = nativeNavigator && Object.getOwnPropertyDescriptor(Object.getPrototypeOf(nativeNavigator), 'hardwareConcurrency')?.get;
  const nativeScreenBrand = nativeScreen && Object.getOwnPropertyDescriptor(Object.getPrototypeOf(nativeScreen), 'width')?.get;
  // Phone identity flag, shared by the window metrics and the navigator patch below.
  const MOBILE = Boolean(CFG.mobile);

  const seedNum = parseInt(String(CFG.seed || '1').slice(0, 8), 16) || 1;
  const noise = (n) => {
    let x = Math.sin((n + 1) * seedNum) * 10000;
    return x - Math.floor(x);
  };`);
const bootstrapTail = compactRuntimeScript(`  const nativeSource = new WeakMap();
  let documentInstallationComplete = false;
  let sharedWorkerRegistry;
  const subWindowSyncHooks = [];
  // R-3: the runtime swallows ~290 silent catches; when a persona surface
  // silently stops applying nobody can tell which fragment dropped it. With
  // CFG.telemetry on (a debugging build), fragment catches report once per
  // unique (fragment, key) through this hook; default builds keep the
  // silent behavior. The bridgeToken keys the report so the host can
  // attribute it to a profile configuration.
  const telemetrySeen = new Set();
  const __obReportError = (fragment, key, error) => {
    if (!CFG.telemetry) return;
    try {
      const dedupe = fragment + ':' + key;
      if (telemetrySeen.has(dedupe)) return;
      telemetrySeen.add(dedupe);
      // Neutral tag: the injected payload must not carry product-identifying
      // strings (see the injected-payload scan in isolation-fingerprint-
      // selftest).
      console.debug('[fp-telemetry]', fragment, key, String((error && error.message) || error), BRIDGE_TOKEN.slice(0, 8));
    } catch (_) {}
  };
  // Assigned by the font-shield block below when a profile declares foreign families. The
  // clientRects patch wraps its measurement in this scope so both layers live in ONE bridge
  // wrapper: two independent nativeLike wrappers would make replaceMethod treat the second
  // one as an existing bridge and silently skip it.
  let sanitizeElementFontScope = (element, callback) => callback();
  let sanitizeCanvasFontShorthand = (font) => font;
  const inspectBridge = (fn) => {
    try {
      if (typeof fn !== 'function') return null;
      // A same-origin iframe has its own Function.prototype and its own private WeakMap.
      // Calling fn.toString first enters that Realm's bridge; the current Realm is only a fallback.
      const ownToString = fn.toString;
      if (typeof ownToString === 'function') {
        const result = ownToString.call(fn, BRIDGE_TOKEN);
        if (result && typeof result === 'object' && result.bridge === true) return result;
      }
      const fallback = Function.prototype.toString.call(fn, BRIDGE_TOKEN);
      return fallback && typeof fallback === 'object' && fallback.bridge === true ? fallback : null;
    } catch (_) { return null; }
  };
  // The token is derived from the exact fingerprint configuration. Same-source document-start and
  // Runtime.evaluate passes return here before they can add a second noise layer; a changed
  // configuration has a different token and continues without writing a public marker.
  const bridgeCheck = inspectBridge(Function.prototype.toString); if (bridgeCheck && bridgeCheck.token === BRIDGE_TOKEN) return;
  const cleanStack = (err, fnName) => {
    try {
      if (err && typeof err.stack === 'string') {
        const lines = err.stack.split(String.fromCharCode(10));
        const header = lines[0];
        const filtered = lines.slice(1).filter((l) => {
          if (fnName && l.includes(fnName)) return false;
          if (l.includes('<anonymous>') && (l.includes('getImageData') || l.includes('replaceMethod') || l.includes('nativeLike') || l.includes('safeWrapper'))) return false;
          return true;
        });
        err.stack = [header, ...filtered].join(String.fromCharCode(10));
      }
    } catch (_) {}
    return err;
  };
  const nativeLike = (wrapper, original, nameOverride, lengthOverride, isConstructor = false) => {
    if (typeof wrapper !== "function") return wrapper;
    const fnName = nameOverride !== undefined ? nameOverride : (original ? original.name : (wrapper.name || ""));
    const fnLength = lengthOverride !== undefined ? lengthOverride : (original ? original.length : wrapper.length);
    let clean;
    if (isConstructor) {
      try { Object.defineProperty(wrapper, "name", { configurable: true, value: fnName }); } catch (_) {}
      try { Object.defineProperty(wrapper, "length", { configurable: true, value: fnLength }); } catch (_) {}
      clean = new Proxy(wrapper, {});
    } else {
      let innerClean;
      const holder = {
        [fnName](...args) {
          try {
            const ret = wrapper.apply(this, args);
            if (ret && typeof ret.then === "function") {
              let marker = null;
              if (typeof Error.captureStackTrace === "function") {
                try {
                  marker = {};
                  Error.captureStackTrace(marker, innerClean);
                } catch (_) { marker = null; }
              }
              return ret.then(undefined, (err) => {
                try {
                  if (typeof Error.prepareStackTrace !== "function" && err && typeof err.stack === "string" && marker && typeof marker.stack === "string") {
                    const nl = String.fromCharCode(10);
                    const lines = err.stack.split(nl);
                    const mLines = marker.stack.split(nl);
                    const callerTop = mLines[1] || "";
                    const cutIdx = callerTop ? lines.indexOf(callerTop, 1) : -1;
                    if (cutIdx > 1) {
                      err.stack = [lines[0], ...lines.slice(cutIdx)].join(nl);
                    }
                  }
                } catch (_) {}
                throw err;
              });
            }
            return ret;
          } catch (err) {
            stripStackFrame(err, innerClean, fnName);
            throw cleanStack(err, fnName);
          }
        }
      };
      innerClean = holder[fnName];
      try { Object.defineProperty(innerClean, "length", { configurable: true, value: fnLength }); } catch (_) {}
      clean = new Proxy(innerClean, {});
    }
    let nativeStr;
    if (typeof original === "function") {
      const origStr = nativeSource.get(original) || originalToString.call(original);
      nativeStr = (origStr && origStr.includes("[native code]"))
        ? origStr
        : ("function " + fnName + "() { [native code] }");
    } else {
      nativeStr = "function " + fnName + "() { [native code] }";
    }
    try { nativeSource.set(clean, nativeStr); } catch (_) {}
    try { nativeSource.set(wrapper, nativeStr); } catch (_) {}
    return clean;
  };
  const stripStackFrame = (err, fn, frameName) => {
    if (!err) return err;
    let captured = false;
    if (typeof Error.captureStackTrace === "function" && typeof fn === "function") {
      try {
        Error.captureStackTrace(err, fn);
        captured = true;
      } catch (_) {}
    }
    if (typeof err.stack === "string") {
      const nl = String.fromCharCode(10);
      const lines = err.stack.split(nl);
      const baseName = (frameName && frameName.indexOf("get ") === 0) ? frameName.slice(4) : "";
      if (!captured && lines.length > 1 && lines[1] && ((frameName && lines[1].indexOf(frameName) !== -1) || (baseName && lines[1].indexOf(baseName) !== -1))) {
        lines.splice(1, 1);
        try { err.stack = lines.join(nl); } catch (_) {}
      }
    }
    return err;
  };
  // Let native internal-slot checks validate genuine foreign instances. Object
  // identity is the fallback only when the host lacks a brand accessor.
  const crossRealmApproved = new WeakSet();
  const isPlatformObject = (receiver, localInstance, brand) => {
    if (!receiver) return false;
    if (typeof brand === 'function') {
      try { applyNative(brand, receiver, []);return true; } catch (_) { return false; }
    }
    if (receiver === localInstance) return true;
    return crossRealmApproved.has(receiver);
  };
  const makeNativeGetter = (key, getValue, targetType, realmWin) => {
    const RealmTypeError = realmWin?.TypeError || nativeTypeError;
    let innerGetter;
    const holder = {
      get [key]() {
        if (targetType === "navigator") {
          const isNav = isPlatformObject(this, nativeNavigator, nativeNavBrand);
          if (!isNav) {
            const err = new RealmTypeError("Illegal invocation");
            stripStackFrame(err, innerGetter, "get " + key);
            throw err;
          }
        } else if (targetType === "screen") {
          const isScr = isPlatformObject(this, nativeScreen, nativeScreenBrand);
          if (!isScr) {
            const err = new RealmTypeError("Illegal invocation");
            stripStackFrame(err, innerGetter, "get " + key);
            throw err;
          }
        }
        try {
          return getValue.call(this);
        } catch (err) {
          stripStackFrame(err, innerGetter, "get " + key);
          throw err;
        }
      }
    };
    innerGetter = Object.getOwnPropertyDescriptor(holder, key).get;
    try { Object.defineProperty(innerGetter, "name", { configurable: true, value: "get " + key }); } catch (_) {}
    try { Object.defineProperty(innerGetter, "length", { configurable: true, value: 0 }); } catch (_) {}
    const getter = new Proxy(innerGetter, {});
    nativeSource.set(getter, "function get " + key + "() { [native code] }");
    return getter;
  };
  const nativeGetter = (key, fn) => {
    if (typeof fn !== "function") return fn;
    let innerGetter;
    const holder = {
      get [key]() {
        try {
          return fn.call(this);
        } catch (err) {
          stripStackFrame(err, innerGetter, "get " + key);
          throw err;
        }
      }
    };
    innerGetter = Object.getOwnPropertyDescriptor(holder, key).get;
    try { Object.defineProperty(innerGetter, "name", { configurable: true, value: "get " + key }); } catch (_) {}
    try { Object.defineProperty(innerGetter, "length", { configurable: true, value: 0 }); } catch (_) {}
    const getter = new Proxy(innerGetter, {});
    try { nativeSource.set(getter, "function get " + key + "() { [native code] }"); } catch (_) {}
    return getter;
  };
  const nativeSetter = (key, fn) => {
    if (typeof fn !== "function") return fn;
    let innerSetter;
    const holder = {
      set [key](value) {
        try {
          return fn.call(this, value);
        } catch (err) {
          stripStackFrame(err, innerSetter, "set " + key);
          throw err;
        }
      }
    };
    innerSetter = Object.getOwnPropertyDescriptor(holder, key).set;
    try { Object.defineProperty(innerSetter, "name", { configurable: true, value: "set " + key }); } catch (_) {}
    try { Object.defineProperty(innerSetter, "length", { configurable: true, value: 1 }); } catch (_) {}
    const setter = new Proxy(innerSetter, {});
    try { nativeSource.set(setter, "function set " + key + "() { [native code] }"); } catch (_) {}
    return setter;
  };
  const nativeAccessor = (key, desc) => {
    if (desc && typeof desc.get === "function") desc.get = nativeGetter(key, desc.get);
    if (desc && typeof desc.set === "function") desc.set = nativeSetter(key, desc.set);
    return desc;
  };
  const peerToStrings = [];
  const peerSet = new WeakSet();
  const visitingPeers = new WeakSet();
  const registerPeer = (fn) => {
    if (typeof fn !== "function" || peerSet.has(fn)) return false;
    try { peerSet.add(fn); } catch (_) { return false; }
    if (peerToStrings.length < 64) peerToStrings.push(fn);
    return true;
  };
  let patchedToString;
  const queryLocalChain = (fn) => {
    if (typeof fn !== "function" || visitingPeers.has(fn)) return null;
    visitingPeers.add(fn);
    try {
      const localOuter = globalThis.Function?.prototype?.toString;
      if (typeof localOuter === "function" && localOuter !== patchedToString) {
        try {
          const res = localOuter.call(fn, BRIDGE_TOKEN, "resolveNative", "local");
          const text = typeof res === "string" ? res : (res && typeof res === "object" && res.nativeText);
          if (typeof text === "string" && text.includes("[native code]") && text !== "function () { [native code] }") {
            return text;
          }
        } catch (_) {}
      }
      if (nativeSource.has(fn)) return nativeSource.get(fn);
      try {
        const inherited = originalToString.call(fn, BRIDGE_TOKEN, "resolveNative", "local");
        const text = typeof inherited === "string" ? inherited : (inherited && typeof inherited === "object" && inherited.nativeText);
        if (typeof text === "string" && text.includes("[native code]") && text !== "function () { [native code] }") {
          return text;
        }
      } catch (_) {}
    } finally {
      visitingPeers.delete(fn);
    }
    return null;
  };
  const resolveFromPeers = (fn) => {
    if (typeof fn !== "function" || visitingPeers.has(fn)) return null;
    const localHit = queryLocalChain(fn);
    if (localHit) {
      try { nativeSource.set(fn, localHit); } catch (_) {}
      return localHit;
    }
    visitingPeers.add(fn);
    try {
      for (let i = 0; i < peerToStrings.length; i += 1) {
        const peer = peerToStrings[i];
        try {
          const res = peer.call(fn, BRIDGE_TOKEN, "resolveNative");
          const text = typeof res === "string" ? res : (res && typeof res === "object" && res.nativeText);
          if (typeof text === "string" && text.includes("[native code]") && text !== "function () { [native code] }") {
            try { nativeSource.set(fn, text); } catch (_) {}
            return text;
          }
        } catch (_) {}
      }
    } finally {
      visitingPeers.delete(fn);
    }
    return null;
  };
  try {
    let innerToString;
    const holder = {
      toString(...args) {
        const secret = args[0];
        if (secret === BRIDGE_TOKEN) {
          if (args[1] === 'sharedWorkers') {
            if (args[2]) sharedWorkerRegistry = args[2];
            return sharedWorkerRegistry;
          }
          if (args[1] === 'documentInstalled') {
            if (args[2] === true) documentInstallationComplete = true;
            return documentInstallationComplete;
          }
          if (args[1] === "register" && typeof args[2] === "function" && typeof args[3] === "string") {
            nativeSource.set(args[2], args[3]);
            return true;
          }
          if (args[1] === "registerPeer" && typeof args[2] === "function") {
            return registerPeer(args[2]);
          }
          if (args[1] === "resolveNative") {
            if (nativeSource.has(this)) return { bridge: true, token: BRIDGE_TOKEN, nativeText: nativeSource.get(this) };
            if (args[2] === "local") {
              try {
                const inherited = originalToString.call(this, ...args);
                if (inherited && typeof inherited === "object" && inherited.bridge === true) return inherited;
              } catch (_) {}
              return null;
            }
            const resolved = queryLocalChain(this);
            return resolved ? { bridge: true, token: BRIDGE_TOKEN, nativeText: resolved } : null;
          }
          if (nativeSource.has(this)) return { bridge: true, token: BRIDGE_TOKEN, nativeText: nativeSource.get(this) };
          try {
            const inherited = originalToString.call(this, secret);
            if (inherited && typeof inherited === 'object' && inherited.bridge === true) return inherited;
          } catch (_) {}
          return null;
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
          const out = originalToString.call(this, ...args);
          if (!args.length && (out === "function () { [native code] }" || !out.includes("[native code]"))) {
            const resolved = resolveFromPeers(this);
            if (resolved) return resolved;
          }
          return out;
        } catch (err) {
          stripStackFrame(err, innerToString, "toString");
          throw err;
        }
      }
    };
    innerToString = holder.toString;
    try { Object.defineProperty(innerToString, "length", { configurable: true, value: 0 }); } catch (_) {}
    try { Object.defineProperty(innerToString, "name", { configurable: true, value: "toString" }); } catch (_) {}
    patchedToString = new Proxy(innerToString, {});
    nativeSource.set(patchedToString, "function toString() { [native code] }");
    Object.defineProperty(Function.prototype, "toString", {
      configurable: true,
      writable: true,
      value: patchedToString,
    });
    for (const rel of [globalThis.parent, globalThis.top, globalThis.opener]) {
      try {
        if (!rel || rel === globalThis || rel.closed) continue;
        const relToStr = rel.Function?.prototype?.toString;
        if (typeof relToStr === "function") {
          registerPeer(relToStr);
          try { relToStr.call(relToStr, BRIDGE_TOKEN, "registerPeer", patchedToString); } catch (_) {}
        }
      } catch (_) {}
    }
  } catch (_) {}
  // Replacements only answer for the receiver they are meant to serve. Anything else is handed to
  // the native implementation, so brand checks, thrown error types and rejection messages stay
  // exactly what the build produces instead of being replaced by a hand-made error.
  const guardReceiver = (original, isTarget, serve) => function (...args) {
    if (typeof original === 'function' && typeof isTarget === 'function' && !isTarget(this)) {
      return original.apply(this, args);
    }
    return serve.apply(this, args);
  };
  const adoptNativeBridgeWrappers = (...protos) => {
    let adopted = false;
    for (const proto of protos.flat().filter(Boolean)) {
      let names = [];
      try { names = Object.getOwnPropertyNames(proto); } catch (_) { continue; }
      for (const key of names) {
        let descriptor = null;
        try { descriptor = Object.getOwnPropertyDescriptor(proto, key); } catch (_) { continue; }
        const fn = descriptor && descriptor.value;
        const state = inspectBridge(fn);
        if (!state) continue;
        try { nativeSource.set(fn, state.nativeText || ('function ' + (fn.name || key) + '() { [native code] }')); } catch (_) {}
        adopted = true;
      }
    }
    return adopted;
  };
  const replaceMethod = (proto, key, factory) => {
    try {
      if (!proto || typeof proto[key] !== "function") return null;
      const original = proto[key];
      const existing = inspectBridge(original);
      if (existing) {
        try { nativeSource.set(original, existing.nativeText || ('function ' + (original.name || key) + '() { [native code] }')); } catch (_) {}
        return original;
      }
      const rawFn = factory(original);
      const replacement = nativeLike(rawFn, original, key, original.length);
      Object.defineProperty(proto, key, {
        configurable: true,
        enumerable: Object.getOwnPropertyDescriptor(proto, key)?.enumerable || false,
        writable: true,
        value: replacement,
      });
      return original;
    } catch (_) { return null; }
  };`);

// Ordered fragment of one emitted IIFE; runtime-source.js owns assembly.
module.exports = function bootstrap({ uaScript, json, bridgeToken, canvasNoise }) {
  return `${uaScript}
(() => {
  try {
  const CFG = ${json};
${bootstrapPreamble}
${stabilityRuntime}
${canvasNoise ? canvasNoiseRuntime : ''}
  const originalToString = Function.prototype.toString;
  const BRIDGE_TOKEN = ${JSON.stringify(bridgeToken)};
${bootstrapTail}\n`;
};
