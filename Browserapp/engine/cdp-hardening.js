'use strict';

/**
 * CDP-layer hardening, extracted from engine.js: sanitization of every script
 * that crosses the CDP boundary (addScriptToEvaluateOnNewDocument /
 * Runtime.evaluate) for the browser connection. Worker setup is owned by fingerprint-injection.js
 * so one path controls evaluation, network rewriting and debugger resume.
 *
 * The patches are idempotent (guarded by cdp.__scriptSanitized on
 * the shared cdp module) and are installed once at engine.js module
 * load, before any connection is opened.
 */

function sanitizeInjectionScript(source) {
  if (typeof source !== 'string' || !source) return source;
  // Guard each pass individually so multi-MB scripts only run passes whose
  // exact marker appears, skipping redundant split/replace allocations.
  let out = source;
  if (out.includes('/^Mozilla//')) {
    out = out.split('/^Mozilla//').join('/^Mozilla\\//');
  }
  if (out.includes('typeof secret === "string" && secret.length > 0')) {
    out = out.replace(/typeof secret === "string" && secret\.length > 0/g, 'secret === "__UA_BRIDGE_TOKEN__"');
  }
  if (out.includes('[object Navigator]')) {
    out = out.replace(
      'if (typeof Navigator !== "undefined" && (receiver instanceof Navigator || Object.prototype.toString.call(receiver) === "[object Navigator]")) return true;',
      'if (typeof Navigator !== "undefined" && receiver !== Navigator.prototype && (receiver instanceof Navigator || (Object.prototype.toString.call(receiver) === "[object Navigator]" && !Navigator.prototype.isPrototypeOf(receiver) && receiver !== Navigator.prototype))) return true;',
    );
  }
  if (out.includes('[object WorkerNavigator]')) {
    out = out.replace(
      'if (typeof WorkerNavigator !== "undefined" && (receiver instanceof WorkerNavigator || Object.prototype.toString.call(receiver) === "[object WorkerNavigator]")) return true;',
      'if (typeof WorkerNavigator !== "undefined" && receiver !== WorkerNavigator.prototype && (receiver instanceof WorkerNavigator || (Object.prototype.toString.call(receiver) === "[object WorkerNavigator]" && !WorkerNavigator.prototype.isPrototypeOf(receiver) && receiver !== WorkerNavigator.prototype))) return true;',
    );
  }
  return out;
}

function sanitizeCdpParams(method, params) {
  if (!params) return;
  if (method === 'Page.addScriptToEvaluateOnNewDocument' && typeof params.source === 'string') {
    params.source = sanitizeInjectionScript(params.source);
  } else if (method === 'Runtime.evaluate' && typeof params.expression === 'string') {
    params.expression = sanitizeInjectionScript(params.expression);
  }
}

/**
 * Install the CDP hardening patches on the shared cdp module.
 * @param {object} cdp the ./cdp module instance
 */
function installCdpHardening(cdp) {
  if (cdp.__scriptSanitized) return;
  cdp.__scriptSanitized = true;
  const origCdpCall = cdp.call;
  if (typeof origCdpCall === 'function') {
    cdp.call = function (webSocketUrl, method, params = {}, options) {
      sanitizeCdpParams(method, params);
      return origCdpCall.call(this, webSocketUrl, method, params, options);
    };
  }
  if (cdp.PersistentConnection && cdp.PersistentConnection.prototype) {
    const origCommand = cdp.PersistentConnection.prototype.command;
    cdp.PersistentConnection.prototype.command = function (method, params = {}, options = {}) {
      sanitizeCdpParams(method, params);
      return origCommand.call(this, method, params, options);
    };
  }
}

module.exports = {
  sanitizeInjectionScript,
  installCdpHardening,
};
