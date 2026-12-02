'use strict';

const { trackIpcRequests } = require('./ipc-requests');

/** Proxy library IPC domain: CRUD, bounded batch checks, and the two
 *  profile-proxy actions the editor calls. Registered through the host sender
 *  guard; extracted from main.js' whenReady block. */

function registerProxyIpc({ registerTrustedIpc, getEngine, getProxyStore, sanitizeIds, requests = trackIpcRequests() }) {
  const proxyStore = getProxyStore;
  registerTrustedIpc('proxy:list', (_event, filter) => proxyStore().list(filter || {}));
  registerTrustedIpc('proxy:get', (_event, id) => proxyStore().get(String(id || '')));
  registerTrustedIpc('proxy:create', requests.wrap((_event, payload) => proxyStore().create(payload || {})));
  registerTrustedIpc('proxy:update', requests.wrap((_event, payload) => {
    const id = String(payload?.id || payload?.proxy_id || '');
    if (!id) throw new Error('id required');
    return proxyStore().update(id, payload || {});
  }));
  registerTrustedIpc('proxy:delete', requests.wrap((_event, ids) => proxyStore().remove(sanitizeIds(Array.isArray(ids) ? ids : [ids]))));
  registerTrustedIpc('proxy:check', requests.wrap(async (_event, payload) => {
    const engine = getEngine();
    const store = proxyStore();
    const id = String(payload?.id || payload?.proxy_id || '');
    const item = id ? store.get(id) : null;
    const raw = item?.raw || payload?.proxy || payload?.raw;
    if (!raw) throw new Error('proxy required');
    const probe = () => engine.testProxy({
      id: 'proxy-check',
      name: 'proxy-check',
      proxy: raw,
      proxyMeta: {
        ipChannel: item?.ipChannel || payload?.ipChannel || 'ip-api',
        apiExtractUrl: item?.refreshUrl || payload?.apiExtractUrl || '',
        refreshUrl: item?.refreshUrl || payload?.refreshUrl || '',
      },
    });
    if (!item) return { ...await probe(), proxy: null };
    const { record, result } = await store.checkAndRecord(item, probe);
    return { ...result, proxy: record };
  }));
  registerTrustedIpc('proxy:check-many', requests.wrap(async (_event, payload) => {
    const engine = getEngine();
    const store = proxyStore();
    // Dedup first: duplicate ids used to run checkAndRecord twice per id —
    // two upstream probes and a same-record write race, for zero benefit.
    const ids = [...new Set(Array.isArray(payload?.ids) ? payload.ids.map(String) : [])];
    if (!ids.length) throw new Error('ids required');
    if (ids.length > 100) throw new Error('ids cannot exceed 100 per check; split the selection into batches');
    // Bounded probes run concurrently. An index preserves input order.
    const results = new Array(ids.length);
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(8, ids.length) }, async () => {
      while (cursor < ids.length) {
        const index = cursor++;
        const id = ids[index];
        const item = store.get(id);
        if (!item) {
          results[index] = { id, ok: false, error: 'not found' };
          continue;
        }
        try {
          const { result, record } = await store.checkAndRecord(item, () => engine.testProxy({
            id: 'proxy-check',
            name: item.name || 'proxy-check',
            proxy: item.raw,
            proxyMeta: { ipChannel: item.ipChannel || 'ip-api', refreshUrl: item.refreshUrl || '', apiExtractUrl: item.refreshUrl || '' },
          }));
          results[index] = { id, ok: true, ...result, proxy: record };
        } catch (error) {
          results[index] = {
            id,
            ok: false,
            error: error.message || String(error),
            errorClass: error.errorClass || error.code || 'unknown',
            latencyMs: error.latencyMs || null,
            proxy: store.get(item.id),
          };
        }
      }
    }));
    const ok = results.filter(result => result.ok).length;
    return { results, ok, fail: results.length - ok };
  }));
  registerTrustedIpc('profiles:refresh-proxy', requests.wrap((_event, profile) => getEngine().refreshProfileProxy(profile)));
  registerTrustedIpc('profiles:apply-proxy-fingerprint', requests.wrap((_event, profile) => getEngine().checkProxy(profile, { persist: true })));
}

module.exports = { registerProxyIpc };
