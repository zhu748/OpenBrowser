'use strict';

const { canonicalBridgeToken } = require('./shared');

const NETWORK_INFO_FIELDS = Object.freeze(['type', 'effectiveType', 'downlink', 'downlinkMax', 'rtt', 'saveData']);

// Evaluated in the document's main world. The paused-tab path only reads
// synchronous values, since a paused target cannot settle native promises.
const documentSnapshot = `((hints, networkFields) => {
  const network = navigator.connection;
  // A page can replace a formatter or a single getter. Preserve the
  // rest of the snapshot so strict checks can report a missing timezone
  // independently of whether the document script was installed.
  let dateOptions;
  try { dateOptions = Intl.DateTimeFormat().resolvedOptions(); } catch (_) {}
  const readIntlString = getter => {
    try {
      const value = getter();
      return typeof value === 'string' && value.length <= 128 ? value : null;
    } catch (_) { return null; }
  };
  const connection = network
    ? Object.fromEntries(networkFields.filter(key => key in network).map(key => [key, network[key]]))
    : null;
  return {
    userAgent: navigator.userAgent, platform: navigator.platform,
    language: navigator.language, languages: Array.from(navigator.languages || []),
    doNotTrack: navigator.doNotTrack ?? null,
    hardwareConcurrency: navigator.hardwareConcurrency, deviceMemory: navigator.deviceMemory,
    deviceMemoryPresent: 'deviceMemory' in navigator, secureContext: globalThis.isSecureContext === true,
    vendor: navigator.vendor, screenWidth: screen.width, screenHeight: screen.height,
    screenWorkArea: { availWidth: screen.availWidth, availHeight: screen.availHeight,
      availLeft: screen.availLeft, availTop: screen.availTop },
    devicePixelRatio: window.devicePixelRatio, connection,
    webdriver: navigator.webdriver === true,
    timezone: readIntlString(() => dateOptions?.timeZone) || '',
    dateLocale: readIntlString(() => dateOptions?.locale),
    numberLocale: readIntlString(() => new Intl.NumberFormat().resolvedOptions().locale),
    uaDataPresent: Boolean(hints), uaDataPlatform: hints?.platform ?? null,
    uaDataBrands: hints ? Array.from(hints.brands || [], ({ brand, version }) => ({ brand, version })) : null,
    uaDataMobile: hints?.mobile ?? null,
  };
})(hints, ${JSON.stringify(NETWORK_INFO_FIELDS)})`;

const PAUSED_DOCUMENT_PROBE = `(() => { const hints = navigator.userAgentData; return ${documentSnapshot}; })()`;

const LIVE_PROBE_EXPRESSION = `(async () => {
  try {
    const hints = navigator.userAgentData;
    const snapshot = ${documentSnapshot};
    const readWebgl = (type) => {
      const result = { webglContextPresent: false, webglUnmasked: false, webglVendor: null, webglRenderer: null };
      let original, canvas, gl;
      try {
        // A page may pool detached canvases in createElement. Cloning a canvas
        // copies its attributes but never its bitmap or its active context.
        original = document.createElement('canvas');
        canvas = original.cloneNode(false);
        if (canvas === original) throw new Error('No independent probe canvas');
        canvas.width = canvas.height = 1;
        gl = canvas.getContext(type) || (type === 'webgl' ? canvas.getContext('experimental-webgl') : null);
        if (!gl) return result;
        result.webglContextPresent = true;
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        result.webglUnmasked = Boolean(ext);
        result.webglVendor = gl.getParameter(ext ? ext.UNMASKED_VENDOR_WEBGL : gl.VENDOR);
        result.webglRenderer = gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER);
      } catch (_) {
        // Keep already observed values and continue with the other API and Client Hints.
        result.webglProbeFailed = true;
      } finally {
        // A getContext wrapper may also return a context from another canvas.
        try {
          if (gl && gl.canvas === canvas && canvas.isConnected === false) {
            gl.getExtension('WEBGL_lose_context')?.loseContext();
          }
        } catch (_) {}
      }
      return result;
    };
    // A canvas can create only one context type. Probe both API versions on
    // separate canvases, including WebGL2 when WebGL1 is available.
    const webgl = readWebgl('webgl');
    const webgl2 = readWebgl('webgl2');
    let uaDataHighEntropy = null, uaDataError = null, entropyTimer;
    if (snapshot.uaDataPresent && snapshot.secureContext) {
      try {
        uaDataHighEntropy = await Promise.race([
          hints.getHighEntropyValues(['architecture', 'bitness', 'model', 'platformVersion', 'uaFullVersion', 'fullVersionList', 'wow64']),
          new Promise((resolve, reject) => { entropyTimer = setTimeout(() => reject(new Error('Client Hints probe timeout')), 1500); }),
        ]);
      } catch (error) { uaDataError = String(error && error.message || error); }
      finally { clearTimeout(entropyTimer); }
    }
    return {
      ...snapshot,
      ...(webgl.webglContextPresent ? webgl : webgl2),
      webglContexts: { webgl, webgl2 },
      uaDataHighEntropy, uaDataError,
    };
  } catch (error) {
    return { probeError: String(error && error.message || error) };
  }
})()`;

function buildDocumentDeliveryProbe(fingerprint, { paused = false } = {}) {
  const token = JSON.stringify(canonicalBridgeToken(fingerprint));
  const snapshot = paused ? PAUSED_DOCUMENT_PROBE : LIVE_PROBE_EXPRESSION;
  return `(() => {
    try {
      if (Function.prototype.toString.call(Function.prototype.toString, ${token}, 'documentInstalled') === true)
        return ${snapshot};
    } catch (_) {}
    return { probeError: '指纹脚本未完成安装', installationMissing: true,
      blankDocument: globalThis.location?.href === 'about:blank' };
  })()`;
}

module.exports = { LIVE_PROBE_EXPRESSION, PAUSED_DOCUMENT_PROBE, NETWORK_INFO_FIELDS, buildDocumentDeliveryProbe };
