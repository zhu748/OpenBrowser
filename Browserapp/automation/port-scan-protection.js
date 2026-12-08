'use strict';

const PORT_BRIDGE_TOKEN = require('node:crypto').randomBytes(32).toString('hex');

/**
 * Page-level local-port probe protection.
 *
 * This is a defence-in-depth layer for profiles that opt into port-scan protection. The page
 * script blocks observable probes to loopback / mDNS targets on non-default ports while leaving
 * ordinary local web servers on 80 and 443 usable. The allow list is an explicit escape hatch for
 * applications that genuinely need a local high port.
 *
 * The kernel may provide a native local_port gate on builds that implement it; this script keeps
 * the contract meaningful when that native layer is absent or inert.
 */

function normalizePortAllowList(value) {
  const raw = Array.isArray(value) ? value : String(value == null ? '' : value).split(/[,\s]+/);
  const ports = new Set();
  for (const item of raw) {
    const port = Number(String(item).trim());
    if (Number.isInteger(port) && port >= 1 && port <= 65535) ports.add(port);
  }
  return [...ports].sort((a, b) => a - b);
}

function buildPortScanProtectionScript(value, { enabled = true } = {}) {
  const allow = normalizePortAllowList(value);
  return `(() => {
  const token = ${JSON.stringify(PORT_BRIDGE_TOKEN)};
  const initial = { enabled: ${enabled !== false}, allow: ${JSON.stringify(allow)} };
  const previousToString = Function.prototype.toString;
  try {
    const existing = previousToString.call(previousToString, token);
    if (existing && existing.bridge === true && existing.token === token && typeof existing.update === 'function') {
      existing.update(initial);
      return;
    }
  } catch (_) {}
  if (!initial.enabled) return;
  let active = initial.enabled;
  let allow = new Set(initial.allow);
  const nativeText = new WeakMap();
  const prevToStrRef = Function.prototype.toString;
  const markNative = (fn, text) => {
    try { nativeText.set(fn, text); } catch (_) {}
    return fn;
  };
  const wrapProxyFn = (fn, name, length, text) => {
    try { Object.defineProperty(fn, 'name', { configurable: true, value: name }); } catch (_) {}
    try { Object.defineProperty(fn, 'length', { configurable: true, value: length }); } catch (_) {}
    const proxy = new Proxy(fn, {});
    markNative(proxy, text);
    markNative(fn, text);
    return proxy;
  };
  const install = (target, key, value) => {
    if (!target) return false;
    try {
      const descriptor = Object.getOwnPropertyDescriptor(target, key);
      Object.defineProperty(target, key, {
        configurable: true,
        enumerable: false,
        writable: true,
        ...(descriptor && 'value' in descriptor ? descriptor : {}),
        value: value,
      });
      return true;
    } catch (_) {
      try { target[key] = value; return true; } catch (_) { return false; }
    }
  };
  const securityError = (message) => {
    try { return new DOMException(message, 'SecurityError'); } catch (_) {
      const error = new Error(message);
      error.name = 'SecurityError';
      return error;
    }
  };
  const currentHref = () => {
    try { return location && location.href ? location.href : 'http://localhost/'; }
    catch (_) { return 'http://localhost/'; }
  };
  const parseTarget = (value) => {
    try {
      const raw = value && typeof value === 'object' && typeof value.url === 'string' ? value.url : value;
      if (raw == null) return null;
      return new URL(String(raw), currentHref());
    } catch (_) { return null; }
  };
  const normalizeHost = (value) => String(value || '').toLowerCase().replace(/^\\[|\\]$/g, '');
  const isLocalHost = (value) => {
    const host = normalizeHost(value);
    return !host
      || host === 'localhost'
      || host.endsWith('.localhost')
      || host === '::1'
      || host === '::'
      || host === '0:0:0:0:0:0:0:1'
      || host === '0:0:0:0:0:0:0:0'
      || host === '::ffff:0:0'
      || /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(host)
      || /^0:0:0:0:0:ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(host)
      || /^::ffff:127\\./.test(host)
      || host === '0.0.0.0'
      || /^127\\./.test(host)
      || host.endsWith('.local');
  };
  const defaultPort = (protocol) => (protocol === 'https:' || protocol === 'wss:' ? 443 : 80);
  const isBlocked = (value) => {
    if (!active) return false;
    const target = parseTarget(value);
    if (!target || !isLocalHost(target.hostname)) return false;
    // A local page must be able to load its own API/resources, including the
    // managed start page. This does not grant an external origin any local port.
    try {
      const current = new URL(currentHref());
      const protocol = target.protocol === 'ws:' ? 'http:' : target.protocol === 'wss:' ? 'https:' : target.protocol;
      if (protocol === current.protocol && target.host === current.host) return false;
    } catch (_) {}
    const port = Number(target.port || defaultPort(String(target.protocol || '').toLowerCase()));
    if (!Number.isInteger(port) || port === 80 || port === 443) return false;
    return !allow.has(port);
  };

  // fetch(input, init)
  if (typeof globalThis.fetch === 'function') {
    const originalFetch = globalThis.fetch;
    let innerFetch;
    const rawFetch = function fetch(input) {
      if (isBlocked(input)) return Promise.reject(new TypeError('Failed to fetch'));
      try {
        return originalFetch.apply(this, arguments);
      } catch (err) {
        if (err && typeof Error.captureStackTrace === 'function') {
          try { Error.captureStackTrace(err, innerFetch); } catch (_) {}
        }
        throw err;
      }
    };
    innerFetch = rawFetch;
    const wrappedFetch = wrapProxyFn(rawFetch, 'fetch', originalFetch.length || 1, 'function fetch() { [native code] }');
    install(globalThis, 'fetch', wrappedFetch);
  }

  // XMLHttpRequest.open(method, url, ...)
  try {
    const xhrProto = globalThis.XMLHttpRequest && XMLHttpRequest.prototype;
    if (xhrProto && typeof xhrProto.open === 'function') {
      const originalOpen = xhrProto.open;
      let innerOpen;
      const rawOpen = function open(method, url) {
        if (isBlocked(url)) {
          const err = securityError("Failed to execute 'open' on 'XMLHttpRequest': Access to restricted URI denied.");
          if (typeof Error.captureStackTrace === 'function') {
            try { Error.captureStackTrace(err, innerOpen); } catch (_) {}
          }
          throw err;
        }
        try {
          return originalOpen.apply(this, arguments);
        } catch (err) {
          if (err && typeof Error.captureStackTrace === 'function') {
            try { Error.captureStackTrace(err, innerOpen); } catch (_) {}
          }
          throw err;
        }
      };
      innerOpen = rawOpen;
      const wrappedOpen = wrapProxyFn(rawOpen, 'open', originalOpen.length || 2, 'function open() { [native code] }');
      install(xhrProto, 'open', wrappedOpen);
    }
  } catch (_) {}

  // WebSocket(url, protocols)
  try {
    const OriginalWebSocket = globalThis.WebSocket;
    if (typeof OriginalWebSocket === 'function') {
      const wsHandler = {
        construct(target, args, newTarget) {
          if (isBlocked(args[0])) {
            const err = securityError("Failed to construct 'WebSocket': Access to restricted URI denied.");
            if (typeof Error.captureStackTrace === 'function') {
              try { Error.captureStackTrace(err, wsHandler.construct); } catch (_) {}
            }
            throw err;
          }
          return Reflect.construct(target, args, newTarget);
        },
      };
      const WrappedWebSocket = markNative(new Proxy(OriginalWebSocket, wsHandler), 'function WebSocket() { [native code] }');
      install(globalThis, 'WebSocket', WrappedWebSocket);
      install(OriginalWebSocket.prototype, 'constructor', WrappedWebSocket);
    }
  } catch (_) {}

  // EventSource(url, options)
  try {
    const OriginalEventSource = globalThis.EventSource;
    if (typeof OriginalEventSource === 'function') {
      const esHandler = {
        construct(target, args, newTarget) {
          if (isBlocked(args[0])) {
            const err = securityError("Failed to construct 'EventSource': Access to restricted URI denied.");
            if (typeof Error.captureStackTrace === 'function') {
              try { Error.captureStackTrace(err, esHandler.construct); } catch (_) {}
            }
            throw err;
          }
          return Reflect.construct(target, args, newTarget);
        },
      };
      const WrappedEventSource = markNative(new Proxy(OriginalEventSource, esHandler), 'function EventSource() { [native code] }');
      install(globalThis, 'EventSource', WrappedEventSource);
      install(OriginalEventSource.prototype, 'constructor', WrappedEventSource);
    }
  } catch (_) {}

  // navigator.sendBeacon(url, data)
  try {
    const nav = typeof navigator !== 'undefined' ? navigator : null;
    if (nav && typeof nav.sendBeacon === 'function') {
      const originalSendBeacon = nav.sendBeacon;
      let innerBeacon;
      const rawSendBeacon = function sendBeacon(url) {
        if (isBlocked(url)) return false;
        try {
          return originalSendBeacon.apply(this, arguments);
        } catch (err) {
          if (err && typeof Error.captureStackTrace === 'function') {
            try { Error.captureStackTrace(err, innerBeacon); } catch (_) {}
          }
          throw err;
        }
      };
      innerBeacon = rawSendBeacon;
      const wrappedSendBeacon = wrapProxyFn(rawSendBeacon, 'sendBeacon', originalSendBeacon.length || 1, 'function sendBeacon() { [native code] }');
      const navProto = Object.getPrototypeOf(nav);
      install(navProto && typeof navProto.sendBeacon === 'function' ? navProto : nav, 'sendBeacon', wrappedSendBeacon);
    }
  } catch (_) {}

  // Element.src setters used by image / script / media probes. A blocked target is kept for the
  // getter (so page code still observes the requested URL) while the network load is suppressed and
  // an asynchronous error event gives the page the normal failure signal.
  const blockedSource = new WeakMap();
  const guardSource = (constructor) => {
    try {
      const proto = constructor && constructor.prototype;
      if (!proto) return;
      const descriptor = Object.getOwnPropertyDescriptor(proto, 'src');
      if (!descriptor || typeof descriptor.get !== 'function' || typeof descriptor.set !== 'function') return;
      let innerGet, innerSet;
      const holder = {
        get src() {
          try {
            const original = descriptor.get.call(this);
            const attempted = blockedSource.get(this);
            return attempted === undefined ? original : attempted;
          } catch (err) {
            if (err && typeof Error.captureStackTrace === 'function') {
              try { Error.captureStackTrace(err, innerGet); } catch (_) {}
            }
            throw err;
          }
        },
        set src(value) {
          try {
            descriptor.get.call(this); // Preserve the native receiver check before any policy effect.
            if (isBlocked(value)) {
              let attempted = String(value);
              try { attempted = new URL(String(value), currentHref()).href; } catch (_) {}
              blockedSource.set(this, attempted);
              try { descriptor.set.call(this, ''); } catch (_) {
                try { this.setAttribute('src', ''); } catch (_) {}
              }
              try {
                queueMicrotask(() => {
                  try { this.dispatchEvent(new Event('error')); } catch (_) {}
                });
              } catch (_) {}
              return;
            }
            blockedSource.delete(this);
            return descriptor.set.call(this, value);
          } catch (err) {
            if (err && typeof Error.captureStackTrace === 'function') {
              try { Error.captureStackTrace(err, innerSet); } catch (_) {}
            }
            throw err;
          }
        },
      };
      const rawDesc = Object.getOwnPropertyDescriptor(holder, 'src');
      innerGet = rawDesc.get;
      innerSet = rawDesc.set;
      const wrappedDescriptor = {
        configurable: true,
        enumerable: descriptor.enumerable === true,
        get: wrapProxyFn(innerGet, 'get src', 0, 'function get src() { [native code] }'),
        set: wrapProxyFn(innerSet, 'set src', 1, 'function set src() { [native code] }'),
      };
      Object.defineProperty(proto, 'src', wrappedDescriptor);
    } catch (_) {}
  };
  if (typeof HTMLImageElement !== 'undefined') guardSource(HTMLImageElement);
  if (typeof HTMLScriptElement !== 'undefined') guardSource(HTMLScriptElement);
  if (typeof HTMLMediaElement !== 'undefined') guardSource(HTMLMediaElement);

  try {
    let innerToString;
    const rawToString = function toString() {
      if (arguments[0] === token) return {
        bridge: true, token,
        nativeText: nativeText.get(this) || prevToStrRef.call(this),
        update(next) { active = next.enabled !== false; allow = new Set(next.allow); },
      };
      const native = nativeText.get(this);
      if (native === undefined) {
        try {
          return prevToStrRef.apply(this, arguments);
        } catch (err) {
          if (err && typeof Error.captureStackTrace === 'function') {
            try { Error.captureStackTrace(err, innerToString); } catch (_) {}
          }
          throw err;
        }
      }
      // The fingerprint scripts send private commands to the installed
      // toString function itself. Let the previous layer authenticate them
      // before returning the native text for this wrapper.
      if ((this === patchedToString || arguments[1] === 'resolveNative') && typeof arguments[0] === 'string' && arguments.length > 1) {
        const reply = prevToStrRef.apply(this, arguments);
        if (typeof reply !== 'string') return reply;
      }
      return native;
    };
    innerToString = rawToString;
    const patchedToString = wrapProxyFn(rawToString, 'toString', 0, 'function toString() { [native code] }');
    install(Function.prototype, 'toString', patchedToString);
  } catch (_) {}
})();`;
}

module.exports = {
  normalizePortAllowList,
  buildPortScanProtectionScript,
};
