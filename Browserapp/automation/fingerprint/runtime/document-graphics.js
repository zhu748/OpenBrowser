'use strict';

const { webglFragment } = require('./webgl-fragment');

// Ordered fragment of one emitted IIFE; runtime-source.js owns assembly.
module.exports = `  // --- canvas ---
  if (CFG.canvas && CFG.canvas.mode === 'blocked') {
    const patchedCanvasBlockedWindows = new WeakSet();
    const patchCanvasBlocked = (targetWin) => {
      if (!targetWin || patchedCanvasBlockedWindows.has(targetWin)) return;
      if (adoptNativeBridgeWrappers(targetWin.HTMLCanvasElement?.prototype, targetWin.CanvasRenderingContext2D?.prototype, targetWin.OffscreenCanvasRenderingContext2D?.prototype, targetWin.OffscreenCanvas?.prototype)) {
        try { patchedCanvasBlockedWindows.add(targetWin); } catch (_) {}
        return;
      }
      try { patchedCanvasBlockedWindows.add(targetWin); } catch (_) {}
      const htmlProto = targetWin.HTMLCanvasElement?.prototype;
      const offProto = targetWin.OffscreenCanvas?.prototype;
      const ctx2dProto = targetWin.CanvasRenderingContext2D?.prototype;
      const offCtxProto = targetWin.OffscreenCanvasRenderingContext2D?.prototype;
      const htmlWidth = htmlProto && Object.getOwnPropertyDescriptor(htmlProto, 'width')?.get;
      const offWidth = offProto && Object.getOwnPropertyDescriptor(offProto, 'width')?.get;
      const ctx2dCanvas = ctx2dProto && Object.getOwnPropertyDescriptor(ctx2dProto, 'canvas')?.get;
      const offCtxCanvas = offCtxProto && Object.getOwnPropertyDescriptor(offCtxProto, 'canvas')?.get;
      const isHtmlCanvas = (v) => { if (!v || typeof htmlWidth !== 'function') return v != null; try { htmlWidth.call(v); return true; } catch (_) { return false; } };
      const isOffscreenCanvas = (v) => { if (!v || typeof offWidth !== 'function') return v != null; try { offWidth.call(v); return true; } catch (_) { return false; } };
      const is2dCtx = (v) => { if (!v || typeof ctx2dCanvas !== 'function') return v != null; try { ctx2dCanvas.call(v); return true; } catch (_) { return false; } };
      const isOffCtx = (v) => { if (!v || typeof offCtxCanvas !== 'function') return v != null; try { offCtxCanvas.call(v); return true; } catch (_) { return false; } };
      const deny = () => { throw new DOMException('Canvas reading is disabled by permissions policy', 'SecurityError'); };
      try {
        replaceMethod(htmlProto, 'toDataURL', (original) => guardReceiver(original, isHtmlCanvas, deny));
        replaceMethod(htmlProto, 'toBlob', (original) => guardReceiver(original, isHtmlCanvas, function toBlob(callback) {
          if (typeof callback === 'function') queueMicrotask(() => callback(null));
        }));
        replaceMethod(ctx2dProto, 'getImageData', (original) => guardReceiver(original, is2dCtx, deny));
        replaceMethod(offCtxProto, 'getImageData', (original) => guardReceiver(original, isOffCtx, deny));
        replaceMethod(offProto, 'convertToBlob', (original) => guardReceiver(original, isOffscreenCanvas, function convertToBlob() {
          return Promise.reject(new DOMException('Canvas reading is disabled by permissions policy', 'SecurityError'));
        }));
      } catch (_) {}
    };
    patchCanvasBlocked(globalThis);
    subWindowSyncHooks.push((subWin) => { patchCanvasBlocked(subWin); });
  } else if (CFG.canvas && CFG.canvas.mode === 'noise') {
    const mark = Number(CFG.canvas.mark) || 1;
    const readback = createCanvasReadbackCache();
    const webglCanvases = new WeakSet();

    const patchedCanvasWindows = new WeakSet();
    const patchCanvasForWindow = (targetWin) => {
      if (!targetWin || patchedCanvasWindows.has(targetWin)) return;
      if (adoptNativeBridgeWrappers(targetWin.HTMLCanvasElement?.prototype, targetWin.CanvasRenderingContext2D?.prototype, targetWin.OffscreenCanvasRenderingContext2D?.prototype, targetWin.OffscreenCanvas?.prototype)) {
        try { patchedCanvasWindows.add(targetWin); } catch (_) {}
        return;
      }
      try { patchedCanvasWindows.add(targetWin); } catch (_) {}
      try {
        const measureJitterCache = createTextMetricJitterCache(
          String(targetWin?.location?.origin || globalThis.location?.origin || ''),
          String(CFG.seed || CFG.canvas?.mark || '1'));
        const htmlProto = targetWin.HTMLCanvasElement?.prototype;
        const offProto = targetWin.OffscreenCanvas?.prototype;
        const htmlW = htmlProto && Object.getOwnPropertyDescriptor(htmlProto, 'width')?.get;
        const htmlH = htmlProto && Object.getOwnPropertyDescriptor(htmlProto, 'height')?.get;
        const offW = offProto && Object.getOwnPropertyDescriptor(offProto, 'width')?.get;
        const offH = offProto && Object.getOwnPropertyDescriptor(offProto, 'height')?.get;
        const imgProto = targetWin.HTMLImageElement?.prototype;
        const imgCurrentSrc = imgProto && Object.getOwnPropertyDescriptor(imgProto, 'currentSrc')?.get;
        const imgSrc = imgProto && Object.getOwnPropertyDescriptor(imgProto, 'src')?.get;
        const imgUrlOf = imgCurrentSrc ? (el) => { try { return imgCurrentSrc.call(el) || imgSrc?.call(el) || ''; } catch (_) { return ''; } } : null;
        const dimOf = (canvasEl, isOffscreen) => {
          if (!canvasEl) return null;
          try {
            if (isOffscreen && offW && offH) return { width: offW.call(canvasEl), height: offH.call(canvasEl) };
            if (!isOffscreen && htmlW && htmlH) return { width: htmlW.call(canvasEl), height: htmlH.call(canvasEl) };
            return { width: canvasEl.width, height: canvasEl.height };
          } catch (_) { return null; }
        };
        const hookGetAndPut = (proto, isOffscreen) => {
          if (!proto) return null;
          const canvasGetter = Object.getOwnPropertyDescriptor(proto, 'canvas')?.get;
          const canvasOf = (ctx) => { try { return canvasGetter ? canvasGetter.call(ctx) : ctx.canvas; } catch (_) { return null; } };
          const originalGet = installCanvas2dContextHooks(proto, replaceMethod, {
            mark,
            readback,
            canvasOf,
            dimOf,
            offscreen: isOffscreen,
            imgUrlOf,
          });
          installMeasureTextJitter(proto, replaceMethod, measureJitterCache, sanitizeCanvasFontShorthand);
          return originalGet;
        };

        const rawGet2d = targetWin.CanvasRenderingContext2D?.prototype?.getImageData;
        const rawGetOffscreen = targetWin.OffscreenCanvasRenderingContext2D?.prototype?.getImageData;
        const readRawCanvasPixels = (context, width, height) => rawGet2d
          ? rawGet2d.call(context, 0, 0, width, height)
          : context.getImageData(0, 0, width, height);
        const readRawOffscreenPixels = (context, width, height) => rawGetOffscreen
          ? rawGetOffscreen.call(context, 0, 0, width, height)
          : context.getImageData(0, 0, width, height);
        const applyCanvasPixels = (image) => applyCanvasNoise(image, mark);
        installHtmlCanvasEncoding(targetWin, replaceMethod, readRawCanvasPixels, applyCanvasPixels, readback);
        installOffscreenCanvasEncoding(targetWin, replaceMethod, readback, readRawOffscreenPixels);

        const rawGet = hookGetAndPut(targetWin.CanvasRenderingContext2D?.prototype, false);
        hookGetAndPut(targetWin.OffscreenCanvasRenderingContext2D?.prototype, true);
        installBlobAndBitmapHooks(targetWin, replaceMethod, readback, imgUrlOf);

        const readCanvasPixels = (context, width, height) => {
          return rawGet ? applyCanvasNoise(rawGet.call(context, 0, 0, width, height), mark)
            : context.getImageData(0, 0, width, height);
        };

        installVideoFrameCopy(targetWin.VideoFrame?.prototype, replaceMethod, (data, width, height, layout) => canvasPixelNoise(data, width, height, mark, { layout }));

        const gpuQueueProto = targetWin.GPUQueue ? targetWin.GPUQueue.prototype : null;
        if (gpuQueueProto && typeof gpuQueueProto.copyExternalImageToTexture === 'function') {
          const sourceSize = (value) => {
            try {
              const w = Math.round(Number(value.width || value.displayWidth || value.codedWidth || 0)) || 0;
              const h = Math.round(Number(value.height || value.displayHeight || value.codedHeight || 0)) || 0;
              return w > 0 && h > 0 ? { width: w, height: h } : null;
            } catch (_) { return null; }
          };
          const maskedCopyOf = (value) => {
            const size = sourceSize(value);
            if (!size || webglCanvases.has(value) || readback.lookupSource(value, imgUrlOf)) return null;
            try {
              const doc = (value && value.ownerDocument) || (targetWin && targetWin.document) || document;
              const copy = doc.createElement('canvas');
              copy.width = size.width;
              copy.height = size.height;
              const surface = copy.getContext('2d');
              if (!surface) return null;
              surface.drawImage(value, 0, 0, size.width, size.height);
              surface.putImageData(readCanvasPixels(surface, size.width, size.height), 0, 0);
              return copy;
            } catch (_) { return null; }
          };
          replaceMethod(gpuQueueProto, 'copyExternalImageToTexture', (original) => function copyExternalImageToTexture(source, destination, copySize) {
            try {
              if (source && source.source) {
                const masked = maskedCopyOf(source.source);
                if (masked) {
                  const swapped = {};
                  for (const key of Object.keys(source)) swapped[key] = source[key];
                  swapped.source = masked;
                  return original.call(this, swapped, destination, copySize);
                }
              }
            } catch (_) {}
            return original.apply(this, arguments);
          });
        }

        // Track WebGL canvases for the GPUQueue source policy. A blocked
        // profile installs its own context wrapper below.
        if (CFG.webgl?.mode !== 'blocked') {
          const trackContext = (proto, htmlCanvas) => replaceMethod(proto, 'getContext', (original) => function getContext(...args) {
            const { value, text } = invokeNativeText(original, this, args);
            if (value && isWebglContext(text, htmlCanvas)) webglCanvases.add(this);
            return value;
          });
          trackContext(targetWin.HTMLCanvasElement?.prototype, true);
          trackContext(targetWin.OffscreenCanvas?.prototype, false);
        }
      } catch (_) {}
    };

    patchCanvasForWindow(globalThis);
    subWindowSyncHooks.push((subWin) => { patchCanvasForWindow(subWin); });
  }

${webglFragment({ replaceHelper: 'replaceMethod', syncSubWindows: true, adoptBridge: true })}
  // --- client rects ---
  if (CFG.clientRects && CFG.clientRects.mode === 'noise') {
    try {
      const mark = Number(CFG.clientRects.mark) || 1;
      // Bucket width is what makes two profiles distinguishable. The original 7-way residue
      // collides for roughly one in seven seed pairs, and when it collides two *different* profiles
      // measure byte-identical ClientRects -- the exact cross-profile differentiation this layer
      // exists to provide. Use much finer residues (97 / 89 buckets) so the offsets almost never
      // coincide, while keeping every offset far below one CSS pixel so the value stays plausible
      // for a real device.
      const absMark = Math.abs(Math.trunc(mark)) || 1;
      const noisePx = ((absMark % 97) - 48) * 0.00001;
      const noiseSize = ((absMark % 89) - 44) * 0.00001;

      const rectListStates = new WeakMap();

      const ensureRectListAccessor = (rectListProto, key, serve) => {
        if (!rectListProto) return false;
        const descriptor = Object.getOwnPropertyDescriptor(rectListProto, key);
        if (!descriptor || typeof descriptor.get !== 'function') return false;
        const nativeGet = descriptor.get;
        Object.defineProperty(rectListProto, key, nativeAccessor(key, {
          configurable: descriptor.configurable,
          enumerable: descriptor.enumerable,
          get() {
            if (!this || (typeof this !== 'object' && typeof this !== 'function')) return nativeGet.call(this);
            const state = rectListStates.get(this);
            if (state) return serve(state);
            return nativeGet.call(this);
          },
          set: descriptor.set,
        }));
        return true;
      };

      const ensureRectListMethod = (rectListProto, key, serve) => {
        if (!rectListProto) return false;
        const descriptor = Object.getOwnPropertyDescriptor(rectListProto, key);
        if (!descriptor || typeof descriptor.value !== 'function') return false;
        const nativeMethod = descriptor.value;
        Object.defineProperty(rectListProto, key, {
          configurable: descriptor.configurable,
          enumerable: descriptor.enumerable,
          writable: descriptor.writable,
          value: nativeLike(function (...args) {
            if (!this || (typeof this !== 'object' && typeof this !== 'function')) return nativeMethod.apply(this, args);
            const state = rectListStates.get(this);
            if (state) return serve(state, args);
            return nativeMethod.apply(this, args);
          }, nativeMethod),
        });
        return true;
      };

      const patchedClientRectWindows = new WeakSet();
      const patchClientRectsForWindow = (targetWin) => {
        if (!targetWin || patchedClientRectWindows.has(targetWin)) return;
        // Only the two geometry methods this layer owns may veto the patch. Scanning every own
        // member of Element.prototype was wrong: the font shield installs Element.prototype
        // .getAttribute through nativeLike(), which carries the same bridge marker, so
        // adoptNativeBridgeWrappers() reported "already patched" on every document and the whole
        // clientRects layer bailed out. Every profile then measured identical rects -- visible to
        // any page that compares two environments, and the reason the cross-profile audit failed.
        const rectMethodAlreadyBridged = (proto, key) => {
          if (!proto) return false;
          const descriptor = Object.getOwnPropertyDescriptor(proto, key);
          const fn = descriptor && descriptor.value;
          const state = inspectBridge(fn);
          if (!state) return false;
          try { nativeSource.set(fn, state.nativeText || ('function ' + (fn.name || key) + '() { [native code] }')); } catch (_) {}
          return true;
        };
        const alreadyPatchedByUs = ['getBoundingClientRect', 'getClientRects'].some((key) => (
          rectMethodAlreadyBridged(targetWin.Element && targetWin.Element.prototype, key)
          || rectMethodAlreadyBridged(targetWin.Range && targetWin.Range.prototype, key)
        ));
        if (alreadyPatchedByUs) {
          try { patchedClientRectWindows.add(targetWin); } catch (_) {}
          return;
        }
        try { patchedClientRectWindows.add(targetWin); } catch (_) {}
        const TargetDOMRect = targetWin.DOMRect || globalThis.DOMRect;
        const targetDOMRectListProto = targetWin.DOMRectList ? targetWin.DOMRectList.prototype : null;

        if (targetDOMRectListProto) {
          ensureRectListAccessor(targetDOMRectListProto, 'length', (state) => state.length);
          ensureRectListMethod(targetDOMRectListProto, 'item', (state, args) => {
            const index = Math.trunc(Number(args[0]) || 0);
            return index >= 0 && index < state.length ? state.rects[index] : null;
          });
          if (typeof Symbol !== 'undefined' && Symbol.iterator) {
            ensureRectListMethod(targetDOMRectListProto, Symbol.iterator, (state) => state.rects[Symbol.iterator]());
          }
        }

        const makeRectList = (rects) => {
          const list = Object.create(targetDOMRectListProto || globalThis.DOMRectList?.prototype || Object.prototype);
          const state = { length: rects.length, rects: rects.slice() };
          rectListStates.set(list, state);
          for (let i = 0; i < state.length; i += 1) {
            Object.defineProperty(list, String(i), {
              value: state.rects[i],
              enumerable: true,
              configurable: true,
              writable: false,
            });
          }
          return list;
        };

        // A Range measures its commonAncestorContainer; an Element measures itself. Both must be
        // font-sanitised so a foreign family cannot leak host metrics through layout probes.
        const scopeTargetFor = (receiver, isRange) => {
          if (!isRange) return receiver;
          try {
            const c = receiver && receiver.commonAncestorContainer;
            if (!c) return null;
            return c.nodeType === 1 ? c : (c.parentElement || null);
          } catch (_) { return null; }
        };

        const patchRect = (proto, method, isRange = false) => {
          if (!proto || !proto[method]) return;
          replaceMethod(proto, method, (original) => function() {
            const run = () => {
              const rect = original.apply(this, arguments);
              if (!rect) return rect;
              try {
                const x = rect.x + noisePx, y = rect.y + noisePx;
                const width = rect.width === 0 ? 0 : Math.max(0, rect.width + noiseSize);
                const height = rect.height === 0 ? 0 : Math.max(0, rect.height + noiseSize);
                return TargetDOMRect && TargetDOMRect.fromRect ? TargetDOMRect.fromRect({ x, y, width, height }) : rect;
              } catch (_) { return rect; }
            };
            return sanitizeElementFontScope(scopeTargetFor(this, isRange), run);
          });
        };

        const patchList = (proto, method, isRange = false) => {
          if (!proto || !proto[method]) return;
          replaceMethod(proto, method, (original) => function() {
            const run = () => {
              const list = original.apply(this, arguments);
              if (!list) return list;
              try {
                const rects = [];
                for (let i = 0; i < list.length; i += 1) {
                  const rect = list[i];
                  const width = rect.width === 0 ? 0 : Math.max(0, rect.width + noiseSize);
                  const height = rect.height === 0 ? 0 : Math.max(0, rect.height + noiseSize);
                  rects.push(TargetDOMRect && TargetDOMRect.fromRect
                    ? TargetDOMRect.fromRect({ x: rect.x + noisePx, y: rect.y + noisePx, width, height })
                    : rect);
                }
                return makeRectList(rects);
              } catch (_) { return list; }
            };
            return sanitizeElementFontScope(scopeTargetFor(this, isRange), run);
          });
        };

        if (targetWin === globalThis) {
          if (typeof Element !== 'undefined') {
            patchRect(Element.prototype, 'getBoundingClientRect');
            patchList(Element.prototype, 'getClientRects');
          }
          if (globalThis.Range) {
            patchRect(Range.prototype, 'getBoundingClientRect', true);
            patchList(Range.prototype, 'getClientRects', true);
          }
        } else {
          if (targetWin.Element) {
            patchRect(targetWin.Element.prototype, 'getBoundingClientRect');
            patchList(targetWin.Element.prototype, 'getClientRects');
          }
          if (targetWin.Range) {
            patchRect(targetWin.Range.prototype, 'getBoundingClientRect', true);
            patchList(targetWin.Range.prototype, 'getClientRects', true);
          }
        }
      };

      patchClientRectsForWindow(globalThis);
      subWindowSyncHooks.push((subWin) => { patchClientRectsForWindow(subWin); });
    } catch (_) {}
  }

`;
