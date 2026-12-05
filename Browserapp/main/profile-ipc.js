'use strict';

const { captureIpcResult } = require('../shared/ipc-result');
const { trackIpcRequests } = require('./ipc-requests');
const { selectedProfileKeys } = require('../engine/profile-revisions');

/** Profile IPC; sync selection remains owned by the host and is injected here. */
function registerProfileIpc({ registerTrustedIpc, engine, sanitizeIds, beforeRemove, isQuitting, requests = trackIpcRequests(isQuitting) }) {
  const registerWrite = (channel, handler) => registerTrustedIpc(channel, requests.wrap((_event, ...args) => handler(...args)));
  async function removalIds(payload) {
    const ids = sanitizeIds(payload?.ids || []);
    await beforeRemove(ids);
    return ids;
  }
  registerWrite('profiles:sync', (profiles, options) => engine.syncProfiles(profiles, {
    checkRevisions: true, ...(options?.delta === true ? { delta: true } : {}),
  }));
  registerTrustedIpc('profiles:apply-commands', (_event, commands, options) =>
    captureIpcResult(() => requests.run(() => engine.applyProfileCommands(commands, options))));
  registerTrustedIpc('profiles:editor-state', (_event, id) => captureIpcResult(() => engine.profileForEdit(id)));
  registerWrite('profiles:delete', async (payload) => engine.deleteProfiles(await removalIds(payload), payload?.deleteData !== false));
  registerWrite('profiles:trash', async (payload) => engine.trashProfiles(await removalIds(payload)));
  registerWrite('profiles:restore', (payload) => engine.restoreProfiles(sanitizeIds(payload?.ids || [])));
  registerWrite('profiles:purge', async (payload) => engine.purgeProfiles(await removalIds(payload), payload?.deleteData !== false));
  registerWrite('profiles:purge-trash', (payload) => engine.purgeTrashedProfiles(
    sanitizeIds(payload?.ids || []), payload?.deleteData !== false, {
      trashedAtById: payload?.trashedAtById, revisions: payload?.revisions, beforeRemove,
    }));
  registerWrite('profiles:empty-trash', (payload) => engine.emptyTrash(payload?.deleteData !== false));
  registerWrite('profiles:start', (profile) => engine.start(profile));
  registerWrite('profiles:stop', (id) => engine.stop(id));
  registerWrite('profiles:clear-cache-cookies', (id) => engine.clearProfileCacheAndCookies(id));
  registerTrustedIpc('profiles:status', () => engine.status());
  registerTrustedIpc('profiles:running-ids', (_event, ids) => {
    if (!Array.isArray(ids)) throw new Error('Invalid profile selection');
    if (!ids.length || !engine.running.size) return [];
    const wanted = new Set(ids);
    const running = [];
    for (const id of selectedProfileKeys(engine.profiles, wanted)) {
      if (engine.running.has(id) && engine.publicRunning(id).running) running.push(id);
    }
    return running;
  });
  registerTrustedIpc('profiles:status-delta', (_event, watermark) => engine.statusDelta(watermark, { includeWatermark: false, includeCursor: true }));
  registerTrustedIpc('profiles:test-proxy', (_event, profile) => engine.testProxy(profile));
  registerWrite('profiles:check-proxy', (profile) => engine.checkProxy(profile, { persist: true }));
  return requests.drain;
}

module.exports = { registerProfileIpc };
