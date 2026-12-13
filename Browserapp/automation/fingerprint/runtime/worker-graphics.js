'use strict';

const { webglFragment } = require('./webgl-fragment');

// Ordered fragment of one emitted IIFE; runtime-source.js owns assembly.
module.exports = `  const canvasMark = Number(CFG.canvas?.mark) || 1;
  if (CFG.canvas?.mode === 'blocked') {
    const offProto = globalThis.OffscreenCanvas?.prototype;
    const offCtxProto = globalThis.OffscreenCanvasRenderingContext2D?.prototype;
    const offW = offProto && Object.getOwnPropertyDescriptor(offProto, 'width')?.get;
    const offCanvasOf = offCtxProto && Object.getOwnPropertyDescriptor(offCtxProto, 'canvas')?.get;
    const checkReceiver = (getter, receiver) => {
      if (!receiver || typeof getter !== 'function') return receiver != null;
      try { getter.call(receiver); return true; } catch (_) { return false; }
    };
    const deny = () => { throw new DOMException('Canvas reading is disabled by permissions policy', 'SecurityError'); };
    replace(offCtxProto, 'getImageData', (original) => function getImageData() {
      if (!checkReceiver(offCanvasOf, this)) return Reflect.apply(original, this, arguments);
      return deny();
    });
    replace(offProto, 'convertToBlob', (original) => function convertToBlob() {
      if (!checkReceiver(offW, this)) return Reflect.apply(original, this, arguments);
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
    installVideoFrameCopy(globalThis.VideoFrame?.prototype, replace, (data, width, height, layout) => canvasPixelNoise(data, width, height, canvasMark, { layout }));
  }
  let sanitizeWorkerCanvasFont = null;
  if (CFG.fonts && Array.isArray(CFG.fonts.foreign) && CFG.fonts.foreign.length && globalThis.OffscreenCanvasRenderingContext2D?.prototype) {
    try {
      const foreignFontSet = new Set(CFG.fonts.foreign.map((name) => String(name || '').trim().toLowerCase()).filter(Boolean));
      const RE_FONT_SHORTHAND = /^([\\s\\S]*?\\d+(?:\\.\\d+)?(?:px|pt|em|rem|%)(?:\\s*\\/\\s*[^\\s,]+)?\\s+)([\\s\\S]+)$/i;
      const RE_QUOTED_FAMILY = /^(['"])([\\s\\S]*)\\1$/;
      const splitFamilyList = (value) => {
        const out = [];
        let current = '';
        let quote = null;
        for (let i = 0; i < value.length; i += 1) {
          const ch = value[i];
          if (quote) {
            current += ch;
            if (ch === quote && value[i - 1] !== '\\\\') quote = null;
            continue;
          }
          if (ch === '"' || ch === "'") { quote = ch; current += ch; continue; }
          if (ch === ',') { out.push(current.trim()); current = ''; continue; }
          current += ch;
        }
        if (current.trim()) out.push(current.trim());
        return out;
      };
      const isForeignFamily = (token) => foreignFontSet.has(String(token || '').trim().replace(RE_QUOTED_FAMILY, '$2').trim().toLowerCase());
      sanitizeWorkerCanvasFont = (font) => {
        const text = String(font || '');
        const match = text.match(RE_FONT_SHORTHAND);
        if (!match) return text;
        const families = splitFamilyList(match[2]);
        const kept = families.filter((token) => !isForeignFamily(token));
        const clean = kept.length ? kept.join(', ') : 'monospace';
        return clean === families.join(', ') ? text : match[1] + clean;
      };
      const ctxProto = globalThis.OffscreenCanvasRenderingContext2D.prototype;
      const fontDesc = Object.getOwnPropertyDescriptor(ctxProto, 'font');
      if (fontDesc && typeof fontDesc.get === 'function' && typeof fontDesc.set === 'function') {
        const nativeGet = fontDesc.get;
        const nativeSet = fontDesc.set;
        const originals = new WeakMap();
        Object.defineProperty(ctxProto, 'font', {
          configurable: fontDesc.configurable,
          enumerable: fontDesc.enumerable,
          get: nativeLike(function font() {
            const original = originals.get(this);
            if (original !== undefined) return original;
            return nativeGet.call(this);
          }, nativeGet, 'get font', 0),
          set: nativeLike(function font(value) {
            nativeGet.call(this);
            const original = String(value);
            const clean = sanitizeWorkerCanvasFont(original);
            if (clean === original) {
              originals.delete(this);
              return nativeSet.call(this, value);
            }
            originals.set(this, original);
            return nativeSet.call(this, clean);
          }, nativeSet, 'set font', 1),
        });
      }
    } catch (_) {}
  }
  // Worker measureText parity: mirror the document TextMetrics jitter proxy so
  // main-thread and worker OffscreenCanvas metrics stay consistent per origin/seed.
  if (CFG.canvas?.mode === 'noise' && globalThis.OffscreenCanvasRenderingContext2D?.prototype?.measureText) {
    const measureJitterCache = createTextMetricJitterCache(
      String(globalThis.location?.origin || ''),
      String(CFG.seed || CFG.canvas?.mark || '1'),
    );
    installMeasureTextJitter(globalThis.OffscreenCanvasRenderingContext2D.prototype, replace, measureJitterCache, sanitizeWorkerCanvasFont);
  }
${webglFragment({ replaceHelper: 'replace', syncSubWindows: false, adoptBridge: false })}`;
