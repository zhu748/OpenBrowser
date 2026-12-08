'use strict';

// Domain fragments share the original lexical scope and order. Only the bootstrap
// renders configuration; static fragments are loaded once without changing output.
//
// Fragments are also PRUNED at assembly time: the emitted script used to carry
// every domain unconditionally (~262KB document-side), so a desktop persona paid
// for the mobile branches, a profile with fonts disabled paid for the entire font
// block, and so on. A fragment is dropped only when the same CFG the fragment
// itself reads proves the whole block cannot execute — pruning must never remove
// a fragment whose top-level condition could still be true at runtime.
const { compactRuntimeScript } = require('./compact-runtime-script');
const documentBootstrap = require('./runtime/document-bootstrap');
const documentNavigator = compactRuntimeScript(require('./runtime/document-navigator'));
const { documentTimezone: rawDocumentTimezone, documentAudio: rawDocumentAudio } = require('./runtime/document-timezone-audio');
const documentTimezone = compactRuntimeScript(rawDocumentTimezone);
const documentAudio = compactRuntimeScript(rawDocumentAudio);
const documentFonts = compactRuntimeScript(require('./runtime/document-fonts'));
const documentScreen = compactRuntimeScript(require('./runtime/document-screen'));
const documentGraphics = compactRuntimeScript(require('./runtime/document-graphics'));
const documentWebrtc = compactRuntimeScript(require('./runtime/document-webrtc'), { preserveMarkers: ['--- webrtc ---'] });
const documentMedia = compactRuntimeScript(require('./runtime/document-media'), { preserveMarkers: ['--- mediaDevices ---'] });
const { gpuStorageFragment } = require('./runtime/gpu-storage-fragment');
const workerBootstrap = require('./runtime/worker-bootstrap');
const workerConstructorPatch = require('./runtime/worker-constructor-patch');
const workerTimezone = compactRuntimeScript(require('./runtime/worker-timezone'));
const workerGraphics = compactRuntimeScript(require('./runtime/worker-graphics'));
const workerSessionBootstrap = compactRuntimeScript(require('./runtime/worker-session-bootstrap'));
const networkFragment = compactRuntimeScript(require('./runtime/network-fragment'));
const canvasReadback = require('./runtime/canvas-readback');
const textMetricsCache = require('./runtime/text-metrics-cache').runtimeSource;
const audioWriteTracker = compactRuntimeScript(require('./runtime/audio-write-tracker').runtimeSource);
const videoFrameReadback = require('./runtime/video-frame-readback').runtimeSource;
const canvasEncoding = require('./runtime/canvas-encoding');
const canvas2dFragment = require('./runtime/canvas-2d-fragment').runtimeSource;
const canvasHelpers = compactRuntimeScript(canvasReadback + textMetricsCache + videoFrameReadback + canvasEncoding.offscreenRuntimeSource + canvas2dFragment);
const canvasHtmlRuntime = compactRuntimeScript(canvasEncoding.htmlRuntimeSource);
const nativeArguments = compactRuntimeScript(require('./native-arguments').runtimeSource);
const webglCapabilities = compactRuntimeScript(require('./webgl-capabilities').runtimeSource);
const { contextKindSource: rawContextKindSource, contextBlockingSource: rawContextBlockingSource } = require('./webgl-context-policy');
const contextKindSource = compactRuntimeScript(rawContextKindSource);
const contextBlockingSource = compactRuntimeScript(rawContextBlockingSource);

const compactGpuTail = (frag, hasTry) => {
  const marker = 'const __OB_GPU_START__ = 1;';
  const prefix = (hasTry ? '(() => {\ntry {\n' : '(() => {\n') + marker + '\n';
  const compacted = compactRuntimeScript(prefix + frag);
  const idx = compacted.indexOf(marker);
  return idx !== -1 ? compacted.slice(idx + marker.length) : frag;
};

const documentStorageOnlyGpu = compactGpuTail(gpuStorageFragment({
  realm: 'document',
  replaceHelper: 'replaceMethod',
  guardedNavigator: true,
  includeWebgpu: false,
  iifeCloser: `\n} catch (_) {}\n})();`,
}), true);
const documentFullGpu = compactGpuTail(gpuStorageFragment({
  realm: 'document',
  replaceHelper: 'replaceMethod',
  guardedNavigator: true,
  includeWebgpu: true,
  iifeCloser: `\n} catch (_) {}\n})();`,
}), true);
const workerStorageOnlyGpu = compactGpuTail(gpuStorageFragment({
  realm: 'worker',
  replaceHelper: 'replace',
  guardedNavigator: false,
  includeWebgpu: false,
  iifeCloser: `\n})();\n`,
}), false);
const workerFullGpu = compactGpuTail(gpuStorageFragment({
  realm: 'worker',
  replaceHelper: 'replace',
  guardedNavigator: false,
  includeWebgpu: true,
  iifeCloser: `\n})();\n`,
}), false);

// webrtc fragment: only executes for 'disabled' or ('proxy' + address).
// 'real' (or an absent value) makes every top-level branch dead.
function webrtcFragmentActive(cfg) {
  return cfg.webrtc === 'disabled' || (cfg.webrtc === 'proxy' && cfg.webrtcAddress);
}

// fonts fragment: requires a declared font persona (list or foreign families).
function fontsFragmentActive(cfg) {
  return Boolean(
    (cfg.fonts && Array.isArray(cfg.fonts.list) && cfg.fonts.list.length)
    || (cfg.fonts && Array.isArray(cfg.fonts.foreign) && cfg.fonts.foreign.length)
  );
}

// This fragment also owns speech, battery and Bluetooth. It can
// only be dropped when every independent branch is inactive.
function mediaFragmentActive(cfg) {
  return Boolean(
    (cfg.mediaDevices && cfg.mediaDevices.mode && cfg.mediaDevices.mode !== 'real' && Array.isArray(cfg.mediaDevices.devices))
    || cfg.mediaDevices?.blockCapture
    || cfg.speech?.mode === 'blocked'
    || (cfg.speech?.mode === 'noise' && Array.isArray(cfg.speech.voices))
    || cfg.battery?.mode === 'blocked'
    || (cfg.battery?.mode === 'noise' && cfg.battery.value && !cfg.battery.value.blocked)
    || cfg.bluetooth?.mode === 'blocked'
  );
}

function buildDocumentRuntime({ config, ...context }) {
  const blockWebgl = config.webgl?.mode === 'blocked';
  const webglActive = blockWebgl || config.webgl?.mode === 'noise' || Boolean(config.webgl?.metaMode && config.webgl.metaMode !== 'real');
  const canvasNoise = config.canvas?.mode === 'noise';
  const includeWebgpu = Boolean(config.webgpu && config.webgpu.mode && config.webgpu.mode !== 'real');
  // The pruning checks and the emitted script read the same configuration.
  return [
    documentBootstrap({ ...context, canvasNoise, json: JSON.stringify(config) }),
    nativeArguments,
    documentNavigator,
    config.connection ? networkFragment : '',
    config.timezone ? documentTimezone : '',
    config.audio?.mode === 'noise' ? audioWriteTracker + documentAudio : '',
    fontsFragmentActive(config) ? documentFonts : '',
    documentScreen,
    !blockWebgl && webglActive ? webglCapabilities : '',
    blockWebgl || canvasNoise ? contextKindSource : '',
    blockWebgl ? contextBlockingSource : '',
    canvasNoise ? canvasHelpers + canvasHtmlRuntime : '',
    documentGraphics,
    webrtcFragmentActive(config) ? documentWebrtc : '',
    mediaFragmentActive(config) ? documentMedia : '',
    // Install inside the document helper closure, before its IIFE closes.
    context.workerSource ? workerConstructorPatch({ workerSource: context.workerSource }) : '',
    includeWebgpu ? documentFullGpu : documentStorageOnlyGpu,
  ].join('');
}

function buildWorkerRuntime(context) {
  // A named, closure-local installer can serialize itself for child workers.
  // The source is reconstructed only at runtime, without recursive embedding.
  const assembled = [
    workerBootstrap(context),
    nativeArguments,
    context.hasConnection !== false ? networkFragment : '',
    context.timezone ? workerTimezone : '',
    context.canvasNoise ? canvasHelpers : '',
    !context.blockWebgl && context.webglActive !== false ? webglCapabilities : '',
    context.blockWebgl ? contextKindSource + contextBlockingSource : '',
    workerGraphics,
    context.hasWebgpu !== false ? workerFullGpu : workerStorageOnlyGpu,
  ].join('');
  return assembled;
}

/** Add private nested-worker delivery and original WorkerLocation handling.
 *  The fragment runs inside the named installer and adds no global hooks.
 */
function buildWorkerRuntimeFull(context) {
  const body = buildWorkerRuntime(context);
  const closeIdx = body.lastIndexOf('})();');
  if (closeIdx === -1) throw new Error('Worker installer closing expression is missing');
  const complete = body.slice(0, closeIdx) + (context.fontPresenceSource || '') + workerSessionBootstrap + body.slice(closeIdx);
  const trimmed = complete.replace(/\(\);\s*$/, '');
  const compacted = compactRuntimeScript(trimmed + ';');
  return compacted.endsWith(';') ? compacted.slice(0, -1) : trimmed;
}

module.exports = { buildDocumentRuntime, buildWorkerRuntimeFull  };
