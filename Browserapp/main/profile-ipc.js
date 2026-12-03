'use strict';

const { captureIpcResult } = require('../shared/ipc-result');
const { trackIpcRequests } = require('./ipc-requests');

/** Profile IPC; sync selection remains owned by the host and is injected here. */
function registerProfileIpc({ registerTrustedIpc, engine, sanitizeIds, beforeRemove, isQuitting, requests = trackIpcRequests(isQuitting) }) {
  const registerWrite = (channel, handler) => registerTrustedIpc(channel, requests.wrap((_event, ...args) => handler(...args)));
  const selectionIds = payload => sanitizeIds(payload?.ids || []);
  const removal = { beforeRemove };
  registerWrite('profiles:sync', (profiles, options) => engine.syncProfiles(profiles, {
    checkRevisions: true,
    ...(options?.createOnly === true ? { createOnly: true } : {}),
    ...(options?.delta === true ? { delta: true } : {}),
    ...(options?.receipt === true ? { receipt: true } : {}),
  }));
  registerTrustedIpc('profiles:apply-commands', (_event, commands, options) =>
    captureIpcResult(() => requests.run(() => engine.applyProfileCommands(commands, options))));
  registerTrustedIpc('profiles:editor-state', (_event, id) => captureIpcResult(() => engine.profileForEdit(id)));
  registerWrite('profiles:delete', payload => engine.deleteProfiles(selectionIds(payload), payload?.deleteData !== false, removal));
  registerWrite('profiles:trash', payload => engine.trashProfiles(selectionIds(payload), removal));
  registerWrite('profiles:restore', payload => engine.restoreProfiles(selectionIds(payload)));
  registerWrite('profiles:purge', payload => engine.purgeProfiles(selectionIds(payload), payload?.deleteData !== false, removal));
  registerWrite('profiles:purge-trash', (payload) => engine.purgeTrashedProfiles(
    selectionIds(payload), payload?.deleteData !== false, {
      trashedAtById: payload?.trashedAtById, revisions: payload?.revisions, beforeRemove,
    }));
  registerWrite('profiles:empty-trash', payload => engine.emptyTrash(payload?.deleteData !== false, removal));
  registerWrite('profiles:start', (profile) => engine.start(profile));
  registerWrite('profiles:stop', (id) => engine.stop(id));
  registerWrite('profiles:clear-cache-cookies', (id) => engine.clearProfileCacheAndCookies(id));
  registerTrustedIpc('profiles:status', () => engine.status());
  registerTrustedIpc('profiles:status-delta', (_event, watermark) => engine.statusDelta(watermark, { includeWatermark: false, includeCursor: true }));
  registerTrustedIpc('profiles:test-proxy', (_event, profile) => engine.testProxy(profile));
  registerWrite('profiles:check-proxy', (profile) => engine.checkProxy(profile, { persist: true }));
  return requests.drain;
}

module.exports = { registerProfileIpc };
