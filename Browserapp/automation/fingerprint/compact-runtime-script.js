'use strict';

const syntax = require('../vendor/acorn-runtime');

/**
 * Strip non-marker comments and extraneous leading/blank indentation from
 * emitted browser runtime JS using Acorn's lexer so strings, template literals,
 * and regex literals are preserved verbatim.
 */
function compactRuntimeScript(code, options = {}) {
  if (typeof code !== 'string' || !code) return code;
  const preserveMarkers = Array.isArray(options.preserveMarkers) ? options.preserveMarkers : [];
  const comments = [];
  const gaps = [];
  let prevEnd = 0;

  const tok = syntax.tokenizer(code, {
    ecmaVersion: 'latest',
    onComment(block, text, start, end) {
      comments.push({ block, text, start, end });
    },
  });

  try {
    for (let token; (token = tok.getToken()).type !== syntax.tokTypes.eof;) {
      if (token.start > prevEnd) gaps.push([prevEnd, token.start]);
      prevEnd = token.end;
    }
  } catch (_) {
    // Fall back to unmodified source if any partial fragment has a boundary
    // form the tokenizer cannot scan standalone.
    return code;
  }

  if (code.length > prevEnd) gaps.push([prevEnd, code.length]);
  if (!gaps.length) return code;

  let out = '';
  let cursor = 0;
  let cIdx = 0;
  for (let i = 0; i < gaps.length; i += 1) {
    const gStart = gaps[i][0];
    const gEnd = gaps[i][1];
    out += code.slice(cursor, gStart);

    let cleanGap = '';
    let gPos = gStart;
    while (cIdx < comments.length && comments[cIdx].end <= gEnd) {
      const c = comments[cIdx];
      cIdx += 1;
      if (c.start < gStart) continue;
      cleanGap += code.slice(gPos, c.start);
      if (preserveMarkers.length && preserveMarkers.some((m) => c.text.includes(m))) {
        cleanGap += code.slice(c.start, c.end);
      } else if (c.block) {
        cleanGap += (c.text.includes('\n') || c.text.includes('\r')) ? '\n' : ' ';
      }
      gPos = c.end;
    }
    cleanGap += code.slice(gPos, gEnd);
    cleanGap = cleanGap.replace(/\r?\n[ \t]*/g, '\n').replace(/\n{2,}/g, '\n');
    if (gStart === 0) cleanGap = cleanGap.replace(/^\n+/, '');
    out += cleanGap;
    cursor = gEnd;
  }
  out += code.slice(cursor);
  return out;
}

module.exports = {
  compactRuntimeScript,
};
