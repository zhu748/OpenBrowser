'use strict';

const MAX_HTML_BYTES = 10 * 1024 * 1024;
const MAX_SRCDOC_DEPTH = 16;
const SPACE = /[\t\n\f\r ]/;
const RAW = new Set(['script', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript']);
const entities = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', colon: ':', comma: ',', Tab: '\t', NewLine: '\n' };
function decodeAttribute(value) {
  return value.replace(/&(#x[\da-f]+|#\d+|amp|quot|apos|lt|gt|colon|comma|Tab|NewLine);/gi, (match, name) => {
    if (name[0] !== '#') return entities[name] ?? entities[name.toLowerCase()] ?? match;
    const code = name[1].toLowerCase() === 'x' ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
    return String.fromCodePoint(code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? 0xfffd : code);
  });
}
const quoteAttribute = (value) => '"' + value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;') + '"';
// This function is also serialized into the document runtime. Count escaping
// before allocating the expanded attribute, including both surrounding quotes.
function quoteSrcdoc(value, limit, byteLength) {
  let bytes = 2;
  if (Number.isFinite(limit)) {
    if (value.length + bytes > limit) return null;
    bytes += byteLength(value);
    if (bytes > limit) return null;
    const pattern = /[&"<]/g;
    let match;
    while ((match = pattern.exec(value))) {
      bytes += match[0] === '"' ? 5 : match[0] === '&' ? 4 : 3;
      if (bytes > limit) return null;
    }
  }
  const quoted = '"' + value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;') + '"';
  return { quoted, bytes };
}

const boundary = (ch) => ch !== undefined && (SPACE.test(ch) || ch === '/' || ch === '>');

function readTag(html, start) {
  let i = start + 1;
  const closing = html[i] === '/';
  if (closing) i += 1;
  const nameStart = i;
  if (!/[a-z]/i.test(html[i] || '')) return null;
  while (i < html.length && !boundary(html[i])) i += 1;
  const name = html.slice(nameStart, i).toLowerCase();
  const attrs = new Map();
  while (i < html.length) {
    while (SPACE.test(html[i] || '') || html[i] === '/') i += 1;
    if (html[i] === '>') return { name, closing, attrs, end: i + 1 };
    if (i >= html.length) break;
    const begin = i;
    while (i < html.length && !/[\t\n\f\r /=<>]/.test(html[i])) i += 1;
    if (begin === i) { i += 1; continue; }
    const attrName = html.slice(begin, i).toLowerCase();
    while (SPACE.test(html[i] || '')) i += 1;
    let startValue = i, endValue = i, value = '', hasEquals = false;
    if (html[i] === '=') {
      hasEquals = true;
      i += 1;
      while (SPACE.test(html[i] || '')) i += 1;
      startValue = i;
      if (html[i] === '"' || html[i] === "'") {
        const quote = html[i++], from = i;
        while (i < html.length && html[i] !== quote) i += 1;
        if (i === html.length) return null;
        value = html.slice(from, i++);
      } else {
        const from = i;
        while (i < html.length && !SPACE.test(html[i]) && html[i] !== '>') i += 1;
        value = html.slice(from, i);
      }
      endValue = i;
    }
    // HTML keeps the first occurrence of a duplicated attribute.
    if (!attrs.has(attrName)) attrs.set(attrName, { value: decodeAttribute(value), start: startValue, end: endValue, hasEquals });
  }
  return null;
}

function rawEnd(html, name, from) {
  if (name !== 'script') {
    const closing = new RegExp('</' + name + '(?=[\\t\\n\\f\\r />])', 'gi');
    closing.lastIndex = from;
    return closing.exec(html)?.index ?? -1;
  }
  // HTML's legacy script escaping can contain a literal </script> while
  // double-escaped. Keep that text opaque too, rather than parsing JS strings.
  const tokens = /<!--|-->|<script(?=[\t\n\f\r />])|<\/script(?=[\t\n\f\r />])/gi;
  tokens.lastIndex = from;
  let escaped = false, double = false;
  for (let token; (token = tokens.exec(html));) {
    if (token[0] === '<!--') {
      if (escaped) tokens.lastIndex = token.index + 1; // An overlapping --> may end the escape.
      else escaped = true;
    } else if (token[0] === '-->') escaped = double = false;
    else if (token[0][1] !== '/') double = escaped;
    else {
      if (!double) return token.index;
      double = false;
    }
  }
  return -1;
}

/** Visit real HTML style/link/meta elements while preserving raw text and
 * comments byte-for-byte. Edits apply to original ranges, never serialized DOM. */
function rewriteHtmlStyles(html, rewriteCss, rewritePolicy, rewriteSrcdoc = null, maxBytes = MAX_HTML_BYTES) {
  return rewriteDocument(html, rewriteCss, rewritePolicy, rewriteSrcdoc, maxBytes - Buffer.byteLength(html), 0);
}

// A child inherits the available space by value. Its serialized attribute
// already includes all descendant growth, so only charge that to the parent.
function rewriteDocument(html, rewriteCss, rewritePolicy, rewriteSrcdoc, remaining, depth) {
  if (depth > MAX_SRCDOC_DEPTH || remaining < 0) return null;
  const activeTagPattern = rewriteSrcdoc
    ? /<(?:style|link|iframe|meta)(?=[\t\n\f\r />])/i
    : /<(?:style|link)(?=[\t\n\f\r />])/i;
  if (!activeTagPattern.test(html)) return { html, replacements: [], scriptAdditions: [] };
  const edits = [], replacements = [], policies = [], scriptAdditions = [];
  const addEdit = (start, end, value) => {
    const growth = Buffer.byteLength(value) - Buffer.byteLength(html.slice(start, end));
    remaining -= Math.max(0, growth);
    if (remaining >= 0) edits.push({ start, end, value });
  };
  const cssType = (tag) => !tag.attrs.has('type') || /^\s*(?:text\/css\s*(?:;.*)?)?$/i.test(tag.attrs.get('type').value);
  for (let i = 0; i < html.length;) {
    if (remaining < 0) return null;
    const start = html.indexOf('<', i);
    if (start < 0) break;
    if (html.startsWith('<!--', start)) {
      if (html.startsWith('<!-->', start)) { i = start + 5; continue; }
      if (html.startsWith('<!--->', start)) { i = start + 6; continue; }
      const close = /--!?>/g; close.lastIndex = start + 4;
      const match = close.exec(html); if (!match) break;
      i = match.index + match[0].length; continue;
    }
    if (html[start + 1] === '!' || html[start + 1] === '?') {
      const end = html.indexOf('>', start + 2); if (end < 0) break;
      i = end + 1; continue;
    }
    const tag = readTag(html, start);
    if (!tag) { i = start + 1; continue; }
    i = tag.end;
    if (tag.closing) continue;
    if (tag.name === 'plaintext') break;
    if (RAW.has(tag.name) || tag.name === 'style') {
      if (tag.name === 'iframe' && rewriteSrcdoc) {
        const srcdocAttr = tag.attrs.get('srcdoc');
        if (srcdocAttr) {
          const sandboxAttr = tag.attrs.get('sandbox');
          const scriptsAllowed = !sandboxAttr || /(?:^|\s)allow-scripts(?:\s|$)/i.test(sandboxAttr.value);
          const inner = rewriteDocument(srcdocAttr.value, rewriteCss, rewritePolicy, rewriteSrcdoc, remaining, depth + 1);
          if (!inner) return null;
          for (const pair of inner.replacements) replacements.push(pair);
          for (const added of (inner.scriptAdditions || [])) scriptAdditions.push(added);
          let nextSrcdoc = inner.html;
          if (scriptsAllowed) {
            const rewritten = rewriteSrcdoc(nextSrcdoc, { tag, sandboxAttr, policies });
            if (rewritten && typeof rewritten === 'object') {
              nextSrcdoc = rewritten.html;
              if (rewritten.scriptBody) scriptAdditions.push(rewritten.scriptBody);
            } else if (typeof rewritten === 'string') {
              nextSrcdoc = rewritten;
            }
          }
          if (nextSrcdoc !== srcdocAttr.value) {
            const { start, end, hasEquals } = srcdocAttr;
            const prefix = hasEquals ? '' : '=';
            const oldBytes = Buffer.byteLength(html.slice(start, end));
            const result = quoteSrcdoc(nextSrcdoc, remaining + oldBytes - prefix.length, Buffer.byteLength);
            if (!result) return null;
            remaining -= Math.max(0, result.bytes + prefix.length - oldBytes);
            edits.push({ start, end, value: prefix + result.quoted });
          }
        }
      }
      const end = rawEnd(html, tag.name, tag.end);
      // A style element ending at EOF is still parsed by the browser.
      const contentEnd = end < 0 ? html.length : end;
      if (tag.name === 'style' && cssType(tag)) {
        const oldContent = html.slice(tag.end, contentEnd), newContent = rewriteCss(oldContent);
        if (newContent !== oldContent) {
          addEdit(tag.end, contentEnd, newContent);
          replacements.push({ oldContent, newContent });
        }
      }
      if (end < 0) break;
      i = readTag(html, end)?.end || end + 2;
    } else if (tag.name === 'link' && cssType(tag)
      && /(?:^|\s)stylesheet(?:\s|$)/i.test(tag.attrs.get('rel')?.value || '')) {
      const href = tag.attrs.get('href');
      if (!href || !/^data:text\/css(?:[;,])/i.test(href.value)) continue;
      const comma = href.value.indexOf(','), meta = href.value.slice(0, comma), raw = href.value.slice(comma + 1);
      try {
        const base64 = /;base64$/i.test(meta);
        const css = base64 ? Buffer.from(raw, 'base64').toString('utf8') : decodeURIComponent(raw);
        const rewritten = rewriteCss(css);
        if (rewritten !== css) addEdit(href.start, href.end,
          quoteAttribute(meta + ',' + (base64 ? Buffer.from(rewritten).toString('base64') : encodeURIComponent(rewritten))));
      } catch (_) { /* preserve malformed data URLs */ }
    } else if (tag.name === 'meta'
      && /^content-security-policy$/i.test(tag.attrs.get('http-equiv')?.value || '')) {
      const content = tag.attrs.get('content'); if (content) policies.push(content);
    }
  }
  for (const policy of policies) {
    if (remaining < 0) return null;
    const rewritten = rewritePolicy(policy.value, replacements, scriptAdditions);
    if (rewritten !== policy.value) addEdit(policy.start, policy.end, quoteAttribute(rewritten));
  }
  if (remaining < 0) return null;
  edits.sort((a, b) => a.start - b.start);
  let out = '', cursor = 0;
  for (const edit of edits) { out += html.slice(cursor, edit.start) + edit.value; cursor = edit.end; }
  return { html: edits.length ? out + html.slice(cursor) : html, replacements, scriptAdditions };
}

module.exports = { rewriteHtmlStyles, quoteSrcdoc, MAX_HTML_BYTES, MAX_SRCDOC_DEPTH };
