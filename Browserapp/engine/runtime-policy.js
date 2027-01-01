'use strict';

const { isCommandTimeout } = require('../network/cdp-connection');
const { buildPortScanProtectionScript, normalizePortAllowList } = require('../automation/port-scan-protection');

const ownerStates = new WeakMap();
const registrationIds = new WeakMap();
let nextRegistrationId = 0;
function registrationId(owner) {
  let id = registrationIds.get(owner);
  if (!id) { id = ++nextRegistrationId; registrationIds.set(owner, id); }
  return id;
}

// Runtime policy edits must not rebuild a launch identity or change its launch seed.
function runtimePolicyProfile(launched, saved) {
  if (!saved || saved === launched) return launched;
  const advanced = launched.advanced;
  const privacy = launched.privacy;
  const blockVideo = saved.advanced?.blockVideo ?? advanced?.blockVideo;
  const blockUrls = saved.advanced?.blockUrls ?? advanced?.blockUrls;
  const allowUrls = saved.advanced?.allowUrls ?? advanced?.allowUrls;
  const portScanProtect = saved.privacy?.portScanProtect ?? privacy?.portScanProtect;
  const portScanAllow = saved.privacy?.portScanAllow ?? privacy?.portScanAllow;
  if (blockVideo === advanced?.blockVideo && blockUrls === advanced?.blockUrls && allowUrls === advanced?.allowUrls
      && portScanProtect === privacy?.portScanProtect && portScanAllow === privacy?.portScanAllow) return launched;
  return {
    ...launched,
    advanced: { ...advanced, blockVideo, blockUrls, allowUrls },
    privacy: { ...privacy, portScanProtect, portScanAllow },
  };
}

// Website rules belong to the Fetch handler. These CDP patterns cover video only.
const videoPatterns = Object.freeze(['*.mp4', '*.webm', '*.m3u8', '*.mov', '*.avi']);

function compileTargetRuntimePolicy(profile) {
  const enabled = profile.privacy?.portScanProtect === true;
  const allow = enabled ? normalizePortAllowList(profile.privacy?.portScanAllow) : [];
  return { blockVideo: Boolean(profile.advanced?.blockVideo), enabled, allow, portKey: JSON.stringify([enabled, allow]) };
}

function statesFor(owner) {
  let states = ownerStates.get(owner);
  if (!states) { states = new Map(); ownerStates.set(owner, states); }
  return states;
}

function applyTargetRuntimePolicy({ owner, targetId, invoke, profile, targetType = 'page', waiting = false,
  registrationOwner = owner, registrationScope = '', settings = compileTargetRuntimePolicy(profile) }) {
  const states = statesFor(owner);
  const ownerId = registrationId(registrationOwner);
  const key = JSON.stringify([targetId, ownerId, registrationScope]);
  let state = states.get(key);
  if (!state) {
    state = { targetId, targetType, ownerId, registrationScope, identifier: null, evaluated: false, closed: false };
    states.set(key, state);
  }
  const { blockVideo, enabled, allow, portKey } = settings;
  const unchanged = () => state.blockVideo === blockVideo && !state.blockPending &&
    state.portKey === portKey && !state.evaluationPending && state.evaluated === !waiting;
  if (!state.pending && !state.closed && !state.registrationError && unchanged()) return;
  const command = async (method, params) => {
    if (state.closed) throw new Error('Runtime policy session was closed');
    return invoke(method, params);
  };
  const previous = state.pending || Promise.resolve();
  const task = previous.catch(() => {}).then(async () => {
    if (state.closed) throw new Error('Runtime policy session was closed');
    if (state.registrationError) throw state.registrationError;
    if (unchanged()) return;
    if (state.blockVideo !== blockVideo || state.blockPending) {
      if (blockVideo || state.blockVideo || state.blockPending) {
        // The browser may have applied a command whose acknowledgement was lost.
        state.blockPending = true;
        await command('Network.enable', {});
        await command('Network.setBlockedURLs', { urls: blockVideo ? videoPatterns : [] });
        state.blockPending = false;
      }
      state.blockVideo = blockVideo;
    }
    const changed = state.portKey !== portKey;
    const worker = /worker$/.test(targetType);
    if (changed && !worker) {
      // Once removal starts, the old configuration is no longer a verified
      // registration. A failed replacement must not make an old-config retry
      // skip reinstallation.
      state.portKey = undefined;
      if (state.identifier) {
        try { await command('Page.removeScriptToEvaluateOnNewDocument', { identifier: state.identifier }); }
        catch (error) { if (!/script not found/i.test(String(error?.message || error))) throw error; }
        state.identifier = null;
      }
      if (enabled) {
        await command('Page.enable', {});
        const method = 'Page.addScriptToEvaluateOnNewDocument';
        const unconfirmed = (cause) => {
          state.registrationError = Object.assign(new Error('Port protection registration could not be confirmed; a fresh target is required', { cause }),
            { code: 'FINGERPRINT_REGISTRATION_UNCONFIRMED' });
          return state.registrationError;
        };
        let added;
        try { added = await command(method, { source: buildPortScanProtectionScript(allow) }); }
        catch (error) {
          if (error?.code === 'FINGERPRINT_RENDERER_CRASHED' || isCommandTimeout(error, method)) throw unconfirmed(error);
          throw error;
        }
        state.identifier = added?.identifier || added?.result?.identifier;
        if (!state.identifier) throw unconfirmed();
      }
      // Registration belongs to the session. Losing a document during
      // evaluation only requires retrying the live update on its successor.
      state.portKey = portKey;
    }
    if (!waiting && (state.evaluationPending || (changed || !state.evaluated) && (enabled || state.enabled))) {
      state.evaluationPending = true;
      const result = await command('Runtime.evaluate', { expression: buildPortScanProtectionScript(allow, { enabled }) });
      const exception = result?.exceptionDetails || result?.result?.exceptionDetails;
      if (exception) throw new Error(exception.exception?.description || exception.text || 'Port protection execution failed');
      state.evaluationPending = false;
    }
    if (state.closed) throw new Error('Runtime policy session was closed');
    state.portKey = portKey;
    state.enabled = enabled;
    state.evaluated = !waiting;
  }).finally(() => {
    if (state.pending === task) state.pending = null;
  });
  state.pending = task;
  return task;
}

function forgetTargetRuntimePolicy(owner, targetId, registrationOwner, registrationScope) {
  const states = ownerStates.get(owner);
  if (!states) return;
  for (const [key, state] of states) {
    if (state.targetId !== targetId || (registrationOwner && state.ownerId !== registrationId(registrationOwner))
      || (registrationScope !== undefined && state.registrationScope !== registrationScope)) continue;
    state.closed = true;
    states.delete(key);
  }
}

function pruneRuntimePolicyPages(owner, ids) {
  const states = ownerStates.get(owner);
  if (states) for (const [id, state] of states) {
    if (state.targetType === 'page' && !ids.has(state.targetId)) { state.closed = true; states.delete(id); }
  }
}

module.exports = { runtimePolicyProfile, compileTargetRuntimePolicy, applyTargetRuntimePolicy, forgetTargetRuntimePolicy, pruneRuntimePolicyPages };
