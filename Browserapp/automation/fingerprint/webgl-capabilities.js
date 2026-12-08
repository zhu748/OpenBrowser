'use strict';

const { invokeNativeUnsigned } = require('./native-arguments');

// Let WebIDL validate the receiver, arity and numeric conversion exactly once.
// The conversion object only runs after native receiver validation succeeds.
function readWebglParameter(original, receiver, args) {
  const result = invokeNativeUnsigned(original, receiver, args, [0]);
  return { value: result.value, param: result.values[0] };
}

// Runs in the target realm. A persona can lower a driver's limits, but cannot
// grant capabilities the context does not have. Keep native null/error behavior.
function boundWebglLimit(native, requested, param) {
  const target = Number(requested);
  if (!Number.isFinite(target) || target <= 0) return native;
  if (param === 0x0d3a || param === 0x846d) {
    if (!native || native.length !== 2) return native;
    const out = new native.constructor(native);
    if (param === 0x0d3a) {
      out[0] = Math.min(native[0], target);
      out[1] = Math.min(native[1], target);
    } else {
      out[1] = Math.max(native[0], Math.min(native[1], target));
    }
    return out;
  }
  if (typeof native !== 'number' || !Number.isFinite(native)) return native;
  // UNIFORM_BUFFER_OFFSET_ALIGNMENT is a minimum requirement, not a maximum.
  if (param === 0x8a34) return Math.max(native, target);
  return Math.min(native, target);
}

function applyWebglReadPixelsNoise(args, mark, amplitudeNow, stabilityActiveNow, noiseFn, deltaFor, edgeNoiseFn) {
  const pixels = args && args[6];
  if (!pixels || !ArrayBuffer.isView(pixels)) return;
  // Realm-agnostic brand check: a cross-context typed array fails instanceof
  // against this realm's constructor and would skip the noise entirely.
  const pixelTag = Object.prototype.toString.call(pixels);
  if (pixelTag !== '[object Uint8Array]' && pixelTag !== '[object Uint8ClampedArray]') return;
  const width = Math.trunc(Number(args[2]) || 0);
  const height = Math.trunc(Number(args[3]) || 0);
  const format = Number(args[4]);
  const type = Number(args[5]);
  const dstOffset = args.length >= 8 ? Math.trunc(Number(args[7]) || 0) : 0;
  if (width <= 0 || height <= 0 || dstOffset < 0) return;
  if (format !== 0x1908 /* RGBA */ || type !== 0x1401 /* UNSIGNED_BYTE */) return;
  stabilityActiveNow();
  edgeNoiseFn(pixels, width, height, mark, {
    byteOffset: dstOffset,
    maxWidth: 600,
    maxHeight: 600,
    amplitude: amplitudeNow(),
    mask: 1,
    noise: noiseFn,
    deltaFor,
    skipEqualRedAlpha: true,
  });
}

module.exports = { boundWebglLimit, readWebglParameter, applyWebglReadPixelsNoise,
  runtimeSource: `${readWebglParameter.toString()}\n${boundWebglLimit.toString()}\n${applyWebglReadPixelsNoise.toString()}\n` };
