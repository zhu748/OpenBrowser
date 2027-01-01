'use strict';

/**
 * CSS @font-face src:local() dynamic path mitigation module.
 *
 * Provides buildCssFontLocalGateSource to generate an injectable IIFE script.
 * The script intercepts dynamic stylesheet and style element manipulation pathways:
 * - HTMLStyleElement.prototype.textContent & Element.prototype.innerHTML
 * - Node.prototype.appendChild, insertBefore, replaceChild & Element.prototype.replaceChildren/append/prepend
 * - CSSStyleSheet.prototype.insertRule & CSSGroupingRule.prototype.insertRule
 * - CSSStyleSheet.prototype.replace & replaceSync
 * - Document.prototype.adoptedStyleSheets & ShadowRoot.prototype.adoptedStyleSheets
 * - CSSStyleDeclaration.prototype.setProperty & cssText
 * - HTMLLinkElement.prototype.href & rel accessors
 * - Element.prototype.setAttribute & setAttributeNode for link href and rel
 * - Blob constructor and URL.createObjectURL / URL.revokeObjectURL for text/css Blobs
 *
 * Foreign local() font requests outside the persona whitelist are rewritten to
 * a neutral nonexistent local family, triggering NetworkError on document.fonts.load().
 * Whitelisted persona fonts are augmented with authentic platform font subset WOFF2 payloads
 * so that cross-platform requests (e.g. Segoe UI on non-Windows hosts) load genuine font data.
 * Web fonts (url/data) remain completely untouched.
 */

const fs = require('fs');
const { compactRuntimeScript } = require('./fingerprint/compact-runtime-script');
let compactCssFontLocalGateTemplate = null;
const CSS_FONT_GATE_TEMPLATE_RE = /__OB_TPL_(?:BRIDGE_TOKEN|ALLOWED_SET|FONT_SUBSETS|INJECT_SUBSETS|BLOCKED_FONT)__/g;
const path = require('path');
const { deriveFontPlaceholder, deriveBridgeToken } = require('./font-placeholder');
const { mapPlatformToSubsetKey } = require('./font-metrics');

const { resolveFontSubsetRoot } = require('./font-subset-path');

function loadSubsetsForGate(platformOrSubsets) {
  if (Array.isArray(platformOrSubsets) && platformOrSubsets.length > 0 && platformOrSubsets[0].base64) {
    return platformOrSubsets;
  }
  const root = resolveFontSubsetRoot();
  const indexPath = path.join(root, 'index.json');
  if (!fs.existsSync(indexPath)) return [];
  try {
    const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    // Reuse the canonical platform mapping: a linux/android persona must get its
    // own subset, not silently fall through to the Windows one (the Windows
    // fallback stays only for genuinely unknown platform strings).
    const platformKey = mapPlatformToSubsetKey(String(platformOrSubsets || '')) || 'windows';
    const pData = index.platforms?.[platformKey] || index.platforms?.windows || {};
    const list = [];
    for (const [family, entry] of Object.entries(pData)) {
      if (!entry?.file || entry.emptySubset) continue;
      const fPath = path.join(root, platformKey, entry.file);
      if (!fs.existsSync(fPath)) continue;
      try {
        const buf = fs.readFileSync(fPath);
        list.push({
          family,
          format: entry.file.endsWith('.woff2') ? 'font/woff2' : 'font/ttf',
          base64: buf.toString('base64'),
        });
      } catch (_) {}
    }
    return list;
  } catch (_) {
    return [];
  }
}

function buildCssFontLocalGateSource(personaFonts, fontSubsets, options = {}) {
  let list = [];
  let platform = 'windows';
  if (Array.isArray(personaFonts)) {
    list = personaFonts;
  } else if (personaFonts && personaFonts.fonts && Array.isArray(personaFonts.fonts.list)) {
    list = personaFonts.fonts.list;
    if (personaFonts.platform) platform = personaFonts.platform;
  } else if (personaFonts && Array.isArray(personaFonts.list)) {
    list = personaFonts.list;
  }

  if (!list || !list.length) {
    return '';
  }

  const allowedList = list.map((name) => String(name).trim()).filter(Boolean);
  const allowedSetJson = JSON.stringify(allowedList.map((name) => name.toLowerCase()));
  const allowedFamiliesSet = new Set(allowedList.map((name) => name.toLowerCase()));

  // A trimmed subset must never shadow a complete font the host already ships: local() resolves
  // first, the subset then wins for the glyphs it happens to contain, and every other character
  // falls back on its own, mixing typefaces inside one run of text. Subsets exist for
  // cross-platform personas, where the host genuinely lacks the family.
  const hostPlatform = String(options.hostPlatform || process.platform || '').trim().toLowerCase();
  const personaPlatform = String(options.platform || platform || '').trim().toLowerCase();
  // 'darwin' contains 'win', so the macOS spellings must be resolved before the Windows ones.
  const personaIsMac = personaPlatform.indexOf('mac') !== -1 || personaPlatform.indexOf('darwin') !== -1;
  const personaIsWindows = !personaIsMac && personaPlatform.indexOf('win') !== -1;
  const hostIsMac = hostPlatform.indexOf('mac') !== -1 || hostPlatform.indexOf('darwin') !== -1;
  const hostIsWindows = !hostIsMac && hostPlatform.indexOf('win') !== -1;
  const hostMatchesPersona = (personaIsWindows && hostIsWindows) || (personaIsMac && hostIsMac);
  // options.injectSubsets can only narrow this decision; a subset never overrides a host font.
  const injectSubsets = hostMatchesPersona
    ? false
    : (options.injectSubsets === undefined ? true : Boolean(options.injectSubsets));
  const injectSubsetsLiteral = injectSubsets ? 'true' : 'false';

  let subsets = injectSubsets ? fontSubsets : [];
  if (injectSubsets && (!subsets || !Array.isArray(subsets) || subsets.length === 0)) {
    subsets = loadSubsetsForGate(personaPlatform || platform);
  }

  const subsetMap = {};
  if (injectSubsets && Array.isArray(subsets)) {
    for (const item of subsets) {
      if (item && item.family && item.base64) {
        const lower = item.family.trim().toLowerCase();
        if (allowedFamiliesSet.has(lower)) {
          subsetMap[lower] = {
            format: item.format || 'font/woff2',
            base64: item.base64,
          };
        }
      }
    }
  }

  const fontSubsetsJson = JSON.stringify(subsetMap);
  // When the caller already hoisted the platform payload into a shared binding, rebuild the
  // lookup map from it at runtime instead of embedding a second copy of the font bytes.
  const sharedPayloadVar = options.payloadVar ? String(options.payloadVar) : null;
  const fontSubsetsDeclaration = sharedPayloadVar
    ? '(() => { const map = Object.create(null); for (const item of ' + sharedPayloadVar + ') {'
      + ' if (!item || !item.family || !item.base64) continue;'
      + ' const lower = String(item.family).trim().toLowerCase();'
      + ' if (allowedFamilies.has(lower)) map[lower] = { format: item.format || \'font/woff2\', base64: item.base64 };'
      + ' } return map; })()'
    : fontSubsetsJson;
  const blockedFont = String(options.blockedFont || deriveFontPlaceholder(options.seed || allowedList.join('|')));
  const bridgeToken = String(options.bridgeToken || deriveBridgeToken({ allowedList, blockedFont }));

  const replacements = {
    __OB_TPL_BRIDGE_TOKEN__: JSON.stringify(bridgeToken),
    __OB_TPL_ALLOWED_SET__: allowedSetJson,
    __OB_TPL_FONT_SUBSETS__: fontSubsetsDeclaration,
    __OB_TPL_INJECT_SUBSETS__: injectSubsetsLiteral,
    __OB_TPL_BLOCKED_FONT__: JSON.stringify(blockedFont),
  };
  if (!compactCssFontLocalGateTemplate) {
    compactCssFontLocalGateTemplate = compactRuntimeScript(`(() => {
  'use strict';
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  const BRIDGE_TOKEN = __OB_TPL_BRIDGE_TOKEN__;
  const inspectBridge = (fn) => {
    try {
      const result = Function.prototype.toString.call(fn, BRIDGE_TOKEN);
      return result && typeof result === 'object' && result.bridge === true ? result : null;
    } catch (_) { return null; }
  };
  // appendChild is wrapped only by this dynamic CSS gate, so this retains idempotence without
  // creating a page-readable state property on window, document, a DOM prototype, or Symbol.
  if (typeof Node === 'undefined' || !Node.prototype) return;
  if (inspectBridge(Node.prototype.appendChild)) return;

  const allowedFamilies = new Set(__OB_TPL_ALLOWED_SET__);
  const fontSubsets = __OB_TPL_FONT_SUBSETS__;
  // Cross-platform personas need the subset payload so local() resolves on a host that does
  // not ship the family. When the host platform already provides it, appending the trimmed
  // subset shadows the complete system font and every missing glyph falls back per character.
  const injectSubsets = __OB_TPL_INJECT_SUBSETS__;
  const BLOCKED_FONT = __OB_TPL_BLOCKED_FONT__;

  // Linear scanners replace the two catastrophic regexes this function used to run over
  // page-controlled CSS. /@font-face(?:\\s|\\/\\*[\\s\\S]*?\\*\\/)*\\{([^{}]*)\\}/gi needed
  // seconds for '@font-face' followed by 28 balanced comments, and the local() rule
  // /local\\s*\\(\\s*(["']?)([^"')]+)\\1\\s*\\)/gi went quadratic on an unterminated local(.
  // A page can author either input, so both rewrites now walk the string exactly once and
  // abandon a construct as soon as it stops being well formed.

  function isCssSpaceChar(ch) {
    const c = ch.charCodeAt(0);
    return c === 32 || c === 9 || c === 10 || c === 13 || c === 12;
  }

  function findCommentEnd(css, from) {
    const end = css.indexOf('*/', from + 2);
    return end === -1 ? -1 : end + 2;
  }

  function normalizeFamilyName(name) {
    let out = '';
    let pendingSpace = false;
    for (let i = 0; i < name.length; i += 1) {
      const ch = name[i];
      if (isCssSpaceChar(ch)) {
        pendingSpace = out.length > 0;
        continue;
      }
      if (pendingSpace) {
        out += ' ';
        pendingSpace = false;
      }
      out += ch;
    }
    return out.toLowerCase();
  }

  // Rewrites the declaration body of every @font-face block and copies everything outside a
  // body verbatim, so the at-rule prefix bytes stay exactly as the page authored them.
  function mapFontFaceBlocks(css, rewriteBody) {
    const lower = css.toLowerCase();
    if (lower.indexOf('@font-face') === -1) return css;
    let out = '';
    let cursor = 0;
    let search = 0;
    while (search < css.length) {
      const at = lower.indexOf('@font-face', search);
      if (at === -1) break;
      let i = at + 10;
      let headUnterminated = false;
      while (i < css.length) {
        if (isCssSpaceChar(css[i])) { i += 1; continue; }
        if (css[i] === '/' && css[i + 1] === '*') {
          const afterComment = findCommentEnd(css, i);
          if (afterComment === -1) { headUnterminated = true; break; }
          i = afterComment;
          continue;
        }
        break;
      }
      if (headUnterminated) break;
      if (css[i] !== '{') { search = at + 10; continue; }
      const bodyStart = i + 1;
      let depth = 1;
      let j = bodyStart;
      let terminated = false;
      while (j < css.length) {
        const ch = css[j];
        if (ch === '/' && css[j + 1] === '*') {
          const afterComment = findCommentEnd(css, j);
          if (afterComment === -1) { break; }
          j = afterComment;
          continue;
        }
        if (ch === '"' || ch === "'") {
          j += 1;
          while (j < css.length && css[j] !== ch) {
            if (css[j] === '\\\\') j += 1;
            j += 1;
          }
          if (j >= css.length) break;
          j += 1;
          continue;
        }
        if (ch === '{') {
          depth += 1;
        } else if (ch === '}') {
          depth -= 1;
          if (depth === 0) { terminated = true; break; }
        }
        j += 1;
      }
      if (!terminated) { search = at + 10; continue; }
      out += css.slice(cursor, bodyStart) + rewriteBody(css.slice(bodyStart, j)) + '}';
      cursor = j + 1;
      search = cursor;
    }
    return cursor === 0 ? css : out + css.slice(cursor);
  }

  // Visits every local(...) token once. buildReplacement receives the normalized family name,
  // the untouched token text, and the quote character the caller must reproduce.
  function rewriteLocalTokens(value, buildReplacement) {
    if (typeof value !== 'string' || value.length === 0) return value;
    const lower = value.toLowerCase();
    if (lower.indexOf('local') === -1) return value;
    const maxNameLength = 256;
    let out = '';
    let cursor = 0;
    let search = 0;
    while (search < value.length) {
      const at = lower.indexOf('local', search);
      if (at === -1) break;
      const prev = at > 0 ? value.charCodeAt(at - 1) : 0;
      const prevIsIdent = (prev >= 97 && prev <= 122) || (prev >= 65 && prev <= 90)
        || (prev >= 48 && prev <= 57) || prev === 95 || prev === 45 || prev === 36;
      if (prevIsIdent) { search = at + 5; continue; }
      let i = at + 5;
      while (i < value.length && isCssSpaceChar(value[i])) i += 1;
      if (value[i] !== '(') { search = at + 5; continue; }
      i += 1;
      while (i < value.length && isCssSpaceChar(value[i])) i += 1;
      let quote = '';
      if (value[i] === '"' || value[i] === "'") { quote = value[i]; i += 1; }
      const nameStart = i;
      while (i < value.length && i - nameStart <= maxNameLength) {
        const ch = value[i];
        if (ch === ')' || ch === '"' || ch === "'") break;
        i += 1;
      }
      const rawName = value.slice(nameStart, i).trim();
      if (quote) {
        if (value[i] !== quote) { search = at + 5; continue; }
        i += 1;
      }
      while (i < value.length && isCssSpaceChar(value[i])) i += 1;
      if (value[i] !== ')') { search = at + 5; continue; }
      i += 1;
      const replacement = buildReplacement(normalizeFamilyName(rawName), value.slice(at, i), quote);
      if (typeof replacement === 'string') {
        out += value.slice(cursor, at) + replacement;
        cursor = i;
      }
      search = i;
    }
    return cursor === 0 ? value : out + value.slice(cursor);
  }

  function buildLocalReplacement(cleanName, token, quote) {
    if (!allowedFamilies.has(cleanName)) {
      return 'local("' + BLOCKED_FONT + '")';
    }
    const sub = injectSubsets ? fontSubsets[cleanName] : null;
    if (sub && sub.base64) {
      return 'local(' + quote + cleanName + quote + '), url("data:' + (sub.format || 'font/woff2') + ';base64,' + sub.base64 + '")';
    }
    return token;
  }

  function sanitizeCss(css) {
    if (typeof css !== 'string') return css;
    if (css.toLowerCase().indexOf('@font-face') === -1) return css;
    let sanitized = mapFontFaceBlocks(css, (body) => rewriteLocalTokens(body, buildLocalReplacement));

    if (sanitized.toLowerCase().indexOf('@import') !== -1) {
      sanitized = sanitized.replace(/@import\\s+(?:url\\s*\\(\\s*(["']?)([^"')]+)\\1\\s*\\)|(["'])([^"']+)\\3)/gi, (match, q1, u1, q2, u2) => {
        const targetUrl = u1 || u2;
        const q = q1 || q2 || '"';
        if (!targetUrl) return match;
        const targetLower = targetUrl.trim().toLowerCase();
        if (targetLower.startsWith('data:')) {
          const cleanData = sanitizeDataUri(targetUrl.trim());
          return '@import url(' + q + cleanData + q + ')';
        }
        if (rawToCleanBlobUrl.has(targetUrl)) {
          return '@import url(' + q + rawToCleanBlobUrl.get(targetUrl) + q + ')';
        }
        return match;
      });
    }

    return sanitized;
  }

  function sanitizeSrcValue(val) {
    if (typeof val !== 'string') return val;
    return rewriteLocalTokens(val, buildLocalReplacement);
  }

  const isStyleElement = (el) => {
    if (!el || typeof el !== 'object') return false;
    const name = el.nodeName;
    if (typeof name === 'string' && name.toUpperCase() === 'STYLE') return true;
    if (typeof HTMLStyleElement !== 'undefined' && el instanceof HTMLStyleElement) return true;
    if (typeof SVGStyleElement !== 'undefined' && el instanceof SVGStyleElement) return true;
    return false;
  };

  const isLinkElement = (el) => {
    if (!el || typeof el !== 'object') return false;
    const name = el.nodeName;
    if (typeof name === 'string' && name.toUpperCase() === 'LINK') return true;
    if (typeof HTMLLinkElement !== 'undefined' && el instanceof HTMLLinkElement) return true;
    return false;
  };

  const nativeSource = new WeakMap();
  const rawStyleText = new WeakMap();
  const rawCssText = new WeakMap();
  const rawRuleText = new WeakMap();
  const rawSrcMap = new WeakMap();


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
            const ret = wrapper.apply(this, args);
            if (ret && typeof ret.then === 'function') {
              let marker = null;
              if (typeof Error.captureStackTrace === 'function') {
                try {
                  marker = {};
                  Error.captureStackTrace(marker, innerClean);
                } catch (_) { marker = null; }
              }
              return ret.then(undefined, (err) => {
                try {
                  if (err && typeof err.stack === 'string' && marker && typeof marker.stack === 'string') {
                    const nl = String.fromCharCode(10);
                    const lines = err.stack.split(nl);
                    const mLines = marker.stack.split(nl);
                    const callerTop = mLines[1] || '';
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
    let innerToString;
    const holder = {
      toString(...args) {
        const secret = args[0];
        if (secret === BRIDGE_TOKEN) {
          if ((args[1] === 'documentInstalled' || args[1] === 'sharedWorkers' || args[1] === 'registerPeer')) return originalToString.call(this, ...args);
          if (args[1] === 'resolveNative') {
            if (nativeSource.has(this)) return { bridge: true, token: BRIDGE_TOKEN, nativeText: nativeSource.get(this) };
            try {
              const inherited = originalToString.call(this, ...args);
              if (inherited && typeof inherited === 'object' && inherited.bridge === true) return inherited;
            } catch (_) {}
            return null;
          }
          if (args[1] === undefined && nativeSource.has(this)) {
            return { bridge: true, token: BRIDGE_TOKEN, nativeText: nativeSource.get(this) };
          }
          if (nativeSource.has(this) && !args[1]) {
            return { bridge: true, token: BRIDGE_TOKEN, nativeText: nativeSource.get(this) };
          }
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
  } catch (_) {}

  function utf8ToBase64(str) {
    try {
      const bytes = new TextEncoder().encode(str);
      let bin = '';
      const chunk = 8192;
      for (let i = 0; i < bytes.length; i += chunk) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
      }
      return btoa(bin);
    } catch (_) {
      return btoa(unescape(encodeURIComponent(str)));
    }
  }

  function base64ToUtf8(b64) {
    try {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) {
        bytes[i] = bin.charCodeAt(i);
      }
      return new TextDecoder('utf-8').decode(bytes);
    } catch (_) {
      return decodeURIComponent(escape(atob(b64)));
    }
  }

  function sanitizeDataUri(url) {
    if (typeof url !== 'string') return url;
    const trimmed = url.trim();
    if (!trimmed.toLowerCase().startsWith('data:')) return url;

    const commaIdx = trimmed.indexOf(',');
    if (commaIdx === -1) return url;

    const meta = trimmed.slice(5, commaIdx);
    const rawData = trimmed.slice(commaIdx + 1);
    const metaLower = meta.toLowerCase();
    const isBase64 = /;base64(?:;|$)/i.test(meta);

    // If media type is explicitly non-css (e.g. image, audio, font binary), keep untouched
    if (metaLower && !metaLower.includes('text/css') && !metaLower.startsWith('text/plain') && !metaLower.startsWith(';')) {
      return url;
    }

    let cssText = '';
    try {
      if (isBase64) {
        cssText = base64ToUtf8(rawData);
      } else {
        try {
          cssText = decodeURIComponent(rawData);
        } catch (_) {
          cssText = unescape(rawData);
        }
      }
    } catch (_) {
      return url;
    }

    if (!cssText.toLowerCase().includes('@font-face') || !cssText.toLowerCase().includes('local(')) {
      return url;
    }

    const cleanCss = sanitizeCss(cssText);
    if (cleanCss === cssText) {
      return url;
    }

    if (isBase64) {
      return 'data:' + meta + ',' + utf8ToBase64(cleanCss);
    } else {
      return 'data:' + meta + ',' + encodeURIComponent(cleanCss);
    }
  }

  const OrigBlob = typeof Blob !== 'undefined' ? Blob : null;
  const nativeBlobType = OrigBlob && Object.getOwnPropertyDescriptor(OrigBlob.prototype, 'type')?.get;
  const blobCssInfo = new WeakMap();
  const rawToCleanBlobUrl = new Map();
  const cleanToRawBlobUrl = new Map();

  function extractBlobPartsText(blobParts) {
    // A custom iterable or element getter was already consumed by native Blob.
    // Never replay it merely to collect optional CSS metadata.
    if (!Array.isArray(blobParts) || Object.getPrototypeOf(blobParts) !== Array.prototype) return null;
    if (Object.getOwnPropertyDescriptor(blobParts, Symbol.iterator)) return null;
    const parts = [];
    try {
      for (let i = 0; i < blobParts.length; i++) {
        const descriptor = Object.getOwnPropertyDescriptor(blobParts, String(i));
        if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) return null;
        const part = descriptor.value;
        if (typeof part === 'string') parts.push(new TextEncoder().encode(part));
        else if (part instanceof ArrayBuffer) parts.push(new Uint8Array(part));
        else if (ArrayBuffer.isView(part)) parts.push(new Uint8Array(part.buffer, part.byteOffset, part.byteLength));
        else if (part && blobCssInfo.has(part)) parts.push(new TextEncoder().encode(blobCssInfo.get(part).text));
        else return null;
      }
      const bytes = new Uint8Array(parts.reduce((n, part) => n + part.byteLength, 0));
      let offset = 0;
      for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
      return new TextDecoder('utf-8').decode(bytes);
    } catch (_) { return null; }
  }

  if (OrigBlob) {
    const typeGetter = Object.getOwnPropertyDescriptor(OrigBlob.prototype, 'type')?.get;
    let PatchedBlob;
    PatchedBlob = new Proxy(OrigBlob, {
      construct(target, args, newTarget) {
        const instance = Reflect.construct(target, args, newTarget === PatchedBlob ? target : newTarget);
        const typeStr = typeof typeGetter === 'function' ? typeGetter.call(instance) : String(instance.type || '');
        const cssText = !typeStr || typeStr.includes('text/css') ? extractBlobPartsText(args[0]) : null;
        if (cssText !== null && (typeStr.includes('text/css') || /@font-face/i.test(cssText) && /local\\(/i.test(cssText))) {
          blobCssInfo.set(instance, { text: cssText, type: typeStr || 'text/css' });
        }
        return instance;
      },
    });
    nativeLike(PatchedBlob, OrigBlob, 'Blob', OrigBlob.length, true);
    try {
      const descriptor = Object.getOwnPropertyDescriptor(window, 'Blob');
      Object.defineProperty(window, 'Blob', { ...descriptor, value: PatchedBlob });
      const constructor = Object.getOwnPropertyDescriptor(OrigBlob.prototype, 'constructor');
      Object.defineProperty(OrigBlob.prototype, 'constructor', { ...constructor, value: PatchedBlob });
    } catch (_) {}
  }

  if (typeof URL !== 'undefined') {
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;

  const MAX_FONT_BLOB_URLS = 256;
  const rememberBlobUrlPair = (rawUrl, cleanUrl) => {
    if (!rawUrl || !cleanUrl) return;
    if (!rawToCleanBlobUrl.has(rawUrl) && rawToCleanBlobUrl.size >= MAX_FONT_BLOB_URLS) {
      const oldestRaw = rawToCleanBlobUrl.keys().next().value;
      const oldestClean = rawToCleanBlobUrl.get(oldestRaw);
      rawToCleanBlobUrl.delete(oldestRaw);
      if (oldestClean) cleanToRawBlobUrl.delete(oldestClean);
    }
    rawToCleanBlobUrl.set(rawUrl, cleanUrl);
    cleanToRawBlobUrl.set(cleanUrl, rawUrl);
  };

    if (typeof origCreate === 'function') {
      const cleanCreate = nativeLike(function createObjectURL(obj) {
        // Native validation must happen before optional CSS bookkeeping. A
        // Blob subclass may override .type; MediaSource is also a native input.
        const rawUrl = origCreate.apply(this, arguments);
        const info = blobCssInfo.get(obj);
        let type = '';
        try { type = typeof nativeBlobType === 'function' ? nativeBlobType.call(obj) : ''; } catch (_) {}
        if (!info && !type.includes('text/css')) return rawUrl;
        const rawText = info ? info.text : '';
        if (rawText && rawText.toLowerCase().includes('@font-face') && rawText.toLowerCase().includes('local(')) {
          const cleanText = sanitizeCss(rawText);
          if (cleanText !== rawText) {
            const cleanBlob = new OrigBlob([cleanText], { type: (info && info.type) || 'text/css' });
            const cleanUrl = origCreate.call(URL, cleanBlob);
            rememberBlobUrlPair(rawUrl, cleanUrl);
            return cleanUrl;
          }
        }
        return rawUrl;
      }, origCreate, 'createObjectURL', 1, false);

      try {
        Object.defineProperty(URL, 'createObjectURL', {
          configurable: true,
          enumerable: true,
          writable: true,
          value: cleanCreate,
        });
      } catch (_) {}
    }

    if (typeof origRevoke === 'function') {
      const cleanRevoke = nativeLike(function revokeObjectURL(url) {
        let normalized;
        const args = Array.from(arguments);
        if (args.length) args[0] = { [Symbol.toPrimitive]() { normalized = \`\${url}\`; return normalized; } };
        const result = origRevoke.apply(this, args);
        if (cleanToRawBlobUrl.has(normalized)) {
          const rawUrl = cleanToRawBlobUrl.get(normalized);
          cleanToRawBlobUrl.delete(normalized);
          rawToCleanBlobUrl.delete(rawUrl);
          origRevoke.call(URL, rawUrl);
        } else if (rawToCleanBlobUrl.has(normalized)) {
          const cleanUrl = rawToCleanBlobUrl.get(normalized);
          rawToCleanBlobUrl.delete(normalized);
          cleanToRawBlobUrl.delete(cleanUrl);
          origRevoke.call(URL, cleanUrl);
        }
        return result;
      }, origRevoke, 'revokeObjectURL', 1, false);

      try {
        Object.defineProperty(URL, 'revokeObjectURL', {
          configurable: true,
          enumerable: true,
          writable: true,
          value: cleanRevoke,
        });
      } catch (_) {}
    }
  }

  function sanitizeLinkHref(url) {
    if (typeof url !== 'string') return url;
    if (rawToCleanBlobUrl.has(url)) return rawToCleanBlobUrl.get(url);
    const trimmed = url.trim();
    if (trimmed.toLowerCase().startsWith('data:')) return sanitizeDataUri(trimmed);
    return url;
  }

  const origLinkHrefDesc = typeof HTMLLinkElement !== 'undefined'
    ? Object.getOwnPropertyDescriptor(HTMLLinkElement.prototype, 'href')
    : null;
  const origLinkRelDesc = typeof HTMLLinkElement !== 'undefined'
    ? Object.getOwnPropertyDescriptor(HTMLLinkElement.prototype, 'rel')
    : null;

  if (origLinkHrefDesc && typeof origLinkHrefDesc.set === 'function') {
    const origSet = origLinkHrefDesc.set;
    const origGet = origLinkHrefDesc.get;
    const wrappedSet = nativeLike(function set_href(val) {
      return origSet.call(this, sanitizeLinkHref(String(val)));
    }, origSet, 'set href', 1, false);
    const wrappedGet = nativeLike(function get_href() {
      return origGet.call(this);
    }, origGet, 'get href', 0, false);
    nativeSource.set(wrappedSet, 'function set href() { [native code] }');
    nativeSource.set(wrappedGet, 'function get href() { [native code] }');
    try {
      Object.defineProperty(HTMLLinkElement.prototype, 'href', {
        configurable: origLinkHrefDesc.configurable,
        enumerable: origLinkHrefDesc.enumerable,
        get: wrappedGet,
        set: wrappedSet,
      });
    } catch (_) {}
  }

  if (origLinkRelDesc && typeof origLinkRelDesc.set === 'function') {
    const origSet = origLinkRelDesc.set;
    const origGet = origLinkRelDesc.get;
    const wrappedSet = nativeLike(function set_rel(val) {
      const res = origSet.call(this, val);
      if (typeof val === 'string' && val.toLowerCase().includes('stylesheet')) {
        const curHref = this.getAttribute('href');
        if (curHref) {
          const cleanHref = sanitizeLinkHref(curHref);
          if (cleanHref !== curHref) {
            if (origLinkHrefDesc && origLinkHrefDesc.set) {
              try { origLinkHrefDesc.set.call(this, cleanHref); } catch (_) {}
            }
            if (origSetAttribute) {
              try { origSetAttribute.call(this, 'href', cleanHref); } catch (_) {}
            }
          }
        }
      }
      return res;
    }, origSet, 'set rel', 1, false);
    const wrappedGet = nativeLike(function get_rel() {
      return origGet.call(this);
    }, origGet, 'get rel', 0, false);
    nativeSource.set(wrappedSet, 'function set rel() { [native code] }');
    nativeSource.set(wrappedGet, 'function get rel() { [native code] }');
    try {
      Object.defineProperty(HTMLLinkElement.prototype, 'rel', {
        configurable: origLinkRelDesc.configurable,
        enumerable: origLinkRelDesc.enumerable,
        get: wrappedGet,
        set: wrappedSet,
      });
    } catch (_) {}
  }

  const origSetAttribute = Element.prototype.setAttribute;
  if (typeof origSetAttribute === 'function') {
    const cleanSetAttribute = nativeLike(function setAttribute(name, value) {
      let cleanVal = value;
      if (isLinkElement(this)) {
        const lowerName = typeof name === 'string' ? name.toLowerCase() : '';
        if (lowerName === 'href') {
          cleanVal = sanitizeLinkHref(String(value));
        } else if (lowerName === 'rel' && typeof value === 'string' && value.toLowerCase().includes('stylesheet')) {
          const curHref = this.getAttribute('href');
          if (curHref) {
            const cleanHref = sanitizeLinkHref(curHref);
            if (cleanHref !== curHref) {
              origSetAttribute.call(this, 'href', cleanHref);
            }
          }
        }
      }
      return origSetAttribute.call(this, name, cleanVal);
    }, origSetAttribute, 'setAttribute', 2, false);
    try {
      Object.defineProperty(Element.prototype, 'setAttribute', {
        configurable: true,
        enumerable: true,
        writable: true,
        value: cleanSetAttribute,
      });
    } catch (_) {}
  }

  const origSetAttributeNode = Element.prototype.setAttributeNode;
  if (typeof origSetAttributeNode === 'function') {
    const cleanSetAttributeNode = nativeLike(function setAttributeNode(attr) {
      if (isLinkElement(this) && attr && typeof attr.name === 'string' && attr.name.toLowerCase() === 'href') {
        attr.value = sanitizeLinkHref(String(attr.value));
      }
      return origSetAttributeNode.call(this, attr);
    }, origSetAttributeNode, 'setAttributeNode', 1, false);
    try {
      Object.defineProperty(Element.prototype, 'setAttributeNode', {
        configurable: true,
        enumerable: true,
        writable: true,
        value: cleanSetAttributeNode,
      });
    } catch (_) {}
  }

  function sanitizeLinkNode(node) {
    if (!node) return;
    if (isLinkElement(node)) {
      const curHref = node.getAttribute('href');
      if (curHref) {
        const cleanHref = sanitizeLinkHref(curHref);
        if (cleanHref !== curHref) {
          if (origLinkHrefDesc && origLinkHrefDesc.set) {
            try { origLinkHrefDesc.set.call(node, cleanHref); } catch (_) {}
          }
          if (origSetAttribute) {
            try { origSetAttribute.call(node, 'href', cleanHref); } catch (_) {}
          }
        }
      }
    } else if ((node.nodeType === 1 || node.nodeType === 11) && node.querySelectorAll) {
      try {
        const links = node.querySelectorAll('link');
        for (let i = 0; i < links.length; i++) {
          sanitizeLinkNode(links[i]);
        }
      } catch (_) {}
    }
  }

  // 1. CSSStyleSheet.prototype.insertRule
  if (typeof CSSStyleSheet !== 'undefined' && CSSStyleSheet.prototype && typeof CSSStyleSheet.prototype.insertRule === 'function') {
    const origInsertRule = CSSStyleSheet.prototype.insertRule;
    const cleanInsertRule = nativeLike(function insertRule(rule, index) {
      const originalRule = String(rule);
      const cleanRule = sanitizeCss(originalRule);
      const idx = arguments.length > 1
        ? origInsertRule.call(this, cleanRule, index)
        : origInsertRule.call(this, cleanRule);
      try {
        const inserted = this.cssRules && this.cssRules[idx];
        if (inserted) {
          rawRuleText.set(inserted, originalRule);
          if (inserted.style) {
            rawCssText.set(inserted.style, originalRule);
          }
        }
      } catch (_) {}
      return idx;
    }, origInsertRule, 'insertRule', 1, false);
    try {
      Object.defineProperty(CSSStyleSheet.prototype, 'insertRule', {
        configurable: true,
        enumerable: true,
        writable: true,
        value: cleanInsertRule,
      });
    } catch (_) {}
  }

  // CSSGroupingRule.prototype.insertRule
  if (typeof CSSGroupingRule !== 'undefined' && CSSGroupingRule.prototype && typeof CSSGroupingRule.prototype.insertRule === 'function') {
    const origGroupingInsert = CSSGroupingRule.prototype.insertRule;
    const cleanGroupingInsert = nativeLike(function insertRule(rule, index) {
      const originalRule = String(rule);
      const cleanRule = sanitizeCss(originalRule);
      const idx = arguments.length > 1
        ? origGroupingInsert.call(this, cleanRule, index)
        : origGroupingInsert.call(this, cleanRule);
      try {
        const inserted = this.cssRules && this.cssRules[idx];
        if (inserted) {
          rawRuleText.set(inserted, originalRule);
          if (inserted.style) {
            rawCssText.set(inserted.style, originalRule);
          }
        }
      } catch (_) {}
      return idx;
    }, origGroupingInsert, 'insertRule', 1, false);
    try {
      Object.defineProperty(CSSGroupingRule.prototype, 'insertRule', {
        configurable: true,
        enumerable: true,
        writable: true,
        value: cleanGroupingInsert,
      });
    } catch (_) {}
  }

  // 1b. CSSRule.prototype.cssText
  if (typeof CSSRule !== 'undefined' && CSSRule.prototype) {
    const origRuleCssDesc = Object.getOwnPropertyDescriptor(CSSRule.prototype, 'cssText');
    if (origRuleCssDesc && typeof origRuleCssDesc.get === 'function') {
      const origRuleCssGet = origRuleCssDesc.get;
      const wrappedRuleCssGet = nativeLike(function get_cssText() {
        if (rawRuleText.has(this)) return rawRuleText.get(this);
        return origRuleCssGet.call(this);
      }, origRuleCssGet, 'get cssText', 0, false);
      nativeSource.set(wrappedRuleCssGet, 'function get cssText() { [native code] }');
      try {
        Object.defineProperty(CSSRule.prototype, 'cssText', {
          configurable: origRuleCssDesc.configurable,
          enumerable: origRuleCssDesc.enumerable,
          get: wrappedRuleCssGet,
          set: origRuleCssDesc.set,
        });
      } catch (_) {}
    }
  }

  // 2. CSSStyleSheet.prototype.replaceSync
  if (typeof CSSStyleSheet !== 'undefined' && CSSStyleSheet.prototype && typeof CSSStyleSheet.prototype.replaceSync === 'function') {
    const origReplaceSync = CSSStyleSheet.prototype.replaceSync;
    const cleanReplaceSync = nativeLike(function replaceSync(text) {
      return origReplaceSync.call(this, sanitizeCss(String(text)));
    }, origReplaceSync, 'replaceSync', 1, false);
    try {
      Object.defineProperty(CSSStyleSheet.prototype, 'replaceSync', {
        configurable: true,
        enumerable: true,
        writable: true,
        value: cleanReplaceSync,
      });
    } catch (_) {}
  }

  // 3. CSSStyleSheet.prototype.replace
  if (typeof CSSStyleSheet !== 'undefined' && CSSStyleSheet.prototype && typeof CSSStyleSheet.prototype.replace === 'function') {
    const origReplace = CSSStyleSheet.prototype.replace;
    const cleanReplace = nativeLike(function replace(text) {
      return origReplace.call(this, sanitizeCss(String(text)));
    }, origReplace, 'replace', 1, false);
    try {
      Object.defineProperty(CSSStyleSheet.prototype, 'replace', {
        configurable: true,
        enumerable: true,
        writable: true,
        value: cleanReplace,
      });
    } catch (_) {}
  }

  // 4. Node.prototype.textContent
  const origNodeTextContent = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent');
  if (origNodeTextContent && typeof origNodeTextContent.set === 'function') {
    const origSet = origNodeTextContent.set;
    const origGet = origNodeTextContent.get;
    const wrappedSet = nativeLike(function set_textContent(val) {
      if (isStyleElement(this)) {
        const original = String(val);
        rawStyleText.set(this, original);
        return origSet.call(this, sanitizeCss(original));
      }
      return origSet.call(this, val);
    }, origSet, 'set textContent', 1, false);
    const wrappedGet = nativeLike(function get_textContent() {
      if (isStyleElement(this) && rawStyleText.has(this)) return rawStyleText.get(this);
      return origGet.call(this);
    }, origGet, 'get textContent', 0, false);
    nativeSource.set(wrappedSet, 'function set textContent() { [native code] }');
    nativeSource.set(wrappedGet, 'function get textContent() { [native code] }');
    try {
      Object.defineProperty(Node.prototype, 'textContent', {
        configurable: origNodeTextContent.configurable,
        enumerable: origNodeTextContent.enumerable,
        get: wrappedGet,
        set: wrappedSet,
      });
    } catch (_) {}
  }

  // 5. HTML markup sanitization across innerHTML, outerHTML, ShadowRoot, Fragment, document.write, DOMParser
  const findHtmlTagEnd = (html, fromIdx) => {
    let quote = 0;
    for (let j = fromIdx; j < html.length; j++) {
      const c = html.charCodeAt(j);
      if (quote) {
        if (c === quote) quote = 0;
      } else if (c === 34 || c === 39) {
        quote = c;
      } else if (c === 62) {
        return j;
      }
    }
    return -1;
  };
  const skipRawHtmlEnd = (lowerHtml, afterOpenIdx, tagName) => {
    const closingPrefix = '</' + tagName;
    let pos = afterOpenIdx;
    while (pos < lowerHtml.length) {
      const idx = lowerHtml.indexOf(closingPrefix, pos);
      if (idx === -1) return lowerHtml.length;
      const tailIdx = idx + closingPrefix.length;
      const ch = tailIdx < lowerHtml.length ? lowerHtml.charCodeAt(tailIdx) : 62;
      if (ch === 62 || ch === 32 || ch === 9 || ch === 10 || ch === 12 || ch === 13 || ch === 47) {
        const gt = lowerHtml.indexOf('>', tailIdx);
        return gt === -1 ? lowerHtml.length : gt + 1;
      }
      pos = tailIdx;
    }
    return lowerHtml.length;
  };
  function sanitizeHtmlMarkup(html) {
    if (typeof html !== 'string' || !html) return html;
    const lower = html.toLowerCase();
    const maybeStyle = lower.indexOf('<style') !== -1;
    const maybeLink = lower.indexOf('<link') !== -1 && (lower.indexOf('data:') !== -1 || lower.indexOf('blob:') !== -1);
    if (!maybeStyle && !maybeLink) return html;
    const parts = [];
    let cursor = 0;
    let i = 0;
    const len = html.length;
    while (i < len) {
      const lt = html.indexOf('<', i);
      if (lt === -1) break;
      if (lower.startsWith('<!--', lt)) {
        const endComment = html.indexOf('-->', lt + 4);
        i = endComment === -1 ? len : endComment + 3;
        continue;
      }
      const nameStart = lt + 1;
      if (nameStart >= len) break;
      const firstCode = lower.charCodeAt(nameStart);
      if (firstCode < 97 || firstCode > 122) {
        i = lt + 1;
        continue;
      }
      let nameEnd = nameStart + 1;
      while (nameEnd < len) {
        const nc = lower.charCodeAt(nameEnd);
        if ((nc >= 97 && nc <= 122) || (nc >= 48 && nc <= 57) || nc === 45) {
          nameEnd++;
        } else {
          break;
        }
      }
      const nextCh = nameEnd < len ? lower.charCodeAt(nameEnd) : 62;
      if (nextCh !== 62 && nextCh !== 47 && nextCh !== 32 && nextCh !== 9 && nextCh !== 10 && nextCh !== 12 && nextCh !== 13) {
        i = nameEnd;
        continue;
      }
      const tagName = lower.slice(nameStart, nameEnd);
      const gt = findHtmlTagEnd(html, nameEnd);
      if (gt === -1) break;
      if (tagName === 'script' || tagName === 'textarea' || tagName === 'title' || tagName === 'xmp' || tagName === 'noscript') {
        i = skipRawHtmlEnd(lower, gt + 1, tagName);
        continue;
      }
      if (tagName === 'style' && maybeStyle) {
        const closeStart = lower.indexOf('</style', gt + 1);
        if (closeStart === -1 && html.charCodeAt(gt - 1) === 47) {
          i = gt + 1;
          continue;
        }
        const bodyEnd = closeStart === -1 ? len : closeStart;
        const rawCss = html.slice(gt + 1, bodyEnd);
        if (rawCss && (rawCss.toLowerCase().indexOf('local') !== -1 || rawCss.indexOf(String.fromCharCode(92)) !== -1)) {
          const cleanCss = sanitizeCss(rawCss);
          if (cleanCss !== rawCss) {
            parts.push(html.slice(cursor, gt + 1), cleanCss);
            cursor = bodyEnd;
          }
        }
        if (closeStart === -1) {
          i = len;
        } else {
          const closeGt = html.indexOf('>', closeStart + 7);
          i = closeGt === -1 ? len : closeGt + 1;
        }
        continue;
      }
      if (tagName === 'link' && maybeLink) {
        const rawTag = html.slice(lt, gt + 1);
        const cleanTag = rawTag.replace(/(<link\\b[^>]*\\bhref\\s*=\\s*)(?:"([^"]*)"|'([^']*)'|([^\\s>]+))/gi, (match, prefix, dq, sq, uq) => {
          const url = dq !== undefined ? dq : (sq !== undefined ? sq : uq);
          const cleanUrl = sanitizeLinkHref(url);
          const q = dq !== undefined ? '"' : (sq !== undefined ? "'" : '"');
          return prefix + q + cleanUrl + q;
        });
        if (cleanTag !== rawTag) {
          parts.push(html.slice(cursor, lt), cleanTag);
          cursor = gt + 1;
        }
      }
      i = gt + 1;
    }
    if (!parts.length) return html;
    parts.push(html.slice(cursor));
    return parts.join('');
  }

  const origElementInnerHTML = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
  if (origElementInnerHTML && typeof origElementInnerHTML.set === 'function') {
    const origSet = origElementInnerHTML.set;
    const origGet = origElementInnerHTML.get;
    const wrappedSet = nativeLike(function set_innerHTML(val) {
      if (isStyleElement(this)) {
        const original = String(val);
        rawStyleText.set(this, original);
        return origSet.call(this, sanitizeCss(original));
      }
      const cleanHtml = typeof val === 'string' ? sanitizeHtmlMarkup(val) : sanitizeHtmlMarkup(String(val));
      return origSet.call(this, typeof val === 'string' ? cleanHtml : val);
    }, origSet, 'set innerHTML', 1, false);
    const wrappedGet = nativeLike(function get_innerHTML() {
      if (isStyleElement(this) && rawStyleText.has(this)) return rawStyleText.get(this);
      return origGet.call(this);
    }, origGet, 'get innerHTML', 0, false);
    nativeSource.set(wrappedSet, 'function set innerHTML() { [native code] }');
    nativeSource.set(wrappedGet, 'function get innerHTML() { [native code] }');
    try {
      Object.defineProperty(Element.prototype, 'innerHTML', {
        configurable: origElementInnerHTML.configurable,
        enumerable: origElementInnerHTML.enumerable,
        get: wrappedGet,
        set: wrappedSet,
      });
    } catch (_) {}
  }

  if (typeof ShadowRoot !== 'undefined' && ShadowRoot.prototype) {
    const origShadowInner = Object.getOwnPropertyDescriptor(ShadowRoot.prototype, 'innerHTML');
    if (origShadowInner && typeof origShadowInner.set === 'function') {
      const origSet = origShadowInner.set;
      const origGet = origShadowInner.get;
      const wrappedSet = nativeLike(function set_innerHTML(val) {
        const nextVal = val === null || val === undefined ? val : sanitizeHtmlMarkup(String(val));
        return origSet.call(this, nextVal);
      }, origSet, 'set innerHTML', 1, false);
      const wrappedGet = nativeLike(function get_innerHTML() {
        return origGet.call(this);
      }, origGet, 'get innerHTML', 0, false);
      nativeSource.set(wrappedSet, 'function set innerHTML() { [native code] }');
      nativeSource.set(wrappedGet, 'function get innerHTML() { [native code] }');
      try {
        Object.defineProperty(ShadowRoot.prototype, 'innerHTML', {
          configurable: origShadowInner.configurable,
          enumerable: origShadowInner.enumerable,
          get: wrappedGet,
          set: wrappedSet,
        });
      } catch (_) {}
    }
  }

  const origOuterHTML = Object.getOwnPropertyDescriptor(Element.prototype, 'outerHTML');
  if (origOuterHTML && typeof origOuterHTML.set === 'function') {
    const origSet = origOuterHTML.set;
    const origGet = origOuterHTML.get;
    const wrappedSet = nativeLike(function set_outerHTML(val) {
      const nextVal = typeof val === 'string' ? sanitizeHtmlMarkup(val) : (val == null ? val : sanitizeHtmlMarkup(String(val)));
      return origSet.call(this, nextVal);
    }, origSet, 'set outerHTML', 1, false);
    const wrappedGet = nativeLike(function get_outerHTML() {
      return origGet.call(this);
    }, origGet, 'get outerHTML', 0, false);
    nativeSource.set(wrappedSet, 'function set outerHTML() { [native code] }');
    nativeSource.set(wrappedGet, 'function get outerHTML() { [native code] }');
    try {
      Object.defineProperty(Element.prototype, 'outerHTML', {
        configurable: origOuterHTML.configurable,
        enumerable: origOuterHTML.enumerable,
        get: wrappedGet,
        set: wrappedSet,
      });
    } catch (_) {}
  }

  if (typeof Element.prototype.insertAdjacentHTML === 'function') {
    const origInsertAdjacent = Element.prototype.insertAdjacentHTML;
    const cleanInsertAdjacent = nativeLike(function insertAdjacentHTML(position, text) {
      if (arguments.length < 2) return origInsertAdjacent.apply(this, arguments);
      return origInsertAdjacent.call(this, position, sanitizeHtmlMarkup(String(text)));
    }, origInsertAdjacent, 'insertAdjacentHTML', 2, false);
    try {
      Object.defineProperty(Element.prototype, 'insertAdjacentHTML', {
        configurable: true,
        enumerable: true,
        writable: true,
        value: cleanInsertAdjacent,
      });
    } catch (_) {}
  }

  if (typeof Range !== 'undefined' && Range.prototype && typeof Range.prototype.createContextualFragment === 'function') {
    const origCreateContextualFragment = Range.prototype.createContextualFragment;
    const cleanCreateContextualFragment = nativeLike(function createContextualFragment(fragment) {
      if (arguments.length < 1) return origCreateContextualFragment.apply(this, arguments);
      const text = String(fragment);
      let inStyle = false;
      try {
        const sc = this && this.startContainer;
        inStyle = isStyleElement(sc) || Boolean(sc && isStyleElement(sc.parentElement));
      } catch (_) {}
      return origCreateContextualFragment.call(this, inStyle ? sanitizeCss(text) : sanitizeHtmlMarkup(text));
    }, origCreateContextualFragment, 'createContextualFragment', 1, false);
    try {
      Object.defineProperty(Range.prototype, 'createContextualFragment', {
        configurable: true,
        enumerable: true,
        writable: true,
        value: cleanCreateContextualFragment,
      });
    } catch (_) {}
  }

  const isTrustedHtmlValue = (val) => typeof TrustedHTML === 'function' && val instanceof TrustedHTML;
  const docCompatGet = typeof Document !== 'undefined' && Document.prototype
    ? Object.getOwnPropertyDescriptor(Document.prototype, 'compatMode')?.get
    : null;
  const elGetAttr = typeof Element !== 'undefined' && Element.prototype && Element.prototype.getAttribute;
  const shadowModeGet = typeof ShadowRoot !== 'undefined' && ShadowRoot.prototype
    ? Object.getOwnPropertyDescriptor(ShadowRoot.prototype, 'mode')?.get
    : null;

  if (typeof Document !== 'undefined' && Document.prototype) {
    if (typeof Document.prototype.write === 'function') {
      const origWrite = Document.prototype.write;
      const cleanWrite = nativeLike(function write(...text) {
        if (!text.length) return origWrite.apply(this, arguments);
        if (typeof docCompatGet === 'function') {
          try { docCompatGet.call(this); } catch (_) { return origWrite.apply(this, arguments); }
        }
        if (text.some(isTrustedHtmlValue)) return origWrite.apply(this, arguments);
        const joined = text.map(String).join('');
        return origWrite.call(this, sanitizeHtmlMarkup(joined));
      }, origWrite, 'write', origWrite.length, false);
      try {
        Object.defineProperty(Document.prototype, 'write', {
          configurable: true,
          enumerable: true,
          writable: true,
          value: cleanWrite,
        });
      } catch (_) {}
    }
    if (typeof Document.prototype.writeln === 'function') {
      const origWriteln = Document.prototype.writeln;
      const cleanWriteln = nativeLike(function writeln(...text) {
        if (!text.length) return origWriteln.apply(this, arguments);
        if (typeof docCompatGet === 'function') {
          try { docCompatGet.call(this); } catch (_) { return origWriteln.apply(this, arguments); }
        }
        if (text.some(isTrustedHtmlValue)) return origWriteln.apply(this, arguments);
        const joined = text.map(String).join('');
        return origWriteln.call(this, sanitizeHtmlMarkup(joined));
      }, origWriteln, 'writeln', origWriteln.length, false);
      try {
        Object.defineProperty(Document.prototype, 'writeln', {
          configurable: true,
          enumerable: true,
          writable: true,
          value: cleanWriteln,
        });
      } catch (_) {}
    }
  }

  for (const [proto, checkReceiver] of [
    [typeof Element !== 'undefined' ? Element.prototype : null, elGetAttr],
    [typeof ShadowRoot !== 'undefined' ? ShadowRoot.prototype : null, shadowModeGet],
  ]) {
    if (!proto || typeof proto.setHTMLUnsafe !== 'function') continue;
    const origSetHtmlUnsafe = proto.setHTMLUnsafe;
    const origDesc = Object.getOwnPropertyDescriptor(proto, 'setHTMLUnsafe');
    const cleanSetHtmlUnsafe = nativeLike(function setHTMLUnsafe(html, ...rest) {
      if (!arguments.length) return origSetHtmlUnsafe.apply(this, arguments);
      if (typeof checkReceiver === 'function') {
        try { checkReceiver.call(this, ''); } catch (_) { return origSetHtmlUnsafe.apply(this, arguments); }
      }
      if (isTrustedHtmlValue(html)) return origSetHtmlUnsafe.apply(this, arguments);
      return origSetHtmlUnsafe.call(this, sanitizeHtmlMarkup(String(html)), ...rest);
    }, origSetHtmlUnsafe, 'setHTMLUnsafe', origSetHtmlUnsafe.length, false);
    try {
      Object.defineProperty(proto, 'setHTMLUnsafe', {
        configurable: origDesc ? origDesc.configurable : true,
        enumerable: origDesc ? origDesc.enumerable : true,
        writable: origDesc ? origDesc.writable : true,
        value: cleanSetHtmlUnsafe,
      });
    } catch (_) {}
  }

  if (typeof Document !== 'undefined' && typeof Document.parseHTMLUnsafe === 'function') {
    const origParseHtmlUnsafe = Document.parseHTMLUnsafe;
    const origDesc = Object.getOwnPropertyDescriptor(Document, 'parseHTMLUnsafe');
    const cleanParseHtmlUnsafe = nativeLike(function parseHTMLUnsafe(html, ...rest) {
      if (!arguments.length || isTrustedHtmlValue(html)) return origParseHtmlUnsafe.apply(this, arguments);
      return origParseHtmlUnsafe.call(this, sanitizeHtmlMarkup(String(html)), ...rest);
    }, origParseHtmlUnsafe, 'parseHTMLUnsafe', origParseHtmlUnsafe.length, false);
    try {
      Object.defineProperty(Document, 'parseHTMLUnsafe', {
        configurable: origDesc ? origDesc.configurable : true,
        enumerable: origDesc ? origDesc.enumerable : true,
        writable: origDesc ? origDesc.writable : true,
        value: cleanParseHtmlUnsafe,
      });
    } catch (_) {}
  }

  if (typeof DOMParser !== 'undefined' && DOMParser.prototype && typeof DOMParser.prototype.parseFromString === 'function') {
    const origParseFromString = DOMParser.prototype.parseFromString;
    const cleanParseFromString = nativeLike(function parseFromString(str, type) {
      if (arguments.length < 2) return origParseFromString.apply(this, arguments);
      const mime = String(type || '').toLowerCase();
      if (mime.includes('html') || mime.includes('svg') || mime.includes('xml')) {
        return origParseFromString.call(this, sanitizeHtmlMarkup(String(str)), type);
      }
      return origParseFromString.apply(this, arguments);
    }, origParseFromString, 'parseFromString', 2, false);
    try {
      Object.defineProperty(DOMParser.prototype, 'parseFromString', {
        configurable: true,
        enumerable: true,
        writable: true,
        value: cleanParseFromString,
      });
    } catch (_) {}
  }

  // 6. HTMLElement.prototype.innerText
  if (typeof HTMLElement !== 'undefined' && HTMLElement.prototype) {
    const origInnerText = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'innerText');
    if (origInnerText && typeof origInnerText.set === 'function') {
      const origSet = origInnerText.set;
      const origGet = origInnerText.get;
      const wrappedSet = nativeLike(function set_innerText(val) {
        if (isStyleElement(this)) {
          const original = String(val);
          rawStyleText.set(this, original);
          return origSet.call(this, sanitizeCss(original));
        }
        return origSet.call(this, val);
      }, origSet, 'set innerText', 1, false);
      const wrappedGet = nativeLike(function get_innerText() {
        if (isStyleElement(this) && rawStyleText.has(this)) return rawStyleText.get(this);
        return origGet.call(this);
      }, origGet, 'get innerText', 0, false);
      nativeSource.set(wrappedSet, 'function set innerText() { [native code] }');
      nativeSource.set(wrappedGet, 'function get innerText() { [native code] }');
      try {
        Object.defineProperty(HTMLElement.prototype, 'innerText', {
          configurable: origInnerText.configurable,
          enumerable: origInnerText.enumerable,
          get: wrappedGet,
          set: wrappedSet,
        });
      } catch (_) {}
    }
  }

  // 7. Node.prototype.appendChild, insertBefore, replaceChild
  const origAppendChild = Node.prototype.appendChild;
  if (typeof origAppendChild === 'function') {
    const cleanAppendChild = nativeLike(function appendChild(child) {
      if (isStyleElement(this) && child) {
        if (child.nodeType === 3 || child.nodeType === 4) {
          child.data = sanitizeCss(child.data);
        } else if (child.nodeType === 11 && child.childNodes) {
          for (let i = 0; i < child.childNodes.length; i++) {
            const n = child.childNodes[i];
            if (n && (n.nodeType === 3 || n.nodeType === 4)) {
              n.data = sanitizeCss(n.data);
            }
          }
        }
      } else if (child) {
        sanitizeLinkNode(child);
      }
      return origAppendChild.call(this, child);
    }, origAppendChild, 'appendChild', 1, false);
    try {
      Object.defineProperty(Node.prototype, 'appendChild', {
        configurable: true,
        enumerable: true,
        writable: true,
        value: cleanAppendChild,
      });
    } catch (_) {}
  }

  const origInsertBefore = Node.prototype.insertBefore;
  if (typeof origInsertBefore === 'function') {
    const cleanInsertBefore = nativeLike(function insertBefore(newNode, refNode) {
      if (isStyleElement(this) && newNode) {
        if (newNode.nodeType === 3 || newNode.nodeType === 4) {
          newNode.data = sanitizeCss(newNode.data);
        } else if (newNode.nodeType === 11 && newNode.childNodes) {
          for (let i = 0; i < newNode.childNodes.length; i++) {
            const n = newNode.childNodes[i];
            if (n && (n.nodeType === 3 || n.nodeType === 4)) {
              n.data = sanitizeCss(n.data);
            }
          }
        }
      } else if (newNode) {
        sanitizeLinkNode(newNode);
      }
      return origInsertBefore.call(this, newNode, refNode);
    }, origInsertBefore, 'insertBefore', 2, false);
    try {
      Object.defineProperty(Node.prototype, 'insertBefore', {
        configurable: true,
        enumerable: true,
        writable: true,
        value: cleanInsertBefore,
      });
    } catch (_) {}
  }

  const origReplaceChild = Node.prototype.replaceChild;
  if (typeof origReplaceChild === 'function') {
    const cleanReplaceChild = nativeLike(function replaceChild(newChild, oldChild) {
      if (isStyleElement(this) && newChild) {
        if (newChild.nodeType === 3 || newChild.nodeType === 4) {
          newChild.data = sanitizeCss(newChild.data);
        } else if (newChild.nodeType === 11 && newChild.childNodes) {
          for (let i = 0; i < newChild.childNodes.length; i++) {
            const n = newChild.childNodes[i];
            if (n && (n.nodeType === 3 || n.nodeType === 4)) {
              n.data = sanitizeCss(n.data);
            }
          }
        }
      } else if (newChild) {
        sanitizeLinkNode(newChild);
      }
      return origReplaceChild.call(this, newChild, oldChild);
    }, origReplaceChild, 'replaceChild', 2, false);
    try {
      Object.defineProperty(Node.prototype, 'replaceChild', {
        configurable: true,
        enumerable: true,
        writable: true,
        value: cleanReplaceChild,
      });
    } catch (_) {}
  }

  // 8. Element.prototype.replaceChildren, append, prepend
  const sanitizeNodeList = (nodes) => {
    return nodes.map((n) => {
      if (typeof n === 'string') return sanitizeCss(n);
      if (n && (n.nodeType === 3 || n.nodeType === 4)) {
        n.data = sanitizeCss(n.data);
      } else if (n && n.nodeType === 11 && n.childNodes) {
        for (let i = 0; i < n.childNodes.length; i++) {
          const child = n.childNodes[i];
          if (child && (child.nodeType === 3 || child.nodeType === 4)) {
            child.data = sanitizeCss(child.data);
          }
        }
      }
      return n;
    });
  };

  if (typeof Element.prototype.replaceChildren === 'function') {
    const origReplaceChildren = Element.prototype.replaceChildren;
    const cleanReplaceChildren = nativeLike(function replaceChildren(...nodes) {
      if (isStyleElement(this)) {
        return origReplaceChildren.apply(this, sanitizeNodeList(nodes));
      }
      for (let i = 0; i < nodes.length; i++) {
        sanitizeLinkNode(nodes[i]);
      }
      return origReplaceChildren.apply(this, nodes);
    }, origReplaceChildren, 'replaceChildren', 0, false);
    try {
      Object.defineProperty(Element.prototype, 'replaceChildren', {
        configurable: true,
        enumerable: true,
        writable: true,
        value: cleanReplaceChildren,
      });
    } catch (_) {}
  }

  if (typeof Element.prototype.append === 'function') {
    const origAppend = Element.prototype.append;
    const cleanAppend = nativeLike(function append(...nodes) {
      if (isStyleElement(this)) {
        return origAppend.apply(this, sanitizeNodeList(nodes));
      }
      for (let i = 0; i < nodes.length; i++) {
        sanitizeLinkNode(nodes[i]);
      }
      return origAppend.apply(this, nodes);
    }, origAppend, 'append', 0, false);
    try {
      Object.defineProperty(Element.prototype, 'append', {
        configurable: true,
        enumerable: true,
        writable: true,
        value: cleanAppend,
      });
    } catch (_) {}
  }

  if (typeof Element.prototype.prepend === 'function') {
    const origPrepend = Element.prototype.prepend;
    const cleanPrepend = nativeLike(function prepend(...nodes) {
      if (isStyleElement(this)) {
        return origPrepend.apply(this, sanitizeNodeList(nodes));
      }
      for (let i = 0; i < nodes.length; i++) {
        sanitizeLinkNode(nodes[i]);
      }
      return origPrepend.apply(this, nodes);
    }, origPrepend, 'prepend', 0, false);
    try {
      Object.defineProperty(Element.prototype, 'prepend', {
        configurable: true,
        enumerable: true,
        writable: true,
        value: cleanPrepend,
      });
    } catch (_) {}
  }

  // 9. CharacterData.prototype.data & nodeValue setters
  if (typeof CharacterData !== 'undefined' && CharacterData.prototype) {
    const origDataDesc = Object.getOwnPropertyDescriptor(CharacterData.prototype, 'data');
    if (origDataDesc && typeof origDataDesc.set === 'function') {
      const origDataSet = origDataDesc.set;
      const origDataGet = origDataDesc.get;
      const wrappedSet = nativeLike(function set_data(val) {
        if (this && isStyleElement(this.parentElement)) {
          return origDataSet.call(this, sanitizeCss(String(val)));
        }
        return origDataSet.call(this, val);
      }, origDataSet, 'set data', 1, false);
      const wrappedGet = nativeLike(function get_data() {
        return origDataGet.call(this);
      }, origDataGet, 'get data', 0, false);
      nativeSource.set(wrappedSet, 'function set data() { [native code] }');
      nativeSource.set(wrappedGet, 'function get data() { [native code] }');
      try {
        Object.defineProperty(CharacterData.prototype, 'data', {
          configurable: origDataDesc.configurable,
          enumerable: origDataDesc.enumerable,
          get: wrappedGet,
          set: wrappedSet,
        });
      } catch (_) {}
    }

    const origNodeValueDesc = Object.getOwnPropertyDescriptor(CharacterData.prototype, 'nodeValue');
    if (origNodeValueDesc && typeof origNodeValueDesc.set === 'function') {
      const origNodeValueSet = origNodeValueDesc.set;
      const origNodeValueGet = origNodeValueDesc.get;
      const wrappedSet = nativeLike(function set_nodeValue(val) {
        if (this && isStyleElement(this.parentElement)) {
          return origNodeValueSet.call(this, sanitizeCss(String(val)));
        }
        return origNodeValueSet.call(this, val);
      }, origNodeValueSet, 'set nodeValue', 1, false);
      const wrappedGet = nativeLike(function get_nodeValue() {
        return origNodeValueGet.call(this);
      }, origNodeValueGet, 'get nodeValue', 0, false);
      nativeSource.set(wrappedSet, 'function set nodeValue() { [native code] }');
      nativeSource.set(wrappedGet, 'function get nodeValue() { [native code] }');
      try {
        Object.defineProperty(CharacterData.prototype, 'nodeValue', {
          configurable: origNodeValueDesc.configurable,
          enumerable: origNodeValueDesc.enumerable,
          get: wrappedGet,
          set: wrappedSet,
        });
      } catch (_) {}
    }

    if (origDataDesc && typeof origDataDesc.set === 'function' && typeof origDataDesc.get === 'function') {
      const origDataSetChar = origDataDesc.set;
      const origDataGetChar = origDataDesc.get;
      for (const [mName, mLen] of [['appendData', 1], ['insertData', 2], ['replaceData', 3]]) {
        const origMethod = CharacterData.prototype[mName];
        if (typeof origMethod !== 'function') continue;
        const cleanMethod = nativeLike(function () {
          const result = origMethod.apply(this, arguments);
          try {
            if (this && isStyleElement(this.parentElement)) {
              const cur = origDataGetChar.call(this);
              const clean = sanitizeCss(String(cur));
              if (clean !== cur) origDataSetChar.call(this, clean);
            }
          } catch (_) {}
          return result;
        }, origMethod, mName, mLen, false);
        try {
          Object.defineProperty(CharacterData.prototype, mName, {
            configurable: true,
            enumerable: true,
            writable: true,
            value: cleanMethod,
          });
        } catch (_) {}
      }
    }
  }

  // 10. CSSStyleDeclaration.prototype.setProperty & cssText
  if (typeof CSSStyleDeclaration !== 'undefined' && CSSStyleDeclaration.prototype) {
    const origSetProperty = CSSStyleDeclaration.prototype.setProperty;
    if (typeof origSetProperty === 'function') {
      const cleanSetProperty = nativeLike(function setProperty(property, value, priority) {
        let cleanValue = value;
        if (typeof property === 'string' && property.trim().toLowerCase() === 'src') {
          rawSrcMap.set(this, String(value));
          cleanValue = sanitizeSrcValue(String(value));
        }
        if (arguments.length > 2) {
          return origSetProperty.call(this, property, cleanValue, priority);
        }
        return origSetProperty.call(this, property, cleanValue);
      }, origSetProperty, 'setProperty', 2, false);
      try {
        Object.defineProperty(CSSStyleDeclaration.prototype, 'setProperty', {
          configurable: true,
          enumerable: true,
          writable: true,
          value: cleanSetProperty,
        });
      } catch (_) {}
    }

    const origGetPropertyValue = CSSStyleDeclaration.prototype.getPropertyValue;
    if (typeof origGetPropertyValue === 'function') {
      const cleanGetPropertyValue = nativeLike(function getPropertyValue(property) {
        if (typeof property === 'string' && property.trim().toLowerCase() === 'src' && rawSrcMap.has(this)) {
          return rawSrcMap.get(this);
        }
        return origGetPropertyValue.call(this, property);
      }, origGetPropertyValue, 'getPropertyValue', 1, false);
      nativeSource.set(cleanGetPropertyValue, 'function getPropertyValue() { [native code] }');
      try {
        Object.defineProperty(CSSStyleDeclaration.prototype, 'getPropertyValue', {
          configurable: true,
          enumerable: true,
          writable: true,
          value: cleanGetPropertyValue,
        });
      } catch (_) {}
    }

    const origCssTextDesc = Object.getOwnPropertyDescriptor(CSSStyleDeclaration.prototype, 'cssText');
    if (origCssTextDesc && typeof origCssTextDesc.set === 'function') {
      const origCssTextSet = origCssTextDesc.set;
      const origCssTextGet = origCssTextDesc.get;
      const wrappedSet = nativeLike(function set_cssText(val) {
        let cleanVal = val;
        if (typeof val === 'string' && val.toLowerCase().includes('local(')) {
          rawCssText.set(this, String(val));
          cleanVal = sanitizeSrcValue(val);
        }
        return origCssTextSet.call(this, cleanVal);
      }, origCssTextSet, 'set cssText', 1, false);
      const wrappedGet = nativeLike(function get_cssText() {
        if (rawCssText.has(this)) return rawCssText.get(this);
        return origCssTextGet.call(this);
      }, origCssTextGet, 'get cssText', 0, false);
      nativeSource.set(wrappedSet, 'function set cssText() { [native code] }');
      nativeSource.set(wrappedGet, 'function get cssText() { [native code] }');
      try {
        Object.defineProperty(CSSStyleDeclaration.prototype, 'cssText', {
          configurable: origCssTextDesc.configurable,
          enumerable: origCssTextDesc.enumerable,
          get: wrappedGet,
          set: wrappedSet,
        });
      } catch (_) {}
    }
  }

  // 11. Document.prototype.adoptedStyleSheets & ShadowRoot.prototype.adoptedStyleSheets
  const hookAdopted = (proto) => {
    if (!proto) return;
    const desc = Object.getOwnPropertyDescriptor(proto, 'adoptedStyleSheets');
    if (desc && typeof desc.set === 'function') {
      const origSet = desc.set;
      const origGet = desc.get;
      const wrappedSet = nativeLike(function set_adoptedStyleSheets(sheets) {
        return origSet.call(this, sheets);
      }, origSet, 'set adoptedStyleSheets', 1, false);
      const wrappedGet = nativeLike(function get_adoptedStyleSheets() {
        return origGet.call(this);
      }, origGet, 'get adoptedStyleSheets', 0, false);
      nativeSource.set(wrappedSet, 'function set adoptedStyleSheets() { [native code] }');
      nativeSource.set(wrappedGet, 'function get adoptedStyleSheets() { [native code] }');
      try {
        Object.defineProperty(proto, 'adoptedStyleSheets', {
          configurable: desc.configurable,
          enumerable: desc.enumerable,
          get: wrappedGet,
          set: wrappedSet,
        });
      } catch (_) {}
    }
  };
  hookAdopted(Document.prototype);
  if (typeof ShadowRoot !== 'undefined' && ShadowRoot.prototype) {
    hookAdopted(ShadowRoot.prototype);
  }
})();`);
  }
  return compactCssFontLocalGateTemplate.replace(CSS_FONT_GATE_TEMPLATE_RE, (key) => replacements[key]);
}

module.exports = {
  buildCssFontLocalGateSource,
};
