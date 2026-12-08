'use strict';

const { captureImageEncodeOptions } = require('../native-arguments');

function installHtmlCanvasEncoding(target, replace, readRawPixels, applyNoisePixels, readback) {
  const proto = target.HTMLCanvasElement?.prototype;
  if (!proto) return;
  const widthOf = Object.getOwnPropertyDescriptor(proto, 'width')?.get;
  const heightOf = Object.getOwnPropertyDescriptor(proto, 'height')?.get;
  const nativeDrawImage = target.CanvasRenderingContext2D?.prototype?.drawImage;

  const snapshot = (source) => {
    const width = widthOf.call(source), height = heightOf.call(source);
    if (!width || !height) return null;
    const copy = target.document.createElement('canvas');
    copy.width = width;
    copy.height = height;
    const context = copy.getContext('2d');
    if (!context) return null;
    // drawImage reads the canvas bitmap independently of WebGL framebuffer
    // bindings, pixel pack state and readPixels overloads.
    if (typeof nativeDrawImage === 'function') nativeDrawImage.call(context, source, 0, 0);
    else context.drawImage(source, 0, 0);
    const raw = readRawPixels(context, width, height);
    if (readback && readback.matchesCanvas(source, raw)) {
      return { copy: null, image: raw };
    }
    const noised = applyNoisePixels(raw);
    context.putImageData(noised, 0, 0);
    return { copy, image: noised };
  };

  const encode = (original, source, args, typeIndex, isBlob) => {
    const type = args[typeIndex];
    if (!widthOf || !heightOf || typeof type === 'symbol') return Reflect.apply(original, source, args);
    if (type !== null && (typeof type === 'object' || typeof type === 'function')) {
      // Validate the receiver before any side effects from MIME coercion.
      try { widthOf.call(source); } catch (_) { return Reflect.apply(original, source, args); }
      args[typeIndex] = `${type}`;
    }
    let snap;
    try { snap = snapshot(source); } catch (_) { /* Native encoding owns source errors. */ }
    const lossless = !/jpeg|webp/i.test(String(args[typeIndex] || ''));
    if (isBlob && lossless && snap?.image && readback && typeof args[0] === 'function') {
      const userCallback = args[0];
      const imgSnap = snap.image;
      args[0] = (blob) => {
        try { if (blob) readback.recordBlob(blob, imgSnap); } catch (_) {}
        return userCallback(blob);
      };
    }
    const res = Reflect.apply(original, snap?.copy || source, args);
    if (!isBlob && lossless && snap?.image && readback && typeof res === 'string' && res.length > 10 && res !== 'data:,') {
      try { readback.recordDataUrl(res, snap.image); } catch (_) {}
    }
    return res;
  };

  replace(proto, 'toDataURL', (original) => function toDataURL(...args) {
    return encode(original, this, args, 0, false);
  });
  replace(proto, 'toBlob', (original) => function toBlob(...args) {
    if (typeof args[0] !== 'function') return Reflect.apply(original, this, args);
    return encode(original, this, args, 1, true);
  });
}

function installOffscreenCanvasEncoding(target, replace, readback, readRawPixels) {
  const Canvas = target.OffscreenCanvas;
  if (!Canvas?.prototype.convertToBlob) return;
  const widthOf = Object.getOwnPropertyDescriptor(Canvas.prototype, 'width')?.get;
  const heightOf = Object.getOwnPropertyDescriptor(Canvas.prototype, 'height')?.get;
  const nativeDrawImage = target.OffscreenCanvasRenderingContext2D?.prototype?.drawImage;
  replace(Canvas.prototype, 'convertToBlob', (original) => function convertToBlob(options) {
    // The receiver check must stay synchronous: the WebIDL layer throws a
    // TypeError for a non-OffscreenCanvas receiver before any promise exists,
    // and an async wrapper would turn that into a rejected promise — a classic
    // injection-layer oracle. The native width getter only succeeds on real
    // OffscreenCanvas instances (internal slots), so it is a faithful probe.
    if (widthOf) {
      try { widthOf.call(this); } catch (_) {
        throw new (target.TypeError || TypeError)("Failed to execute 'convertToBlob' on 'OffscreenCanvas': Illegal invocation");
      }
    }
    return (async () => {
    const captured = captureImageEncodeOptions(options);
    const priorSnap = readback && widthOf && heightOf ? (() => {
      try { return readback.snapshotForCanvas(this, widthOf.call(this), heightOf.call(this)); }
      catch (_) { return null; }
    })() : null;
    const blob = await original.call(this, captured.options);
    try {
      const bitmap = await target.createImageBitmap(blob);
      let copy;
      let noised;
      try {
        const { width, height } = bitmap;
        copy = new Canvas(width, height);
        const context = copy.getContext('2d');
        if (!context) return blob;
        if (typeof nativeDrawImage === 'function') nativeDrawImage.call(context, bitmap, 0, 0);
        else context.drawImage(bitmap, 0, 0);
        if (priorSnap && readRawPixels && readback.matchesSnapshot(readRawPixels(context, width, height), priorSnap)) {
          readback.recordBlob(blob, priorSnap);
          return blob;
        }
        noised = context.getImageData(0, 0, width, height);
        context.putImageData(noised, 0, 0);
      } finally {
        try { bitmap.close(); } catch (_) {}
      }
      const outBlob = await original.call(copy, captured.replay);
      if (outBlob && noised && readback && !/jpeg|webp/i.test(String(blob?.type || ''))) {
        readback.recordBlob(outBlob, noised);
      }
      return outBlob;
    } catch (_) { return blob; }
    })();
  });
}

module.exports = {
  htmlRuntimeSource: `${installHtmlCanvasEncoding.toString()}\n`,
  offscreenRuntimeSource: `${captureImageEncodeOptions.toString()}\n${installOffscreenCanvasEncoding.toString()}\n`,
};
