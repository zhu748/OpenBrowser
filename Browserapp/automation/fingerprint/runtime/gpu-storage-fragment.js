'use strict';
const storageEstimate = require('./storage-estimate-fragment');

// M-1/M-2: document-gpu-storage.js and worker-gpu-storage.js were ~450-line
// verbatim twins drifting apart quote-style-first (128 divergent lines at the
// last audit). One parameterized factory now renders the shared WebGPU
// adapter / StorageManager surface for both realms; the realm-specific parts
// are the parameters:
//   - replaceHelper: the bootstrap's method-replacement helper name
//     (document: replaceMethod with stack stripping; worker: replace)
//   - guardedNavigator: document requires navigator.gpu before touching
//     anything (stock parity); the worker realm resolves the prototype from
//     the instance itself
// Storage estimate behavior is a separate shared fragment; it registers its
// same-origin sub-window hook only when the realm exposes that hook registry.
// Adapter-info prototype resolution falls back to the live instance when
// the constructor is absent from the realm.
function gpuStorageFragment({ realm, replaceHelper, guardedNavigator, iifeCloser, includeWebgpu = true }) {
  if (!includeWebgpu) {
    return `${storageEstimate}\n${iifeCloser}`;
  }
  const replace = replaceHelper;
  const navigatorGuard = guardedNavigator
    ? `  if (!isIosPersona && CFG.webgpu && typeof navigator !== "undefined" && navigator.gpu) {`
    : `  if (CFG.webgpu) {`;
  const requestTargetDecl = guardedNavigator
    ? `      const gpuProto = (typeof GPU !== 'undefined' && GPU.prototype) || (navigator.gpu && Object.getPrototypeOf(navigator.gpu));`
    : `      const navGpu = (() => { try { return navigator.gpu || null; } catch (_) { return null; } })();
      const gpuProto = (typeof GPU !== 'undefined' && GPU.prototype) || (navGpu && Object.getPrototypeOf(navGpu));`;
  return `  // --- WebGPU adapter info (${realm}) ---
  // Modes mirror the profile contract:
  //   real    : do not touch the kernel's adapter or its info
  //   blocked : keep navigator.gpu present but make requestAdapter resolve to no adapter
  //   webgl   : expose an adapter whose info matches the configured WebGL/GPU identity
${navigatorGuard}
    try {
      const gpuMode = String(CFG.webgpu.mode || 'real');
${requestTargetDecl}
      const requestTarget = gpuProto;

      const isSoftwareSpoofGpu = (v, a, d) => /swiftshader|llvmpipe|software/i.test(String(v) + ' ' + String(a) + ' ' + String(d));
      const gpuInfo = CFG.webgpu.gpu && (CFG.webgpu.gpu.vendor || CFG.webgpu.gpu.architecture)
        ? {
          vendor: String(CFG.webgpu.gpu.vendor || ''),
          architecture: String(CFG.webgpu.gpu.architecture || ''),
          device: String(CFG.webgpu.gpu.device || ''),
          description: String(CFG.webgpu.gpu.description || CFG.webgpu.gpu.architecture || ''),
          ...(isSoftwareSpoofGpu(CFG.webgpu.gpu.vendor || '', CFG.webgpu.gpu.architecture || '', CFG.webgpu.gpu.description || '')
            ? {}
            : { isFallbackAdapter: false }),
        }
        : null;

      const patchedGpuProtos = new WeakSet();
      if (gpuMode === 'blocked' && requestTarget) {
        const patchBlockedGpuTarget = (target) => {
          const gProto = (target?.GPU && target.GPU.prototype) || (target?.navigator?.gpu && Object.getPrototypeOf(target.navigator.gpu));
          if (!gProto || patchedGpuProtos.has(gProto)) return;
          patchedGpuProtos.add(gProto);
          ${replace}(gProto, 'requestAdapter', (origReq) => function requestAdapter(...args) {
            // Keep native validation and promise rejections in every realm.
            return Reflect.apply(origReq, this, args).then(() => null);
          });
        };
        patchBlockedGpuTarget(globalThis);
        if (typeof subWindowSyncHooks !== 'undefined') subWindowSyncHooks.push(patchBlockedGpuTarget);
      } else if (gpuMode === 'webgl' && gpuInfo && requestTarget) {
        const infoOverrides = new WeakMap();
        const adapterInfos = new WeakMap();
        const featuresMap = new WeakMap();
        const featureIterators = new WeakMap();
        const patchedIteratorPrototypes = new WeakSet();
        const limitsMap = new WeakMap();
        const deviceAdapters = new WeakSet();
        const patchedInfoKeysByProto = new WeakMap();
        const patchedFeaturesProtos = new WeakSet();
        const patchedLimitsProtos = new WeakSet();
        const patchedAdapterProtos = new WeakSet();
        const patchedDeviceProtos = new WeakSet();

        const targetVendor = String(gpuInfo.vendor || '').toLowerCase().trim();
        const targetArch = String(gpuInfo.architecture || '').toLowerCase().trim();
        const disallowedFeatures = new Set();
        if (targetVendor === 'intel' || targetVendor === 'nvidia' || targetVendor === 'amd') {
          disallowedFeatures.add('texture-compression-astc');
          disallowedFeatures.add('texture-compression-etc2');
          if (targetVendor === 'intel' && (targetArch.includes('gen9') || targetArch.includes('gen7') || targetArch.includes('gen11') || targetArch.includes('gen-9') || targetArch.includes('gen-7'))) {
            disallowedFeatures.add('shader-f16');
            disallowedFeatures.add('subgroups-f16');
          }
        } else if (targetVendor === 'qualcomm' || targetVendor === 'arm' || targetVendor === 'samsung') {
          disallowedFeatures.add('texture-compression-bc');
        }

        const rememberFeatures = (features) => {
          if (!features || !disallowedFeatures.size || featuresMap.has(features)) return;
          try {
            const allowed = new Set();
            let removed = false;
            for (const value of features) {
              if (disallowedFeatures.has(value)) removed = true;
              else allowed.add(value);
            }
            featuresMap.set(features, removed ? allowed : null);
          } catch (_) {}
        };

        const filterIterator = (iterator, allowed, entries) => {
          const proto = Object.getPrototypeOf(iterator);
          if (!patchedIteratorPrototypes.has(proto)) {
            const descriptor = Object.getOwnPropertyDescriptor(proto, 'next');
            const next = descriptor?.value;
            if (typeof next !== 'function') return iterator;
            Object.defineProperty(proto, 'next', {
              ...descriptor,
              value: nativeLike(function nextFeature(...args) {
                let item = Reflect.apply(next, this, args);
                const filter = featureIterators.get(this);
                while (filter && !item.done && !filter.allowed.has(filter.entries ? item.value[0] : item.value)) {
                  item = Reflect.apply(next, this, args);
                }
                return item;
              }, next),
            });
            patchedIteratorPrototypes.add(proto);
          }
          featureIterators.set(iterator, { allowed, entries });
          return iterator;
        };

        const getFamilyLimits = (vendor, arch) => {
          const v = String(vendor || '').toLowerCase().trim();
          if (v === 'nvidia' || v === 'amd') {
            return {
              maxTextureDimension1D: 16384,
              maxTextureDimension2D: 16384,
              maxTextureDimension3D: 2048,
              maxTextureArrayLayers: 2048,
              maxBufferSize: 2147483648,
              maxStorageBufferBindingSize: 2147483648,
              minUniformBufferOffsetAlignment: 256,
              minStorageBufferOffsetAlignment: 256,
              maxComputeWorkgroupStorageSize: 32768,
              maxComputeInvocationsPerWorkgroup: 1024,
              maxComputeWorkgroupSizeX: 1024,
              maxComputeWorkgroupSizeY: 1024,
              maxComputeWorkgroupSizeZ: 64,
            };
          }
          if (v === 'intel' || v === 'apple') {
            return {
              maxTextureDimension1D: 16384,
              maxTextureDimension2D: 16384,
              maxTextureDimension3D: 2048,
              maxTextureArrayLayers: 2048,
              maxBufferSize: 2147483648,
              maxStorageBufferBindingSize: 1073741824,
              minUniformBufferOffsetAlignment: 256,
              minStorageBufferOffsetAlignment: 256,
              maxComputeWorkgroupStorageSize: 32768,
              maxComputeInvocationsPerWorkgroup: 1024,
              maxComputeWorkgroupSizeX: 1024,
              maxComputeWorkgroupSizeY: 1024,
              maxComputeWorkgroupSizeZ: 64,
            };
          }
          if (v === 'qualcomm' || v === 'arm') {
            return {
              maxTextureDimension1D: 8192,
              maxTextureDimension2D: 8192,
              maxTextureDimension3D: 2048,
              maxTextureArrayLayers: 2048,
              maxBufferSize: 268435456,
              maxStorageBufferBindingSize: 134217728,
              minUniformBufferOffsetAlignment: 256,
              minStorageBufferOffsetAlignment: 256,
              maxComputeWorkgroupStorageSize: 16384,
              maxComputeInvocationsPerWorkgroup: 256,
              maxComputeWorkgroupSizeX: 256,
              maxComputeWorkgroupSizeY: 256,
              maxComputeWorkgroupSizeZ: 64,
            };
          }
          return {};
        };

        const resolveLimits = (hostLimits) => {
          const familyLimits = getFamilyLimits(gpuInfo.vendor, gpuInfo.architecture);
          const out = {};
          for (const [k, famVal] of Object.entries(familyLimits)) {
            try {
              const hostVal = hostLimits[k];
              if (typeof hostVal === 'number') {
                if (k.startsWith('min')) {
                  out[k] = Math.max(famVal, hostVal);
                } else {
                  out[k] = Math.min(famVal, hostVal);
                }
              }
            } catch (_) {}
          }
          return out;
        };

        const patchInfoAccessor = (key, iProtoHint) => {
          const iProto = iProtoHint
            || (typeof GPUAdapterInfo !== 'undefined' && GPUAdapterInfo.prototype)
            || null;
          if (!iProto) return false;
          let patchedKeys = patchedInfoKeysByProto.get(iProto);
          if (!patchedKeys) {
            patchedKeys = new Set();
            patchedInfoKeysByProto.set(iProto, patchedKeys);
          }
          if (patchedKeys.has(key)) return false;
          const descriptor = Object.getOwnPropertyDescriptor(iProto, key);
          if (!descriptor || typeof descriptor.get !== 'function') return false;
          const nativeGet = descriptor.get;
          Object.defineProperty(iProto, key, {
            configurable: descriptor.configurable,
            enumerable: descriptor.enumerable,
            get: nativeLike(function adapterInfoValue() {
              const value = infoOverrides.get(this);
              if (value && Object.prototype.hasOwnProperty.call(value, key)) return value[key];
              return nativeGet.call(this);
            }, nativeGet, 'get ' + key, 0),
            set: descriptor.set,
          });
          patchedKeys.add(key);
          return true;
        };

        const patchInfoAccessors = (iProto) => {
          if (!iProto) return;
          for (const key of Object.keys(gpuInfo)) patchInfoAccessor(key, iProto);
        };

        const patchFeaturesAccessors = (fProto) => {
          if (!fProto || patchedFeaturesProtos.has(fProto)) return;
          patchedFeaturesProtos.add(fProto);
          const sizeDesc = Object.getOwnPropertyDescriptor(fProto, 'size');
          if (sizeDesc && typeof sizeDesc.get === 'function') {
            const natSizeGet = sizeDesc.get;
            Object.defineProperty(fProto, 'size', {
              configurable: sizeDesc.configurable,
              enumerable: sizeDesc.enumerable,
              get: nativeLike(function size() {
                const size = natSizeGet.call(this);
                return featuresMap.get(this)?.size ?? size;
              }, natSizeGet, 'get size', 0),
              set: sizeDesc.set,
            });
          }
          const hasDesc = Object.getOwnPropertyDescriptor(fProto, 'has');
          if (typeof hasDesc?.value === 'function') {
            const natHas = hasDesc.value;
            const hasMethod = nativeLike(function has() {
              const filtered = featuresMap.get(this);
              if (!filtered) return Reflect.apply(natHas, this, arguments);
              const call = invokeNativeText(natHas, this, arguments);
              return call.value && filtered.has(call.text);
            }, natHas, 'has', 1);
            Object.defineProperty(fProto, 'has', { ...hasDesc, value: hasMethod });
          }
          // Reuse one wrapper when the binding aliases values, keys or @@iterator.
          const iteratorMethods = new Map();
          for (const key of ['entries', 'keys', 'values', Symbol.iterator]) {
            const desc = Object.getOwnPropertyDescriptor(fProto, key);
            const original = desc?.value;
            if (typeof original !== 'function') continue;
            let patched = iteratorMethods.get(original);
            if (!patched) {
              patched = nativeLike(function (...args) {
                const iterator = Reflect.apply(original, this, args);
                const allowed = featuresMap.get(this);
                return allowed ? filterIterator(iterator, allowed, key === 'entries') : iterator;
              }, original);
              iteratorMethods.set(original, patched);
            }
            Object.defineProperty(fProto, key, { ...desc, value: patched });
          }
          const forEachDesc = Object.getOwnPropertyDescriptor(fProto, 'forEach');
          if (typeof forEachDesc?.value === 'function') {
            const natForEach = forEachDesc.value;
            const forEachMethod = nativeLike(function forEach(callback, thisArg) {
              const filtered = featuresMap.get(this);
              if (!filtered || typeof callback !== 'function') return Reflect.apply(natForEach, this, arguments);
              return natForEach.call(this, function visit(value, key, owner) {
                'use strict';
                if (filtered.has(value)) Reflect.apply(callback, this, [value, key, owner]);
              }, thisArg);
            }, natForEach, 'forEach', 1);
            Object.defineProperty(fProto, 'forEach', { ...forEachDesc, value: forEachMethod });
          }
        };

        const patchLimitsAccessors = (lProto) => {
          if (!lProto || patchedLimitsProtos.has(lProto)) return;
          patchedLimitsProtos.add(lProto);
          const props = Object.getOwnPropertyNames(lProto);
          for (const key of props) {
            if (key === 'constructor') continue;
            const desc = Object.getOwnPropertyDescriptor(lProto, key);
            if (!desc || typeof desc.get !== 'function') continue;
            const natGet = desc.get;
            Object.defineProperty(lProto, key, {
              configurable: desc.configurable,
              enumerable: desc.enumerable,
              get: nativeLike(function () {
                const value = natGet.call(this);
                const custom = limitsMap.get(this);
                if (custom && Object.prototype.hasOwnProperty.call(custom, key)) {
                  return custom[key];
                }
                return value;
              }, natGet, 'get ' + key, 0),
              set: desc.set,
            });
          }
        };

        const patchDeviceProto = (dProto) => {
          if (!dProto || patchedDeviceProtos.has(dProto)) return;
          patchedDeviceProtos.add(dProto);
          const devInfoDesc = Object.getOwnPropertyDescriptor(dProto, 'adapterInfo');
          if (devInfoDesc && typeof devInfoDesc.get === 'function') {
            const natDevInfoGet = devInfoDesc.get;
            Object.defineProperty(dProto, 'adapterInfo', {
              configurable: devInfoDesc.configurable,
              enumerable: devInfoDesc.enumerable,
              get: nativeLike(function adapterInfo() {
                const info = natDevInfoGet.call(this);
                if (info && typeof info === 'object' && deviceAdapters.has(this)) {
                  patchInfoAccessors(Object.getPrototypeOf(info));
                  infoOverrides.set(info, gpuInfo);
                }
                return info;
              }, natDevInfoGet, 'get adapterInfo', 0),
              set: devInfoDesc.set,
            });
          }
          const devFeatDesc = Object.getOwnPropertyDescriptor(dProto, 'features');
          if (devFeatDesc && typeof devFeatDesc.get === 'function') {
            const natDevFeatGet = devFeatDesc.get;
            Object.defineProperty(dProto, 'features', {
              configurable: devFeatDesc.configurable,
              enumerable: devFeatDesc.enumerable,
              get: nativeLike(function features() {
                const f = natDevFeatGet.call(this);
                if (f && typeof f === 'object' && deviceAdapters.has(this)) {
                  patchFeaturesAccessors(Object.getPrototypeOf(f));
                  rememberFeatures(f);
                }
                return f;
              }, natDevFeatGet, 'get features', 0),
              set: devFeatDesc.set,
            });
          }
          const devLimDesc = Object.getOwnPropertyDescriptor(dProto, 'limits');
          if (devLimDesc && typeof devLimDesc.get === 'function') {
            const natDevLimGet = devLimDesc.get;
            Object.defineProperty(dProto, 'limits', {
              configurable: devLimDesc.configurable,
              enumerable: devLimDesc.enumerable,
              get: nativeLike(function limits() {
                const l = natDevLimGet.call(this);
                if (l && typeof l === 'object' && deviceAdapters.has(this)) {
                  patchLimitsAccessors(Object.getPrototypeOf(l));
                  if (!limitsMap.has(l)) limitsMap.set(l, resolveLimits(l));
                }
                return l;
              }, natDevLimGet, 'get limits', 0),
              set: devLimDesc.set,
            });
          }
        };

        const prepareDevice = (device) => {
          if (!device || typeof device !== 'object') return;
          deviceAdapters.add(device);
          patchDeviceProto(Object.getPrototypeOf(device));
          let info = null;
          try { info = device.adapterInfo; } catch (_) {}
          if (info && typeof info === 'object') {
            patchInfoAccessors(Object.getPrototypeOf(info));
            infoOverrides.set(info, gpuInfo);
          }
          let features = null;
          try { features = device.features; } catch (_) {}
          if (features && typeof features === 'object') {
            patchFeaturesAccessors(Object.getPrototypeOf(features));
            rememberFeatures(features);
          }
          let limits = null;
          try { limits = device.limits; } catch (_) {}
          if (limits && typeof limits === 'object') {
            patchLimitsAccessors(Object.getPrototypeOf(limits));
            if (!limitsMap.has(limits)) limitsMap.set(limits, resolveLimits(limits));
          }
        };

        const patchAdapterProto = (aProto) => {
          if (!aProto || patchedAdapterProtos.has(aProto)) return;
          patchedAdapterProtos.add(aProto);

          const infoDesc = Object.getOwnPropertyDescriptor(aProto, 'info');
          if (infoDesc && typeof infoDesc.get === 'function') {
            const natInfoGet = infoDesc.get;
            Object.defineProperty(aProto, 'info', {
              configurable: infoDesc.configurable,
              enumerable: infoDesc.enumerable,
              get: nativeLike(function info() {
                const spoofed = adapterInfos.get(this);
                return spoofed || natInfoGet.call(this);
              }, natInfoGet, 'get info', 0),
                set: infoDesc.set,
              });
          }

          if (gpuInfo.isFallbackAdapter === false) {
            const fallbackDesc = Object.getOwnPropertyDescriptor(aProto, 'isFallbackAdapter');
            if (fallbackDesc && typeof fallbackDesc.get === 'function' && fallbackDesc.configurable) {
              const natFallbackGet = fallbackDesc.get;
              Object.defineProperty(aProto, 'isFallbackAdapter', {
                configurable: fallbackDesc.configurable,
                enumerable: fallbackDesc.enumerable,
                get: nativeLike(function isFallbackAdapter() {
                  const nativeVal = natFallbackGet.call(this);
                  return adapterInfos.has(this) ? false : nativeVal;
                }, natFallbackGet, 'get isFallbackAdapter', 0),
                set: fallbackDesc.set,
              });
            }
          }

          const featuresDesc = Object.getOwnPropertyDescriptor(aProto, 'features');
          if (featuresDesc && typeof featuresDesc.get === 'function') {
            const natFeaturesGet = featuresDesc.get;
            Object.defineProperty(aProto, 'features', {
              configurable: featuresDesc.configurable,
              enumerable: featuresDesc.enumerable,
              get: nativeLike(function features() {
                const f = natFeaturesGet.call(this);
                rememberFeatures(f);
                return f;
              }, natFeaturesGet, 'get features', 0),
              set: featuresDesc.set,
            });
          }

          const limitsDesc = Object.getOwnPropertyDescriptor(aProto, 'limits');
          if (limitsDesc && typeof limitsDesc.get === 'function') {
            const natLimitsGet = limitsDesc.get;
            Object.defineProperty(aProto, 'limits', {
              configurable: limitsDesc.configurable,
              enumerable: limitsDesc.enumerable,
              get: nativeLike(function limits() {
                const l = natLimitsGet.call(this);
                if (l && !limitsMap.has(l)) {
                  limitsMap.set(l, resolveLimits(l));
                }
                return l;
              }, natLimitsGet, 'get limits', 0),
              set: limitsDesc.set,
            });
          }

          if (typeof aProto.requestAdapterInfo === 'function') {
            ${replace}(aProto, 'requestAdapterInfo', (origReqInfo) => function requestAdapterInfo(...args) {
              const adapterSelf = this;
              return Reflect.apply(origReqInfo, adapterSelf, args).then((info) => {
                if (!info || typeof info !== 'object') return info;
                const iProto = Object.getPrototypeOf(info);
                patchInfoAccessors(iProto);
                infoOverrides.set(info, gpuInfo);
                adapterInfos.set(adapterSelf, info);
                return info;
              });
            });
          }

          if (typeof aProto.requestDevice === 'function') {
            ${replace}(aProto, 'requestDevice', (origReqDevice) => function requestDevice(...args) {
              return Reflect.apply(origReqDevice, this, args).then((device) => {
                prepareDevice(device);
                return device;
              });
            });
          }
        };

        const prepareAdapter = (adapter) => {
          if (!adapter) return;
          patchAdapterProto(Object.getPrototypeOf(adapter));

          let info = null;
          try { info = adapter.info; } catch (_) {}
          if (info && typeof info === 'object') {
            patchInfoAccessors(Object.getPrototypeOf(info));
            infoOverrides.set(info, gpuInfo);
            adapterInfos.set(adapter, info);
          }

          let features = null;
          try { features = adapter.features; } catch (_) {}
          if (features && typeof features === 'object') {
            patchFeaturesAccessors(Object.getPrototypeOf(features));
            rememberFeatures(features);
          }

          let limits = null;
          try { limits = adapter.limits; } catch (_) {}
          if (limits && typeof limits === 'object') {
            patchLimitsAccessors(Object.getPrototypeOf(limits));
            if (!limitsMap.has(limits)) {
              limitsMap.set(limits, resolveLimits(limits));
            }
          }
        };

        const patchWebGpuTarget = (target) => {
          try {
            if (target?.GPUAdapterInfo?.prototype) patchInfoAccessors(target.GPUAdapterInfo.prototype);
            if (target?.GPUSupportedFeatures?.prototype) patchFeaturesAccessors(target.GPUSupportedFeatures.prototype);
            if (target?.GPUSupportedLimits?.prototype) patchLimitsAccessors(target.GPUSupportedLimits.prototype);
            if (target?.GPUAdapter?.prototype) patchAdapterProto(target.GPUAdapter.prototype);
            if (target?.GPUDevice?.prototype) patchDeviceProto(target.GPUDevice.prototype);
            const gProto = (target?.GPU && target.GPU.prototype) || (target?.navigator?.gpu && Object.getPrototypeOf(target.navigator.gpu));
            if (gProto && !patchedGpuProtos.has(gProto)) {
              patchedGpuProtos.add(gProto);
              ${replace}(gProto, 'requestAdapter', (originalRequestAdapter) => function requestAdapter(...args) {
                return Reflect.apply(originalRequestAdapter, this, args).then((adapter) => {
                  if (adapter) prepareAdapter(adapter);
                  return adapter;
                });
              });
            }
          } catch (_) {}
        };
        patchWebGpuTarget(globalThis);
        if (typeof subWindowSyncHooks !== 'undefined') subWindowSyncHooks.push(patchWebGpuTarget);
      }
    } catch (_) {}
  }

${storageEstimate}
${iifeCloser}`;
}

module.exports = { gpuStorageFragment };
