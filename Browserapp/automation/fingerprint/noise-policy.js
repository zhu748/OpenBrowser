'use strict';

// Stable sampling stays deterministic without returning the unmodified pixels.
// Use fewer nonzero samples than normal mode, with the same one-byte bound.
function noiseDelta(value, amplitude) {
  if (amplitude === 1) return value < 0.125 ? -1 : (value >= 0.875 ? 1 : 0);
  return Math.floor(value * amplitude) - Math.floor(amplitude / 2);
}

// Restrict pixel perturbations to opaque pixels on non-uniform boundaries so
// uniform fills and semi-transparent backgrounds keep native browser exactness.
function perturbOpaqueEdgePixels(data, width, height, mark, options = {}) {
  const w = Math.trunc(Number(width) || 0);
  const h = Math.trunc(Number(height) || 0);
  if (!data || w <= 0 || h <= 0) return;

  const ox = Math.trunc(Number(options.originX) || 0);
  const oy = Math.trunc(Number(options.originY) || 0);
  const maxWidth = Math.max(1, Number(options.maxWidth) || 600);
  const maxHeight = Math.max(1, Number(options.maxHeight) || 600);
  const startX = Math.max(0, -ox);
  const startY = Math.max(0, -oy);
  const endX = Math.min(w, maxWidth - ox);
  const endY = Math.min(h, maxHeight - oy);
  if (startX >= endX || startY >= endY) return;

  const baseOffset = Math.trunc(Number(options.byteOffset) || 0);
  const length = data.length;
  const layout = options.layout;
  const stride = layout?.stride ?? w * 4;
  const opaque = Boolean(layout?.opaque);
  const bgra = Boolean(layout?.bgra);
  if (!Number.isSafeInteger(stride) || stride < w * 4 || baseOffset < 0
      || baseOffset + (h - 1) * stride + w * 4 > length) return;

  const ref = options.neighborData || data;
  const rw = options.neighborData ? Math.trunc(Number(options.neighborWidth) || 0) : w;
  const rh = options.neighborData ? Math.trunc(Number(options.neighborHeight) || 0) : h;
  const rox = options.neighborData ? Math.trunc(Number(options.neighborOriginX) || 0) : ox;
  const roy = options.neighborData ? Math.trunc(Number(options.neighborOriginY) || 0) : oy;
  const refBase = options.neighborData ? 0 : baseOffset;
  const refLen = ref.length;
  const refStride = options.neighborData ? rw * 4 : stride;

  let u32 = null;
  if (!opaque && stride === w * 4 && !options.neighborData && typeof Uint32Array === 'function' && data.buffer
      && data.byteLength === length && Number.isInteger(data.byteOffset)
      && ((data.byteOffset + baseOffset) & 3) === 0
      && (data.byteOffset + baseOffset + (w * h * 4)) <= data.buffer.byteLength) {
    u32 = new Uint32Array(data.buffer, data.byteOffset + baseOffset, w * h);
  }

  const samePixel = (offA, cx, cy) => {
    const nx = cx - rox;
    const ny = cy - roy;
    if (nx < 0 || nx >= rw || ny < 0 || ny >= rh) return true;
    const offB = refBase + ny * refStride + nx * 4;
    if (offB + 3 >= refLen) return true;
    return ref[offA] === ref[offB]
      && ref[offA + 1] === ref[offB + 1]
      && ref[offA + 2] === ref[offB + 2]
      && (opaque || ref[offA + 3] === ref[offB + 3]);
  };

  const m = Math.trunc(Number(mark) || 1);
  const amp = Number(options.amplitude) || 1;
  const mask = Number.isInteger(options.mask) ? options.mask : 1;
  const noiseFn = options.noise;
  const deltaFn = options.deltaFor;
  const skipEqualRedAlpha = Boolean(options.skipEqualRedAlpha);

  const edits = [];
  for (let ly = startY; ly < endY; ly += 1) {
    const cy = oy + ly;
    const rowBase = baseOffset + ly * stride;
    const refY = cy - roy;
    for (let lx = startX; lx < endX; lx += 1) {
      const cx = ox + lx;
      let mix = Math.imul((cx + 0x45d9f3b) ^ m, 0x27d4eb2d);
      mix = Math.imul(mix ^ (cy + 0x165667b1), 0x85ebca6b);
      mix ^= mix >>> 15;
      if ((mix & mask) !== 0) continue;

      const offset = rowBase + lx * 4;
      const alpha = opaque ? 255 : data[offset + 3];
      if (alpha !== 255) continue;

      if (u32) {
        const pIdx = ly * w + lx;
        const center = u32[pIdx];
        if ((lx === 0 || u32[pIdx - 1] === center)
          && (lx + 1 === w || u32[pIdx + 1] === center)
          && (ly === 0 || u32[pIdx - w] === center)
          && (ly + 1 === h || u32[pIdx + w] === center)) {
          continue;
        }
      } else {
        const refX = cx - rox;
        const refOffset = refBase + refY * refStride + refX * 4;
        if (refOffset + 3 >= refLen) continue;
        if (samePixel(refOffset, cx - 1, cy)
          && samePixel(refOffset, cx + 1, cy)
          && samePixel(refOffset, cx, cy - 1)
          && samePixel(refOffset, cx, cy + 1)) {
          continue;
        }
      }

      const coordSeed = ((Math.imul(cy + 1, 4099) + cx + ((m ^ (m >>> 16)) & 0xfffff)) & 0x7ffff) + 1;
      const delta = deltaFn(noiseFn(coordSeed), amp);
      if (!delta) continue;

      let ch = ((mix >>> 4) & 0xffff) % 3;
      if (skipEqualRedAlpha && data[offset] === alpha) {
        if (data[offset + 1] !== alpha) ch = 1;
        else if (data[offset + 2] !== alpha) ch = 2;
        else continue;
      }
      if (bgra) ch = 2 - ch;
      const origVal = data[offset + ch];
      let nextVal = origVal + delta;
      if (nextVal < 0 || nextVal > 255) nextVal = origVal - delta;
      nextVal = Math.max(0, Math.min(255, nextVal));
      if (nextVal !== origVal) {
        edits.push(offset + ch, nextVal);
      }
    }
  }

  for (let i = 0; i < edits.length; i += 2) {
    data[edits[i]] = edits[i + 1];
  }
}

function normalizeHost(value) {
  return String(value || '').trim().toLowerCase()
    .replace(/^https?:\/\//, '').replace(/\/.*$/, '')
    .replace(/:\d+$/, '').replace(/^\*\./, '').replace(/^\.+/, '');
}

function normalizeSiteHost(value) {
  return normalizeHost(value).replace(/\.+$/, '');
}

function matchesNormalizedHost(host, pattern) {
  if (!host || !pattern) return false;
  if (pattern.endsWith('.')) {
    const label = pattern.slice(0, -1);
    return host === label || host.startsWith(pattern) || host.endsWith('.' + label);
  }
  return host === pattern || host.endsWith('.' + pattern);
}

function hostMatchesPattern(host, pattern) {
  return matchesNormalizedHost(normalizeSiteHost(host), normalizeHost(pattern));
}

function listIncludesHost(list, host) {
  const normalized = normalizeSiteHost(host);
  return Boolean(normalized) && Array.isArray(list)
    && list.some((pattern) => matchesNormalizedHost(normalized, normalizeHost(pattern)));
}

// One runtime policy for documents and all worker scopes. Resolve against the
// current realm's host: the launch-time snapshot may precede navigation.
const runtimeSource = `
  const noiseDelta = ${noiseDelta.toString()};
  const perturbOpaqueEdgePixels = ${perturbOpaqueEdgePixels.toString()};
  ${normalizeHost.toString()}
  ${normalizeSiteHost.toString()}
  ${matchesNormalizedHost.toString()}
  ${listIncludesHost.toString()}
  const currentHost = () => {
    try {
      const location = globalThis.location;
      if (location?.hostname) return location.hostname;
      // Blob URLs and inherited documents can have an origin without a URL hostname.
      const origin = globalThis.origin ?? location?.origin;
      return origin && origin !== 'null' ? new URL(origin).hostname : '';
    } catch (_) { return ''; }
  };
  let __stabilityVerdict;
  const stabilityActiveNow = () => {
    if (__stabilityVerdict !== undefined) return __stabilityVerdict;
    const st = CFG.stability || {}, host = currentHost();
    if (st.mode === 'off') __stabilityVerdict = false;
    else if (listIncludesHost(st.skipHosts, host)) __stabilityVerdict = false;
    else if (st.mode === 'force') __stabilityVerdict = true;
    else __stabilityVerdict = host ? listIncludesHost(st.hosts, host) : Boolean(st.active);
    return __stabilityVerdict;
  };
  const noiseAmplitudeNow = () => stabilityActiveNow() ? 1 : 3;
  const sampleStepDivisorNow = () => stabilityActiveNow() ? 128 : 64;
`;

module.exports = { noiseDelta, perturbOpaqueEdgePixels, normalizeHost, normalizeSiteHost, hostMatchesPattern, listIncludesHost, runtimeSource };
