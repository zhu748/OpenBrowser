'use strict';

const { webglFragment } = require('./webgl-fragment');

// Ordered fragment of one emitted IIFE; runtime-source.js owns assembly.
module.exports = `  const canvasMark = Number(CFG.canvas?.mark) || 1;
  if (CFG.canvas?.mode === 'blocked') {
    const deny = () => { throw new DOMException('Canvas reading is disabled by permissions policy', 'SecurityError'); };
    replace(globalThis.OffscreenCanvasRenderingContext2D?.prototype, 'getImageData', () => deny);
    replace(globalThis.OffscreenCanvas?.prototype, 'convertToBlob', () => function() {
      return Promise.reject(new DOMException('Canvas reading is disabled by permissions policy', 'SecurityError'));
    });
  } else if (CFG.canvas?.mode === 'noise') {
    const readback = createCanvasReadbackCache();
    const offProto = globalThis.OffscreenCanvas?.prototype;
    const offCtxProto = globalThis.OffscreenCanvasRenderingContext2D?.prototype;
    const offW = offProto && Object.getOwnPropertyDescriptor(offProto, 'width')?.get;
    const offH = offProto && Object.getOwnPropertyDescriptor(offProto, 'height')?.get;
    const offCanvasOf = offCtxProto && Object.getOwnPropertyDescriptor(offCtxProto, 'canvas')?.get;
    const rawOffGet = offCtxProto?.getImageData;
    const readRawOffscreenPixels = (context, width, height) => rawOffGet
      ? rawOffGet.call(context, 0, 0, width, height)
      : context.getImageData(0, 0, width, height);
    installOffscreenCanvasEncoding(globalThis, replace, readback, readRawOffscreenPixels);

    const canvasOf = (ctx) => { try { return offCanvasOf ? offCanvasOf.call(ctx) : ctx.canvas; } catch (_) { return null; } };
    const dimOf = (canvasEl) => {
      if (!canvasEl) return null;
      try {
        return offW && offH ? { width: offW.call(canvasEl), height: offH.call(canvasEl) } : { width: canvasEl.width, height: canvasEl.height };
      } catch (_) { return null; }
    };
    installCanvas2dContextHooks(offCtxProto, replace, {
      mark: canvasMark,
      readback,
      canvasOf,
      dimOf,
      offscreen: true,
    });
    installBlobAndBitmapHooks(globalThis, replace, readback);
    installVideoFrameCopy(globalThis.VideoFrame?.prototype, replace, (data, width, height) => canvasPixelNoise(data, width, height, canvasMark));
  }
  // Worker measureText parity: mirror the document TextMetrics jitter proxy so
  // main-thread and worker OffscreenCanvas metrics stay consistent per origin/seed.
  if (CFG.canvas?.mode === 'noise' && globalThis.OffscreenCanvasRenderingContext2D?.prototype?.measureText) {
    const measureJitterCache = createTextMetricJitterCache(
      String(globalThis.location?.origin || ''),
      String(CFG.seed || CFG.canvas?.mark || '1'),
    );
    installMeasureTextJitter(globalThis.OffscreenCanvasRenderingContext2D.prototype, replace, measureJitterCache);
  }
${webglFragment({ replaceHelper: 'replace', syncSubWindows: false, adoptBridge: false })}`;
