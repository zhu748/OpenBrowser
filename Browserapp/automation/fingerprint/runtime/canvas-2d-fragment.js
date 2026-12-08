'use strict';

// Shared Canvas 2D readback, roundtrip bitmap/blob tracking, and TextMetrics
// jitter hooks used by both document and worker graphics layers.
function installCanvas2dContextHooks(proto, replace, options) {
  if (!proto) return null;
  const { mark, readback, canvasOf, dimOf, offscreen, imgUrlOf } = options;
  const originalGet = replace(proto, 'getImageData', (original) => function getImageData(sx, sy, sw, sh) {
    const result = original.apply(this, arguments);
    try {
      const data = canvasBytePixels(result);
      if (!data) return result;
      const rw = canvasImageWidth.call(result);
      const rh = canvasImageHeight.call(result);
      const ox = typeof sx === 'number' && Number.isFinite(sx) ? Math.trunc(sx) : 0;
      const oy = typeof sy === 'number' && Number.isFinite(sy) ? Math.trunc(sy) : 0;
      const isw = typeof sw === 'number' && Number.isFinite(sw) ? Math.trunc(sw) : rw;
      const ish = typeof sh === 'number' && Number.isFinite(sh) ? Math.trunc(sh) : rh;
      const rx = isw < 0 ? ox + isw : ox;
      const ry = ish < 0 ? oy + ish : oy;
      if (readback.matches(this, result, [rx, ry, rw, rh])) return readback.tag(result);
      let neighbor = null;
      if (typeof sx === 'number' && typeof sy === 'number' && typeof sw === 'number' && typeof sh === 'number') {
        const dim = dimOf(canvasOf(this), offscreen);
        const cw = dim ? dim.width : rw;
        const ch = dim ? dim.height : rh;
        if (rx !== 0 || ry !== 0 || rw < cw || rh < ch) {
          const bx0 = Math.max(0, rx - 1);
          const by0 = Math.max(0, ry - 1);
          const bx1 = Math.min(cw, rx + rw + 1);
          const by1 = Math.min(ch, ry + rh + 1);
          if (bx1 > bx0 && by1 > by0 && (bx0 < rx || by0 < ry || bx1 > rx + rw || by1 > ry + rh)) {
            try {
              const cs = canvasImageColorSpace?.call(result);
              const bImg = cs && cs !== 'srgb'
                ? original.call(this, bx0, by0, bx1 - bx0, by1 - by0, { colorSpace: cs })
                : original.call(this, bx0, by0, bx1 - bx0, by1 - by0);
              const bData = canvasBytePixels(bImg);
              if (bData) neighbor = { data: bData, width: bx1 - bx0, height: by1 - by0, x: bx0, y: by0 };
            } catch (_) {}
          }
        }
      }
      const noised = neighbor
        ? applyCanvasNoise(result, mark, rx, ry, neighbor.data, neighbor.width, neighbor.height, neighbor.x, neighbor.y)
        : applyCanvasNoise(result, mark, rx, ry);
      try { readback.tag(noised); } catch (_) {}
      return noised;
    } catch (_) {
      return result;
    }
  });
  if (proto.putImageData) {
    replace(proto, 'putImageData', (origPut) => function putImageData(...args) {
      const result = origPut.apply(this, args);
      try { readback.wrote(this, args, canvasOf(this)); } catch (_) {}
      return result;
    });
  }
  if (proto.drawImage) {
    replace(proto, 'drawImage', (origDraw) => function drawImage(...args) {
      const result = origDraw.apply(this, arguments);
      try {
        const snap = readback.lookupSource(args[0], imgUrlOf);
        if (snap) {
          const okArgs = (args.length === 3 && args[1] === 0 && args[2] === 0)
            || (args.length === 5 && args[1] === 0 && args[2] === 0 && args[3] === snap.width && args[4] === snap.height)
            || (args.length === 9 && args[1] === 0 && args[2] === 0 && args[3] === snap.width && args[4] === snap.height
                && args[5] === 0 && args[6] === 0 && args[7] === snap.width && args[8] === snap.height);
          const canvasEl = okArgs ? canvasOf(this) : null;
          const dim = canvasEl ? dimOf(canvasEl, offscreen) : null;
          if (dim && dim.width === snap.width && dim.height === snap.height) {
            readback.recordExternal(this, snap, canvasEl);
          }
        }
      } catch (_) {}
      return result;
    });
  }
  return originalGet;
}

function installBlobAndBitmapHooks(targetScope, replace, readback, imgUrlOf) {
  if (!targetScope) return;
  if (targetScope.URL && typeof targetScope.URL.createObjectURL === 'function') {
    replace(targetScope.URL, 'createObjectURL', (original) => function createObjectURL(obj) {
      const url = original.apply(this, arguments);
      try { readback.recordBlobUrl(url, obj); } catch (_) {}
      return url;
    });
  }
  if (typeof targetScope.createImageBitmap === 'function') {
    replace(targetScope, 'createImageBitmap', (original) => function createImageBitmap(source) {
      const promise = original.apply(this, arguments);
      const snap = arguments.length === 1 ? readback.lookupSource(source, imgUrlOf) : null;
      if (!snap || !promise || typeof promise.then !== 'function') return promise;
      return promise.then((bitmap) => {
        try { if (bitmap) readback.recordBitmap(bitmap, snap); } catch (_) {}
        return bitmap;
      });
    });
  }
}

function installMeasureTextJitter(proto, replace, measureJitterCache, sanitizeFont) {
  if (!proto || !proto.measureText) return;
  replace(proto, 'measureText', (origMeasure) => function measureText(text, ...args) {
    let currentFont;
    let temporaryFont;
    let fontSwapped = false;
    if (sanitizeFont) {
      currentFont = String(this.font || '');
      const cleanFont = sanitizeFont(currentFont);
      if (cleanFont !== currentFont) {
        try {
          this.font = cleanFont;
          temporaryFont = String(this.font || '');
          fontSwapped = true;
        } catch (_) {}
      }
    }
    let call;
    try {
      call = invokeNativeText(origMeasure, this, arguments);
    } finally {
      if (fontSwapped) {
        try { if (String(this.font || '') === temporaryFont) this.font = currentFont; } catch (_) {}
      }
    }
    const tm = call.value;
    try {
      const metricFont = String(this.font || '');
      const { jitter, widthJitter } = measureJitterCache.get(sanitizeFont ? sanitizeFont(metricFont) : metricFont, call.text);
      return new Proxy(tm, {
        get(target, prop) {
          if (prop === 'constructor') return target.constructor;
          const val = Reflect.get(target, prop, target);
          if (typeof val === 'number') {
            if (prop === 'width') return val === 0 ? 0 : Math.max(0, val + widthJitter);
            if (prop === 'actualBoundingBoxRight') return val + jitter;
            if (prop === 'actualBoundingBoxLeft') return val - jitter;
            if (prop === 'actualBoundingBoxAscent') return val + (jitter * 0.5);
            if (prop === 'actualBoundingBoxDescent') return val - (jitter * 0.5);
            if (prop === 'fontBoundingBoxAscent') return val + (jitter * 0.5);
            if (prop === 'fontBoundingBoxDescent') return val - (jitter * 0.5);
            if (prop === 'fontBoundingBoxLeft') return val - jitter;
            if (prop === 'fontBoundingBoxRight') return val + jitter;
            if (prop === 'alphabeticBaseline' || prop === 'ideographicBaseline' || prop === 'hangingBaseline') {
              return val + (jitter * 0.25);
            }
          }
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
    } catch (_) {
      return tm;
    }
  });
}

module.exports = {
  runtimeSource: `${installCanvas2dContextHooks.toString()}\n${installBlobAndBitmapHooks.toString()}\n${installMeasureTextJitter.toString()}\n`,
};
