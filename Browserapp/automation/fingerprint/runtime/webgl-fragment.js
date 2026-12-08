'use strict';

function webglFragment({ replaceHelper, syncSubWindows = false, adoptBridge = false }) {
  const replace = replaceHelper;
  const blockedBlock = syncSubWindows
    ? `    const patchWebglBlocked = (target) => {
      blockWebglContext(target.HTMLCanvasElement?.prototype, ${replace}, true);
      blockWebglContext(target.OffscreenCanvas?.prototype, ${replace}, false);
    };
    patchWebglBlocked(globalThis);
    subWindowSyncHooks.push(patchWebglBlocked);`
    : `    blockWebglContext(globalThis.OffscreenCanvas?.prototype, ${replace}, false);`;

  const adoptLine = adoptBridge
    ? `        if (adoptNativeBridgeWrappers(win.WebGLRenderingContext?.prototype, win.WebGL2RenderingContext?.prototype)) return true;`
    : `        const _unused = win; void _unused;`;

  const installWindowsBlock = syncSubWindows
    ? `      patchWebglWindow(globalThis);
      const patchedWebglWindows = new WeakSet();
      subWindowSyncHooks.push((subWin) => {
        if (!subWin || patchedWebglWindows.has(subWin)) return;
        try { patchedWebglWindows.add(subWin); } catch (_) {}
        patchWebglWindow(subWin);
      });`
    : `      patchWebglWindow(globalThis);`;

  return `  // --- webgl ---
  if (CFG.webgl && CFG.webgl.mode === 'blocked') {
${blockedBlock}
  } else if (CFG.webgl && (CFG.webgl.mode === 'noise' || (CFG.webgl.metaMode && CFG.webgl.metaMode !== 'real'))) {
    try {
      const mark = Number(CFG.webgl.mark) || 1;
      const metaMode = String(CFG.webgl.metaMode || 'noise');
      const pixelNoise = CFG.webgl.mode === 'noise';
      const enabledDebugExts = new WeakSet();
      const precisionOverridesMap = new WeakMap();

      const osName = String(CFG.os || '').toLowerCase();
      const isMobilePersona = Boolean(CFG.mobile) || osName === 'android' || osName === 'ios'
        || Boolean(CFG.platform && /Android|iPhone|iPad/i.test(CFG.platform))
        || Boolean(CFG.webgl?.gpu?.vendor && /qualcomm|arm/i.test(CFG.webgl.gpu.vendor));

      const targetGpuVendor = (() => {
        const gv = String(CFG.webgl?.gpu?.vendor || '').toLowerCase();
        if (gv) return gv;
        const v = String(CFG.webgl?.vendor || '').toLowerCase();
        const r = String(CFG.webgl?.renderer || '').toLowerCase();
        if (v.includes('nvidia') || r.includes('nvidia')) return 'nvidia';
        if (v.includes('amd') || v.includes('ati') || r.includes('amd') || r.includes('radeon')) return 'amd';
        if (v.includes('intel') || r.includes('intel')) return 'intel';
        if (v.includes('apple') || r.includes('apple')) return 'apple';
        return '';
      })();

      const isDisallowedVendorExtension = (name) => {
        if (!targetGpuVendor || metaMode === 'real') return false;
        const lower = String(name || '').toLowerCase();
        if (lower.startsWith('nv_') && targetGpuVendor !== 'nvidia') return true;
        if (lower.startsWith('amd_') && targetGpuVendor !== 'amd') return true;
        if (lower.startsWith('intel_') && targetGpuVendor !== 'intel') return true;
        if (lower.startsWith('qcom_') && targetGpuVendor !== 'qualcomm') return true;
        return false;
      };

      const patchPrecisionFormatProto = (proto) => {
        if (!proto) return;
        for (const prop of ['rangeMin', 'rangeMax', 'precision']) {
          const desc = Object.getOwnPropertyDescriptor(proto, prop);
          if (desc && typeof desc.get === 'function') {
            const nativeGet = desc.get;
            Object.defineProperty(proto, prop, {
              configurable: desc.configurable,
              enumerable: desc.enumerable,
              get: nativeLike(function () {
                const custom = precisionOverridesMap.get(this);
                if (custom && typeof custom[prop] === 'number') {
                  return custom[prop];
                }
                return nativeGet.call(this);
              }, nativeGet, 'get ' + prop, 0),
              set: desc.set,
            });
          }
        }
      };

      // WebGL2 PBO readPixels defers the bytes to the pack buffer; the noise is
      // applied when getBufferSubData hands them back to JS. Track the pending
      // geometry per context so the readback perturbs the same pixels the direct
      // readPixels path would (FNV-style coordinates, same mark and amplitude).
      const pboReads = new WeakMap();
      const recordPboRead = (ctx, args, nativeGetParameter) => {
        const width = Math.trunc(Number(args[2]) || 0);
        const height = Math.trunc(Number(args[3]) || 0);
        const format = Number(args[4]);
        const type = Number(args[5]);
        const byteOffset = Math.trunc(Number(args[6]) || 0);
        if (width <= 0 || height <= 0 || byteOffset < 0) return;
        if (format !== 0x1908 /* RGBA */ || type !== 0x1401 /* UNSIGNED_BYTE */) return;
        let buffer = null;
        try { buffer = nativeGetParameter.call(ctx, 0x88ED /* PIXEL_PACK_BUFFER_BINDING */); } catch (_) { return; }
        if (!buffer) return;
        let queue = pboReads.get(ctx);
        if (!queue) { queue = []; pboReads.set(ctx, queue); }
        queue.push({ buffer, width, height });
        if (queue.length > 8) queue.shift();
      };
      const applyPboReadbackNoise = (ctx, args, nativeGetParameter, mark, amplitudeNow, stabilityActiveNow, noiseFn, deltaFor, edgeNoiseFn) => {
        if (Number(args[0]) !== 0x88EB /* PIXEL_PACK_BUFFER */) return;
        const dst = args[2];
        if (!dst || !ArrayBuffer.isView(dst)) return;
        const tag = Object.prototype.toString.call(dst);
        if (tag !== '[object Uint8Array]' && tag !== '[object Uint8ClampedArray]') return;
        const queue = pboReads.get(ctx);
        if (!queue || !queue.length) return;
        let buffer = null;
        try { buffer = nativeGetParameter.call(ctx, 0x88ED); } catch (_) { return; }
        if (!buffer) return;
        let entryIdx = -1;
        for (let i = queue.length - 1; i >= 0; i -= 1) {
          if (queue[i].buffer === buffer) { entryIdx = i; break; }
        }
        if (entryIdx === -1) return;
        const entry = queue[entryIdx];
        queue.splice(entryIdx, 1);
        const dstOffset = args.length >= 4 ? Math.trunc(Number(args[3]) || 0) : 0;
        if (dstOffset < 0) return;
        const copyLen = args.length >= 5 && Number(args[4]) !== undefined ? Math.trunc(Number(args[4]) || 0) : (dst.length - dstOffset);
        // Partial readbacks smaller than the recorded rectangle have no stable
        // geometry; the common full-rectangle form is the fingerprinting path.
        if (copyLen < entry.width * entry.height * 4) return;
        stabilityActiveNow();
        edgeNoiseFn(dst, entry.width, entry.height, mark, {
          byteOffset: dstOffset,
          maxWidth: 600,
          maxHeight: 600,
          amplitude: amplitudeNow(),
          mask: 1,
          noise: noiseFn,
          deltaFor,
          skipEqualRedAlpha: true,
        });
      };

      const patchWebglProto = (proto) => {
        if (!proto) return;
        // Captured before any patching below: the PBO tracker needs the native
        // parameter getter to ask for the bound pack buffer.
        const nativeGetParameter = proto.getParameter;
        if (metaMode !== 'real') {
          const nativeIsContextLost = proto.isContextLost;
          if (proto.getParameter) {
            ${replace}(proto, 'getParameter', (original) => function(param) {
              const queried = readWebglParameter(original, this, arguments);
              const native = queried.value;
              const enumValue = queried.param;
              if (enumValue === 0x9245 || enumValue === 0x9246) {
                if (!enabledDebugExts.has(this)) return native;
                try { if (typeof nativeIsContextLost === 'function' && nativeIsContextLost.call(this)) return null; } catch (_) {}
                if (metaMode === 'blocked') return '';
                if (enumValue === 0x9245) {
                  if (CFG.webgl.vendor) return CFG.webgl.vendor;
                  // A persona may carry only a renderer; a stock build never answers
                  // an empty vendor, so derive the family string from the GPU identity.
                  if (targetGpuVendor === 'nvidia') return 'Google Inc. (NVIDIA)';
                  if (targetGpuVendor === 'amd') return 'Google Inc. (AMD)';
                  if (targetGpuVendor === 'intel') return 'Google Inc. (Intel)';
                  if (targetGpuVendor === 'apple') return 'Google Inc. (Apple)';
                  return 'Google Inc.';
                }
                return CFG.webgl.renderer || CFG.webgl.vendor || '';
              }
              if (native === null) return native;
              const limits = CFG.webgl && CFG.webgl.limits;
              if (limits) {
                const key = enumValue === 0x0d3a ? 0x84e8 : enumValue;
                if (Object.prototype.hasOwnProperty.call(limits, key)) {
                  return boundWebglLimit(native, limits[key], enumValue);
                }
              }
              return native;
            });
          }
          if (proto.getShaderPrecisionFormat) {
            ${replace}(proto, 'getShaderPrecisionFormat', (original) => function(shaderType, precisionType) {
              const invocation = invokeNativeUnsigned(original, this, arguments, [0, 1]);
              const fmt = invocation.value;
              precisionType = invocation.values[1];
              if (!fmt) return null;

              let target = null;
              if (isMobilePersona) {
                if (precisionType === 0x8df1 || precisionType === 0x8df0) {
                  target = { rangeMin: 14, rangeMax: 14, precision: 10 };
                } else if (precisionType === 0x8df2) {
                  target = { rangeMin: 127, rangeMax: 127, precision: 23 };
                } else if (precisionType === 0x8df3 || precisionType === 0x8df4) {
                  target = { rangeMin: 15, rangeMax: 14, precision: 0 };
                } else if (precisionType === 0x8df5) {
                  target = { rangeMin: 31, rangeMax: 30, precision: 0 };
                }
              } else {
                if (precisionType === 0x8df0 || precisionType === 0x8df1 || precisionType === 0x8df2) {
                  target = { rangeMin: 127, rangeMax: 127, precision: 23 };
                } else if (precisionType === 0x8df3 || precisionType === 0x8df4 || precisionType === 0x8df5) {
                  target = { rangeMin: 31, rangeMax: 30, precision: 0 };
                }
              }

              if (target) {
                for (const key of ['rangeMin', 'rangeMax', 'precision']) target[key] = Math.min(Number(fmt[key]), target[key]);
                precisionOverridesMap.set(fmt, target);
              }
              return fmt;
            });
          }
        }
        if (proto.getExtension) {
          ${replace}(proto, 'getExtension', (original) => function(name) {
            if (!arguments.length) return original.apply(this, arguments);
            // Blink answers extension lookups case-insensitively (verified on a
            // stock build: 'webgl_debug_renderer_info' resolves too), so the
            // lowercase comparison below matches the engine instead of diverging.
            const extName = String(name || '').toLowerCase();
            if (metaMode === 'blocked' && extName === 'webgl_debug_renderer_info') {
              original.call(this, '__ob_noop_check__');
              return null;
            }
            if (isDisallowedVendorExtension(extName)) {
              original.call(this, '__ob_noop_check__');
              return null;
            }
            let ext = original.apply(this, arguments);
            if (extName === 'webgl_debug_renderer_info') {
              if (!ext && metaMode !== 'blocked' && metaMode !== 'real' && (CFG.webgl?.vendor || CFG.webgl?.renderer)) {
                const debugProto = typeof WebGLDebugRendererInfo !== 'undefined' ? WebGLDebugRendererInfo.prototype : Object.prototype;
                ext = Object.create(debugProto);
                Object.defineProperty(ext, 'UNMASKED_VENDOR_WEBGL', { value: 0x9245, enumerable: true, writable: false, configurable: false });
                Object.defineProperty(ext, 'UNMASKED_RENDERER_WEBGL', { value: 0x9246, enumerable: true, writable: false, configurable: false });
              }
              if (ext) enabledDebugExts.add(this);
            }
            return ext;
          });
        }
        if (proto.getSupportedExtensions) {
          ${replace}(proto, 'getSupportedExtensions', (original) => function() {
            let list = original.apply(this, arguments);
            if (!Array.isArray(list)) return list;
            if (metaMode === 'blocked') {
              list = list.filter((ext) => String(ext).toLowerCase() !== 'webgl_debug_renderer_info');
            } else if (metaMode !== 'real' && (CFG.webgl?.vendor || CFG.webgl?.renderer)) {
              if (!list.some((ext) => String(ext).toLowerCase() === 'webgl_debug_renderer_info')) {
                list = [...list, 'WEBGL_debug_renderer_info'];
              }
            }
            list = list.filter((ext) => !isDisallowedVendorExtension(ext));
            return list;
          });
        }
        if (pixelNoise && proto.readPixels) {
          ${replace}(proto, 'readPixels', (original) => function readPixels(...args) {
            const result = original.apply(this, args);
            try {
              // WebGL2 7-argument form writes into the bound PIXEL_PACK_BUFFER;
              // the typed array is absent, so the direct perturbation cannot run.
              if (args.length >= 7 && typeof args[6] === 'number') {
                recordPboRead(this, args, nativeGetParameter);
              } else {
                applyWebglReadPixelsNoise(args, mark, noiseAmplitudeNow, stabilityActiveNow, noise, noiseDelta, perturbOpaqueEdgePixels);
              }
            } catch (_) {}
            return result;
          });
        }
        if (pixelNoise && proto.getBufferSubData) {
          ${replace}(proto, 'getBufferSubData', (original) => function getBufferSubData(...args) {
            const result = original.apply(this, args);
            try {
              applyPboReadbackNoise(this, args, nativeGetParameter, mark, noiseAmplitudeNow, stabilityActiveNow, noise, noiseDelta, perturbOpaqueEdgePixels);
            } catch (_) {}
            return result;
          });
        }
      };

      const patchWebglWindow = (win) => {
        if (!win) return;
${adoptLine}
        if (win.WebGLShaderPrecisionFormat?.prototype) {
          patchPrecisionFormatProto(win.WebGLShaderPrecisionFormat.prototype);
        }
        patchWebglProto(win.WebGLRenderingContext?.prototype);
        patchWebglProto(win.WebGL2RenderingContext?.prototype);
      };

${installWindowsBlock}
    } catch (_) {}
  }
`;
}

module.exports = { webglFragment };
