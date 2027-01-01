'use strict';

/**
 * CDP Fetch response rewrite module for CSS @font-face local() leakage prevention.
 *
 * Intercepts incoming Document (HTML) and Stylesheet (CSS) network responses at the CDP
 * Fetch layer (Response stage) before Blink tokenization and style resolution.
 * Rewrites foreign local() font family declarations outside the allowed persona whitelist
 * to a neutral nonexistent local family, neutralizing static <style> and external <link> font leaks
 * while leaving external url(), data: font sources, and persona fonts intact.
 */

const crypto = require('crypto');
const { isCommandTimeout } = require('../network/cdp-connection');
const { BoundedWorkQueue } = require('../network/bounded-work-queue');
const {
  runCancellable, matchesFailedLoad, FrameLoads, requestKey, abortObsoleteResponse, ENDED_INTERCEPTION,
} = require('../network/cdp-operation');
const { deriveFontPlaceholder } = require('./font-placeholder');
const { sanitizeFontCss } = require('./css-font-parser');
const { rewriteHtmlStyles, MAX_HTML_BYTES } = require('./html-font-parser');
const { BoundedLru } = require('./bounded-lru');
const {
  buildSandboxBootstrapInlineCode,
  buildSandboxBootstrapScript,
  insertBootstrapBeforeScripts,
} = require('./fingerprint/runtime/sbox-bootstrap');

const PROTECTED_BODY_HEADERS = new Set(['content-md5', 'digest', 'content-digest', 'repr-digest', 'signature']);

function preserveOriginalBytes(headers) {
  return Array.isArray(headers) && headers.some(header => {
    const key = header?.name?.toLowerCase();
    if (key === 'content-disposition') return /^\s*attachment(?:\s*;|\s*$)/i.test(header.value);
    if (key === 'cache-control') return /(?:^|,)\s*no-transform\s*(?:,|$)/i.test(header.value);
    return PROTECTED_BODY_HEADERS.has(key);
  });
}

const DEFAULT_BLOCKED_FONT = deriveFontPlaceholder('response-rewrite-default');
// Static stylesheet transforms can be shared across tabs. Cache only CSS, not
// HTML documents or request headers, with policy+content isolation and a hard cap.
const stylesheetTransforms = new BoundedLru({ maxEntries: 128, maxBytes: 8 * 1024 * 1024,
  sizeOf: (entry) => 32 + (entry.source?.length || 0) * 2 });

/**
 * Extract case-insensitive font family whitelist set from persona options or fingerprint.
 *
 * @param {Array<string>|Object} personaFonts - Font family array or fingerprint object.
 * @returns {Set<string>}
 */
function normalizePersonaFontSet(personaFonts) {
  let list = [];
  if (Array.isArray(personaFonts)) {
    list = personaFonts;
  } else if (personaFonts && personaFonts.fonts && Array.isArray(personaFonts.fonts.list)) {
    list = personaFonts.fonts.list;
  } else if (personaFonts && Array.isArray(personaFonts.list)) {
    list = personaFonts.list;
  }
  const set = new Set();
  for (const name of list) {
    if (typeof name === 'string') {
      const clean = name.trim().replace(/\s+/g, ' ').toLowerCase();
      if (clean) set.add(clean);
    }
  }
  return set;
}

/**
 * Sanitize @font-face local() sources within CSS text.
 *
 * Replaces any local("ForeignFont") that is not in the allowedFamilies set
 * with a neutral nonexistent local family. Web fonts with url(...) and data:...
 * remain untouched.
 *
 * @param {string} css - Raw CSS stylesheet content.
 * @param {Set<string>} allowedFamilies - Normalized allowed font family names.
 * @param {string} [blockedFont] - Fallback placeholder font name.
 * @returns {string} - Sanitized CSS content.
 */
function sanitizeCss(css, allowedFamilies, blockedFont = DEFAULT_BLOCKED_FONT) {
  return sanitizeFontCss(css, allowedFamilies, blockedFont);
}

/**
 * Sanitize HTML content by rewriting inline <style> tags and static data:text/css <link> tags.
 *
 * @param {string} html - Raw HTML document content.
 * @param {Set<string>} allowedFamilies - Normalized allowed font family names.
 * @param {string} [blockedFont] - Fallback placeholder font name.
 * @param {Function} [onStyleReplaced] - Callback invoked when a <style> block is modified.
 * @returns {string} - Sanitized HTML content.
 */
function extractCspScriptNonces(cspValues) {
  const nonces = [];
  if (!Array.isArray(cspValues)) return nonces;
  for (const val of cspValues) {
    if (typeof val !== 'string' || !val) continue;
    const directives = val.split(';');
    const byName = new Map();
    for (const part of directives) {
      const m = /^\s*([a-z0-9-]+)(?:\s+(.*))?$/i.exec(part);
      if (m) byName.set(m[1].toLowerCase(), m[2] || '');
    }
    const active = byName.get('script-src-elem') ?? byName.get('script-src') ?? byName.get('default-src') ?? '';
    for (const m of active.matchAll(/'nonce-([A-Za-z0-9+/_=-]+)'/gi)) {
      nonces.push(m[1]);
    }
  }
  return nonces;
}

function cspBlocksInlineWithoutNonceOrHash(cspValues) {
  if (!Array.isArray(cspValues)) return false;
  for (const val of cspValues) {
    if (typeof val !== 'string' || !val) continue;
    const directives = val.split(';');
    const byName = new Map();
    for (const part of directives) {
      const m = /^\s*([a-z0-9-]+)(?:\s+(.*))?$/i.exec(part);
      if (m) byName.set(m[1].toLowerCase(), m[2] || '');
    }
    const active = byName.get('script-src-elem') ?? byName.get('script-src') ?? byName.get('default-src');
    if (active !== undefined) {
      if (/'none'/i.test(active) && !/'sha(256|384|512)-/i.test(active) && !/'nonce-/i.test(active) && !/'unsafe-inline'/i.test(active)) {
        return 'none';
      }
    }
  }
  return false;
}

function sanitizeHtml(html, allowedFamilies, blockedFont = DEFAULT_BLOCKED_FONT, onStyleReplaced = null, options = {}) {
  if (typeof html !== 'string') return html;
  const fontsEnabled = options?.fontsEnabled !== false;
  const sandboxFingerprint = options?.sandboxFingerprint || null;
  const headerCsps = Array.isArray(options?.headerCsps) ? options.headerCsps : [];
  const bridgeToken = options?.bridgeToken || '';
  const rewriteCss = (css) => (fontsEnabled ? sanitizeCss(css, allowedFamilies, blockedFont) : css);
  // Reuse identical scripts within one response only. CSP nonces can vary.
  let cachedNonce, cachedTag, cachedBody;
  const rewriteSrcdoc = sandboxFingerprint
    ? (innerHtml, ctx) => {
        if (!innerHtml) return innerHtml;
        if (innerHtml.includes('sboxNative') || innerHtml.includes('setSboxNative')) return innerHtml;
        const metaCsps = (ctx?.policies || []).map((p) => p?.value).filter(Boolean);
        const allCsps = [...headerCsps, ...metaCsps];
        if (cspBlocksInlineWithoutNonceOrHash(allCsps) === 'none') return innerHtml;
        const nonces = extractCspScriptNonces(allCsps);
        const nonce = nonces[0] || '';
        if (nonce !== cachedNonce) {
          cachedTag = buildSandboxBootstrapScript(sandboxFingerprint, { bridgeToken, nonce });
          cachedNonce = nonce;
        }
        if (!cachedTag) return innerHtml;
        if (!nonce) cachedBody ??= buildSandboxBootstrapInlineCode(sandboxFingerprint, bridgeToken);
        return {
          html: insertBootstrapBeforeScripts(innerHtml, cachedTag),
          scriptBody: nonce ? null : cachedBody,
        };
      }
    : null;
  const result = rewriteHtmlStyles(
    html,
    rewriteCss,
    (policy, replacements, scriptAdditions) => updateCspHeaders([{ name: 'content-security-policy', value: policy }], replacements, scriptAdditions)[0].value,
    rewriteSrcdoc,
    options.maxBodySize
  );
  if (!result) {
    options.onBudgetExceeded?.();
    return html;
  }
  for (const pair of result.replacements) if (typeof onStyleReplaced === 'function') onStyleReplaced(pair.oldContent, pair.newContent);
  if (typeof options?.onScriptAdded === 'function' && Array.isArray(result.scriptAdditions)) {
    for (const scriptBody of result.scriptAdditions) {
      if (scriptBody) options.onScriptAdded(scriptBody);
    }
  }
  return result.html;
}

/**
 * Calculate SHA-256 base64 digest of a string or buffer.
 */
function styleDigest(data, algorithm) {
  return crypto.createHash(algorithm).update(data.replace(/\r\n?/g, '\n')).digest('base64');
}

/**
 * Update Content-Security-Policy headers when inline <style> elements are modified
 * or static srcdoc bootstrap <script> blocks are injected.
 *
 * Add rewritten style hashes to their original style directives and injected script
 * hashes to restrictive script directives when no nonce was available. Keep existing
 * authorization and unrelated directives intact.
 *
 * @param {Array<{name: string, value: string}>} headers
 * @param {Array<{oldContent: string, newContent: string}>} styleReplacements
 * @param {Array<string>} [scriptAdditions]
 * @returns {Array<{name: string, value: string}>}
 */
function updateCspHeaders(headers, styleReplacements, scriptAdditions = []) {
  const hasStyleWork = Boolean(styleReplacements && styleReplacements.length);
  const validScripts = Array.isArray(scriptAdditions) ? scriptAdditions.filter((s) => typeof s === 'string' && s.length > 0) : [];
  const hasScriptWork = validScripts.length > 0;
  if ((!hasStyleWork && !hasScriptWork) || !headers || !headers.length) {
    return headers;
  }

  const algorithms = new Set();
  for (const header of headers) {
    if (!/^content-security-policy(?:-report-only)?$/i.test(header.name)) continue;
    for (const match of header.value.matchAll(/'sha(256|384|512)-[A-Za-z\d+/=]+'/gi)) algorithms.add('sha' + match[1]);
  }
  const hashPairs = (hasStyleWork && algorithms.size)
    ? styleReplacements.flatMap((pair) => [...algorithms].map((algorithm) => ({
        oldHash: `'${algorithm}-${styleDigest(pair.oldContent, algorithm)}'`,
        newHash: `'${algorithm}-${styleDigest(pair.newContent, algorithm)}'`,
      }))).filter((pair) => pair.oldHash !== pair.newHash)
    : [];

  if (!hashPairs.length && !hasScriptWork) return headers;

  return headers.map((header) => {
    const name = header.name.toLowerCase();
    if (name === 'content-security-policy' || name === 'content-security-policy-report-only') {
      const directives = header.value.split(';');
      const hasStyle = directives.some((part) => /^\s*style-src(?:\s|$)/i.test(part));
      const hasStyleElem = directives.some((part) => /^\s*style-src-elem(?:\s|$)/i.test(part));
      const hasScript = directives.some((part) => /^\s*script-src(?:\s|$)/i.test(part));
      const hasScriptElem = directives.some((part) => /^\s*script-src-elem(?:\s|$)/i.test(part));
      const extendStyle = (part) => {
        if (!hashPairs.length) return part;
        const tokens = new Set(part.trim().split(/\s+/).map((token) => token.replace(/^'sha(256|384|512)-/i, (prefix) => prefix.toLowerCase())));
        for (const { oldHash, newHash } of hashPairs) {
          if (tokens.has(oldHash) && !tokens.has(newHash)) { part += ' ' + newHash; tokens.add(newHash); }
        }
        return part;
      };
      const extendScript = (part) => {
        if (!hasScriptWork) return part;
        const rawTokens = part.trim().split(/\s+/).filter(Boolean);
        const lowerTokens = rawTokens.map((t) => t.toLowerCase());
        const hasNonce = lowerTokens.some((t) => t.startsWith("'nonce-"));
        const hasHash = lowerTokens.some((t) => /^'sha(256|384|512)-/i.test(t));
        const hasUnsafeInline = lowerTokens.includes("'unsafe-inline'");
        // 'unsafe-inline' alone allows inline <script> unless a nonce or hash cancels it.
        if (hasNonce || (hasUnsafeInline && !hasHash) || lowerTokens.includes("'none'")) return part;
        const tokenSet = new Set(rawTokens.map((t) => t.replace(/^'sha(256|384|512)-/i, (prefix) => prefix.toLowerCase())));
        const dirAlgs = [];
        for (const t of rawTokens) {
          const m = /^'sha(256|384|512)-/i.exec(t);
          if (m) dirAlgs.push('sha' + m[1].toLowerCase());
        }
        const alg = dirAlgs[0] || 'sha256';
        let out = part;
        for (const code of new Set(validScripts)) {
          const h = `'${alg}-${styleDigest(code, alg)}'`;
          if (!tokenSet.has(h)) {
            out += ' ' + h;
            tokenSet.add(h);
          }
        }
        return out;
      };
      let fallbackStyle = '', fallbackScript = '', sawDefault = false;
      const updatedVal = directives.map((part) => {
        const directive = /^\s*([^\s]+)/.exec(part)?.[1]?.toLowerCase();
        if (directive === 'style-src' || directive === 'style-src-elem') return extendStyle(part);
        if (directive === 'script-src' || directive === 'script-src-elem') return extendScript(part);
        if (directive === 'default-src' && !sawDefault) {
          sawDefault = true;
          if (!hasStyle && !hasStyleElem && hashPairs.length) {
            const style = part.replace(/^(\s*)default-src\b/i, '$1style-src');
            const rewritten = extendStyle(style);
            if (rewritten !== style) fallbackStyle = rewritten;
          }
          if (!hasScript && !hasScriptElem && hasScriptWork) {
            const script = part.replace(/^(\s*)default-src\b/i, '$1script-src');
            const rewritten = extendScript(script);
            if (rewritten !== script) fallbackScript = rewritten;
          }
        }
        return part;
      }).join(';');
      const additions = [fallbackStyle, fallbackScript].filter(Boolean);
      return { name: header.name, value: additions.length ? updatedVal + ';' + additions.join(';') : updatedVal };
    }
    return header;
  });
}

class CssFontResponseRewriter {
  /**
   * @param {Object} options
   * @param {Array<string>|Object} [options.personaFonts] - Persona font list or fingerprint object.
   * @param {number} [options.maxBodySize] - Maximum body byte size to process (default: 10MB).
   * @param {string} [options.blockedFont] - Placeholder blocked font name.
   * @param {boolean} [options.enabled] - Whether response rewriting is enabled (default: true).
   * @param {boolean} [options.fontsEnabled] - Whether CSS local() font rewriting is enabled.
   * @param {Object} [options.sandboxConfig] - Fingerprint config for static iframe srcdoc bootstrap injection.
   * @param {Function} [options.logger] - Optional diagnostic logging function.
   */
  constructor(options = {}) {
    this.allowedFamilies = normalizePersonaFontSet(options.personaFonts);
    this.maxBodySize = Number(options.maxBodySize) || MAX_HTML_BYTES;
    this.blockedFont = options.blockedFont || deriveFontPlaceholder(options.fingerprint || options.seed || options.personaFonts || DEFAULT_BLOCKED_FONT);
    this.policyCacheKey = JSON.stringify([[...this.allowedFamilies].sort(), this.blockedFont]);
    this.fontsEnabled = options.fontsEnabled !== undefined
      ? Boolean(options.fontsEnabled)
      : (options.enabled !== false);
    this.sandboxFingerprint = (options.enabled !== false && (options.sandboxConfig || (options.fingerprint && typeof options.fingerprint === 'object' && options.sandboxConfig !== false)))
      ? (options.sandboxConfig && typeof options.sandboxConfig === 'object' ? options.sandboxConfig : options.fingerprint)
      : null;
    this.hasSandbox = Boolean(this.sandboxFingerprint);
    this.bridgeToken = options.bridgeToken || options.fingerprint?.bridgeToken || '';
    this.enabled = options.enabled !== undefined
      ? Boolean(options.enabled)
      : (this.fontsEnabled || this.hasSandbox);
    this.logger = typeof options.logger === 'function' ? options.logger : null;
    this.inFlightRequests = new Set();
    // requestId -> owning CDP session, so a detached iframe/worker can only release its own
    // bookkeeping instead of clearing ids that still belong to live tabs.
    this.inFlightBySession = new Map();
    this.operations = new Map();
    this.stylesheetLoads = new FrameLoads('Stylesheet');
    // A compressed Content-Length cannot bound the decoded CDP message.
    // Limit concurrent reads through fulfillment, reserving independent
    // capacity for navigations when another page has stalled stylesheets.
    this.documents = new BoundedWorkQueue({ concurrency: 4, maxQueued: 256, waitMs: 8000 });
    this.stylesheets = new BoundedWorkQueue({ concurrency: 6, maxQueued: 512, waitMs: 8000 });
    this.destroyed = false;
  }

  /**
   * Update allowed font families.
   * @param {Array<string>|Object} personaFonts
   */
  setPersonaFonts(personaFonts) {
    this.allowedFamilies = normalizePersonaFontSet(personaFonts);
    this.policyCacheKey = JSON.stringify([[...this.allowedFamilies].sort(), this.blockedFont]);
  }

  rewriteStylesheet(body) {
    if (!body.includes('@')) return body;
    const key = crypto.createHash('sha256').update(this.policyCacheKey).update('\0').update(body).digest('hex');
    const cached = stylesheetTransforms.get(key);
    if (cached) return cached.source ?? body;
    const source = sanitizeCss(body, this.allowedFamilies, this.blockedFont);
    stylesheetTransforms.set(key, { source: source === body ? null : source });
    return source;
  }

  /**
   * Enable CDP Fetch domain response interception for Document and Stylesheet resources.
   *
   * @param {Object} connection - CDP connection or client exposing .command() or .send()
   * @param {Object} [options] - Options including sessionId
   */
  async enable(connection, options = {}) {
    if (!this.enabled) return;
    const patterns = [{ requestStage: 'Response', resourceType: 'Document' }];
    if (this.fontsEnabled) {
      patterns.push({ requestStage: 'Response', resourceType: 'Stylesheet' });
    }
    const params = { patterns };
    return this._sendCommand(connection, 'Fetch.enable', params, options);
  }

  /**
   * Disable CDP Fetch domain interception.
   *
   * @param {Object} connection
   * @param {Object} [options]
   */
  async disable(connection, options = {}) {
    return this._sendCommand(connection, 'Fetch.disable', {}, options);
  }

  /**
   * Attach rewriter to a PersistentConnection instance.
   * Automatically chains onEvent and enables Fetch interception.
   *
   * @param {Object} connection
   * @param {Object} [options]
   */
  attach(connection, options = {}) {
    if (!connection) return;
    const existingOnEvent = connection.onEvent;
    connection.onEvent = (event, conn) => {
      this.handleEvent(event, conn || connection);
      if (typeof existingOnEvent === 'function') {
        try { existingOnEvent(event, conn || connection); } catch (_) {}
      }
    };
    this.enable(connection, options).catch((err) => {
      this._log('enable-error', { error: err.message });
    });
  }

  /**
   * Handle incoming CDP events (specifically Fetch.requestPaused).
   *
   * Deadlock prevention guarantees:
   * - Strict synchronous dispatch into async handler.
   * - In-flight tracking with timeout protection.
   * - Every requestPaused event is guaranteed to either continueRequest or fulfillRequest.
   *
   * @param {Object} event - CDP event object.
   * @param {Object} connection - CDP connection object.
   */
  handleEvent(event, connection) {
    if (!event?.params || this.destroyed) return;
    if (event.method !== 'Fetch.requestPaused') {
      if (this.enabled && this.fontsEnabled) {
        this.stylesheetLoads.observe(event, this.operations, (_key, state) => state.bodyReader?.abort());
      }
      return;
    }
    const { requestId, request, resourceType, responseStatusCode, responseHeaders, responseStatusText } = event.params;
    const sessionId = event.sessionId;

    if (!requestId) return;
    const key = requestKey(sessionId, requestId);
    const pending = this.operations.get(key);
    if (pending) return pending.promise;
    const state = Object.assign(new AbortController(), {
      sessionId, networkId: event.params.networkId, resourceType,
      load: resourceType === 'Stylesheet' ? this.stylesheetLoads.take(event, key) : undefined,
    });
    this.operations.set(key, state);

    this.inFlightRequests.add(key);
    if (sessionId) {
      let sessionRequests = this.inFlightBySession.get(sessionId);
      if (!sessionRequests) {
        sessionRequests = new Set();
        this.inFlightBySession.set(sessionId, sessionRequests);
      }
      sessionRequests.add(key);
    }

    state.promise = (async () => {
      let bodySlot;
      const forget = () => {
        if (this.operations.get(key) !== state) return;
        this.inFlightRequests.delete(key);
        const tracked = sessionId ? this.inFlightBySession.get(sessionId) : null;
        if (tracked) {
          tracked.delete(key);
          if (!tracked.size) this.inFlightBySession.delete(sessionId);
        }
      };
      const active = () => !state.signal.aborted && !this.destroyed;
      const guardedSend = async (method, params = {}, options = {}, lifetime = state.signal) => {
        if (!active()) return null;
        const budget = Number(options.timeout) || 6000;
        return runCancellable(lifetime, signal =>
          this._sendCommand(connection, method, params, { ...options, signal }),
          budget + 2000, 'Font response command timed out: ' + method);
      };
      const doContinue = async () => {
        try {
          await guardedSend('Fetch.continueRequest', { requestId }, { sessionId, timeout: 6000 });
        } catch (error) {
          if (!active() || /invalid interception|no resource with given identifier/i.test(error?.message)) return;
          // A lost acknowledgement can leave the target paused. Keep ownership
          // through one bounded retry so detach can still retire the request.
          try {
            await guardedSend('Fetch.continueRequest', { requestId }, { sessionId, timeout: 4000 });
          } catch (retryError) {
            if (active() && !/invalid interception|no resource with given identifier/i.test(retryError?.message)) {
              this._log('continue-error', { error: retryError?.message || String(retryError), url: request?.url });
              // A responsive kernel can still abort the resource if both
              // continuations failed. Retire the command on detach as usual.
              await guardedSend('Fetch.failRequest', { requestId, errorReason: 'Aborted' }, { sessionId, timeout: 4000 }).catch(() => {});
            }
          }
        }
      };

      try {
        // 1. If rewrite is disabled, pass through immediately
        if (!this.enabled) {
          return await doContinue();
        }

        // 2. Only handle responses (responseStatusCode is provided)
        if (responseStatusCode == null || event.params.responseErrorReason != null) {
          return await doContinue();
        }
        if (request?.method === 'HEAD' || [204, 205, 304].includes(responseStatusCode)
          || (responseStatusCode >= 300 && responseStatusCode < 400)) return await doContinue();

        // 3. Skip 206 Partial Content and Range responses
        if (responseStatusCode === 206 || this._hasHeader(responseHeaders, 'content-range')) {
          return await doContinue();
        }

        // 4. Browser-level Fetch pauses also include unrelated resources.
        // An HTML fallback for a favicon must not consume a body slot.
        const contentType = (this._getHeaderValue(responseHeaders, 'content-type') || '').toLowerCase();
        const mime = contentType.split(';')[0].trim();
        const isHtml = resourceType === 'Document' && (!mime || mime === 'text/html' || mime === 'application/xhtml+xml');
        const isCss = resourceType === 'Stylesheet' && (!mime || mime === 'text/css');

        if (!isHtml && (!isCss || !this.fontsEnabled)) {
          return await doContinue();
        }
        if (isHtml && !this.fontsEnabled && !this.hasSandbox) {
          return await doContinue();
        }

        // Downloads, signed content and explicit no-transform responses must
        // retain their original bytes, including their declared encoding.
        if (preserveOriginalBytes(responseHeaders)) {
          this._log('skip-protected-body', { resourceType });
          return await doContinue();
        }

        // 5. Check Content-Length size boundary
        const rawContentLength = this._getHeaderValue(responseHeaders, 'content-length');
        if (rawContentLength) {
          const parsedLength = parseInt(rawContentLength, 10);
          if (parsedLength > this.maxBodySize) {
            this._log('skip-oversized', { url: request?.url, size: parsedLength });
            return await doContinue();
          }
        }

        // 6. A committed navigation can abandon an already-paused stylesheet.
        // Interrupt only its body read. Document pauses may belong to the
        // incoming navigation and retain their independent lifecycle.
        let bodyMessage;
        if (state.load && !state.load.ended) state.bodyReader = new AbortController();
        try {
          if (!state.load?.ended) {
            const lifetime = state.bodyReader ? AbortSignal.any([state.signal, state.bodyReader.signal]) : state.signal;
            const queue = resourceType === 'Document' ? this.documents : this.stylesheets;
            const waiting = queue.acquire(lifetime);
            if (waiting) await waiting;
            bodySlot = queue;
            bodyMessage = await guardedSend('Fetch.getResponseBody', { requestId },
              { sessionId, timeout: 8000, trackTimeouts: false, maxBodyBytes: this.maxBodySize }, lifetime);
          }
        } catch (error) {
          if (!state.load?.ended) throw error;
        } finally { state.bodyReader = null; }
        if (!active()) return;
        if (state.load?.ended) {
          // A missing abort reply must not reserve capacity for a body
          // we no longer read. Keep the pause tracked until cleanup ends.
          bodyMessage = null;
          bodySlot?.release();
          bodySlot = null;
          await abortObsoleteResponse(state.signal, () => guardedSend('Fetch.failRequest',
            { requestId, errorReason: 'Aborted' }, { sessionId, timeout: 2000, trackTimeouts: false }))
            .catch(error => this._log('abort-error', { error: error.message }));
          return;
        }

        const bodyData = bodyMessage?.result || bodyMessage;
        if (!bodyData || bodyData.body == null) {
          return await doContinue();
        }

        // Content-Length can be absent or describe compressed bytes. Bound
        // decoded data before allocating another buffer or scanning CSS.
        const bodyBytes = bodyData.base64Encoded
          ? Buffer.byteLength(bodyData.body, 'base64')
          : Buffer.byteLength(String(bodyData.body), 'utf8');
        if (bodyBytes > this.maxBodySize) {
          this._log('skip-decoded-oversized', { url: request?.url, size: bodyBytes });
          return await doContinue();
        }

        // 7. Decode body to UTF-8 text
        let bodyText = '';
        if (bodyData.base64Encoded) {
          const charset = /charset\s*=\s*["']?([^\s;"']+)/i.exec(contentType)?.[1] || 'utf-8';
          const rawBytes = Buffer.from(bodyData.body, 'base64');
          try {
            bodyText = new TextDecoder(charset, { fatal: true }).decode(rawBytes);
          } catch (_) {
            // Re-encoding replacement characters can corrupt scripts and text.
            // Let Chromium perform its normal encoding detection instead.
            this._log('skip-body-encoding', { resourceType });
            return await doContinue();
          }
        } else {
          bodyText = String(bodyData.body);
        }

        // 8. Sanitize content
        const styleReplacements = [];
        const onStyleReplaced = (oldContent, newContent) => {
          styleReplacements.push({ oldContent, newContent });
        };
        const scriptAdditions = [];
        const onScriptAdded = (scriptBody) => {
          scriptAdditions.push(scriptBody);
        };
        const headerCsps = (responseHeaders || [])
          .filter((h) => h && typeof h.name === 'string' && /^content-security-policy$/i.test(h.name) && typeof h.value === 'string')
          .map((h) => h.value);

        let rewritten = bodyText;
        if (isHtml) {
          rewritten = sanitizeHtml(bodyText, this.allowedFamilies, this.blockedFont, onStyleReplaced, {
            maxBodySize: this.maxBodySize,
            onBudgetExceeded: () => this._log('skip-rewrite-budget', { resourceType, size: bodyBytes }),
            fontsEnabled: this.fontsEnabled,
            sandboxFingerprint: this.sandboxFingerprint,
            headerCsps,
            bridgeToken: this.bridgeToken,
            onScriptAdded,
          });
        } else if (isCss) {
          rewritten = this.rewriteStylesheet(bodyText);
        }

        // Leave the original bytes and headers intact when no rewrite was needed.
        if (rewritten === bodyText) {
          return await doContinue();
        }

        // 9. Prepare fulfilled headers:
        // - Recalculate Content-Length to match rewritten byte size
        // - Strip Content-Encoding because CDP getResponseBody decodes transparently,
        //   so the fulfilled payload is uncompressed identity stream.
        // - Strip Transfer-Encoding (chunked) as the body is delivered as a single entity.
        // - Update Content-Security-Policy if style or srcdoc script hashes changed.
        const outputBytes = Buffer.byteLength(rewritten, 'utf8');
        if (outputBytes > this.maxBodySize) {
          this._log('skip-rewrite-budget', { resourceType, size: outputBytes });
          return await doContinue();
        }
        const newBodyBuffer = Buffer.from(rewritten, 'utf8');
        let fulfilledHeaders = (responseHeaders || []).filter((h) => {
          const lower = h.name.toLowerCase();
          return !['content-length', 'content-encoding', 'transfer-encoding', 'etag', 'accept-ranges'].includes(lower);
        });
        fulfilledHeaders = fulfilledHeaders.map((header) => header.name.toLowerCase() === 'content-type'
          ? { name: header.name, value: header.value.replace(/;\s*charset\s*=\s*(?:"[^"]*"|'[^']*'|[^;\s]*)/ig, '') + '; charset=utf-8' }
          : header);
        fulfilledHeaders.push({ name: 'Content-Length', value: String(newBodyBuffer.length) });

        if (styleReplacements.length > 0 || scriptAdditions.length > 0) {
          fulfilledHeaders = updateCspHeaders(fulfilledHeaders, styleReplacements, scriptAdditions);
        }

        // Settle only after the CDP call actually succeeds. Marking the request settled first
        // made the catch-path fallback a no-op, so a rejected fulfill left the resource paused
        // forever and the tab stopped responding.
        try {
          await guardedSend(
            'Fetch.fulfillRequest',
            {
              requestId,
              responseCode: responseStatusCode || 200,
              responsePhrase: responseStatusText || undefined,
              responseHeaders: fulfilledHeaders,
              body: newBodyBuffer.toString('base64'),
            },
            { sessionId, timeout: 8000 }
          );
        } catch (fulfillError) {
          if (!active() || ENDED_INTERCEPTION.test(fulfillError?.message)) return;
          this._log('fulfill-error', { error: fulfillError.message, url: request?.url });
          return await doContinue();
        }

        if (!active()) return;
        this._log('rewritten', {
          url: request?.url,
          resourceType,
          originalLength: bodyData.body.length,
          newLength: newBodyBuffer.length,
        });

      } catch (err) {
        if (!active() || ENDED_INTERCEPTION.test(err?.message)) return;
        if (err.code === 'CDP_BODY_TOO_LARGE') {
          this._log('skip-decoded-oversized', { resourceType });
        } else if (err.code === 'WORK_QUEUE_FULL' || err.code === 'WORK_QUEUE_TIMEOUT') {
          this._log('skip-rewrite-queue', { resourceType });
        } else if (isCommandTimeout(err, 'Fetch.getResponseBody')) {
          this._log('skip-body-timeout', { resourceType });
        } else {
          this._log('handle-error', { error: err.message, url: request?.url });
        }
        await doContinue();
      } finally {
        this.stylesheetLoads.release(state.load);
        bodySlot?.release();
        forget();
        if (this.operations.get(key) === state) this.operations.delete(key);
      }
    })();
    return state.promise;
  }

  /**
   * Drop bookkeeping for a detached session. Without this, a closed iframe/worker leaves its
   * request ids behind for the lifetime of the process.
   */
  cleanupSession(sessionId) {
    if (!sessionId) return;
    this.stylesheetLoads.cleanupSession(sessionId);
    const tracked = this.inFlightBySession.get(sessionId);
    if (!tracked) return;
    // Only this session's ids are dropped. A detached iframe/worker must never clear bookkeeping
    // that still belongs to a live tab, which would hide that tab's requests from the counters.
    for (const key of [...tracked]) {
      const state = this.operations.get(key);
      if (state) { state.abort(); this.operations.delete(key); }
      this.inFlightRequests.delete(key);
    }
    this.inFlightBySession.delete(sessionId);
  }

  cleanupFailedRequest(event) {
    this.stylesheetLoads.forget(event.sessionId, event.params?.requestId);
    for (const [key, state] of this.operations) {
      if (!matchesFailedLoad(state, event)) continue;
      this.operations.delete(key);
      this.inFlightRequests.delete(key);
      const requests = this.inFlightBySession.get(state.sessionId);
      requests?.delete(key);
      if (requests?.size === 0) this.inFlightBySession.delete(state.sessionId);
      state.abort();
    }
  }

  destroy() {
    this.destroyed = true;
    this.stylesheetLoads.clear();
    for (const state of this.operations.values()) { state.abort(); }
    this.operations.clear();
    this.inFlightRequests.clear();
    this.inFlightBySession.clear();
  }

  _hasHeader(headers, targetName) {
    if (!Array.isArray(headers)) return false;
    const lowerTarget = targetName.toLowerCase();
    return headers.some((h) => h && typeof h.name === 'string' && h.name.toLowerCase() === lowerTarget);
  }

  _getHeaderValue(headers, targetName) {
    if (!Array.isArray(headers)) return null;
    const lowerTarget = targetName.toLowerCase();
    const entry = headers.find((h) => h && typeof h.name === 'string' && h.name.toLowerCase() === lowerTarget);
    return entry ? entry.value : null;
  }

  async _sendCommand(connection, method, params = {}, options = {}) {
    if (!connection) throw new Error('No CDP connection available');
    if (typeof connection.command === 'function') {
      return connection.command(method, params, options);
    }
    if (typeof connection.call === 'function') {
      return connection.call(method, params, options);
    }
    if (typeof connection.send === 'function') {
      return connection.send(method, params, options);
    }
    throw new Error('Unsupported connection object (missing command/call/send)');
  }

  _log(type, details) {
    if (this.logger) {
      try { this.logger({ type, ...details }); } catch (_) {}
    }
  }
}

function createCssFontResponseRewriter(options = {}) {
  return new CssFontResponseRewriter(options);
}

module.exports = {
  sanitizeCss,
  sanitizeHtml,
  updateCspHeaders,
  CssFontResponseRewriter,
  createCssFontResponseRewriter,
};
