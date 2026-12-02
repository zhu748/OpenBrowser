'use strict';

const { parseProxy, normalizeIpLookupChannel } = require('../network/proxy-config');
const { isNoCredentialProxy } = require('../shared/proxy-redact');
const { MAX_PROFILE_PROXY_LENGTH } = require('./profile-sanitizer');
const { normalizedProxyAssociationId, profileProxyAssociation, proxyHasCredentials, sameProxyEndpoint } = require('./proxy-helpers');

/** Field-level resubstitution for sanitizeProfile outputs: clones the profile
 * once and applies the given top-level and proxyMeta patches. Never used on
 * unsanitized input — callers pass only engine-stored or sanitize outputs. */
function withAssociation(profile, proxyId, patch = {}) {
  const { proxyMeta: patchMeta, ...rest } = patch;
  return {
    ...profile,
    ...rest,
    proxyId,
    proxyMeta: { ...(profile.proxyMeta || {}), ...(patchMeta || {}), proxyId },
  };
}

module.exports = {
  resolveStoredProxyProfile(incoming) {
    // All inputs to this method are sanitizeProfile outputs (or engine-stored
    // profiles which were sanitized on entry), so the association, length and
    // enum shape guarantees still hold. Resubstitution therefore rewrites the
    // affected fields directly instead of re-sanitizing the whole profile:
    // the sync path called this per profile, and the extra full sanitize was
    // the dominant cost of large-fleet syncs.
    const profile = incoming && typeof incoming === 'object' ? incoming : null;
    if (!profile) return profile;
    const direct = profile.networkMode === 'direct' || isNoCredentialProxy(profile.proxy);
    const association = profileProxyAssociation(profile);
    const proxyId = direct ? null : normalizedProxyAssociationId(association.value);
    if (!proxyId) {
      return withAssociation(profile, null);
    }
    if (!this.proxyStore) {
      return withAssociation(profile, proxyId);
    }
    const item = this.proxyStore.get?.(proxyId);
    if (!item?.raw) {
      // A deleted library entry must not leave a ghost association that later
      // overwrites Direct/manual proxy edits. Keep the last raw endpoint as a manual proxy.
      return withAssociation(profile, null);
    }
    // Store-sourced fields keep a minimal guard: raw is trimmed and length-
    // capped exactly like sanitizeProfile would (MAX_PROFILE_PROXY_LENGTH),
    // ipChannel is normalized through the same entry gate the store uses,
    // refreshUrl keeps the same 1000-char cap. The golden equivalence runs
    // (benchmark-profile-sync.js --compare) pin these outputs.
    const raw = String(item.raw).trim();
    if (raw.length > MAX_PROFILE_PROXY_LENGTH) {
      throw new Error('Proxy URL is too long');
    }
    return withAssociation(profile, item.id, {
      networkMode: 'proxy',
      proxy: raw,
      proxyMeta: {
        ipChannel: normalizeIpLookupChannel(item.ipChannel || profile.proxyMeta?.ipChannel || 'ip-api'),
        refreshUrl: String(item.refreshUrl || profile.proxyMeta?.refreshUrl || '').slice(0, 1000),
      },
    });
  },

  async setProxyStore(proxyStore) {
    this.proxyStore = proxyStore || null;
    if (!this.proxyStore) return false;
    let changed = false;
    for (const [id, profile] of this.profiles) {
      const next = this.resolveStoredProxyProfile(profile);
      if (!next || (next.proxy === profile.proxy
        && next.proxyId === profile.proxyId
        && next.proxyMeta?.ipChannel === profile.proxyMeta?.ipChannel
        && next.proxyMeta?.refreshUrl === profile.proxyMeta?.refreshUrl)) continue;
      this.profiles.set(id, next);
      this.invalidateStatusCache?.();
      changed = true;
    }
    if (changed) await this.persist();
    return changed;
  },

  restoreStoredProxyCredentials(incoming, source = null) {
    if (!incoming || incoming.networkMode === 'direct' || incoming.proxyId) return incoming;
    if (String(source?.proxyAuthAction ?? source?.proxy_auth_action ?? '').trim().toLowerCase() === 'clear') {
      return incoming;
    }
    const previous = this.profiles.get(incoming.id);
    if (!previous) return incoming;
    const nextProxy = String(incoming.proxy || '');
    const prevProxy = String(previous.proxy || '');
    const nextHasAuth = proxyHasCredentials(nextProxy);
    const prevHasAuth = proxyHasCredentials(prevProxy);
    if (!prevHasAuth || nextHasAuth) return incoming;
    if (sameProxyEndpoint(prevProxy, nextProxy)) {
      return this.sanitizeProfile({ ...incoming, networkMode: 'proxy', proxy: prevProxy });
    }
    return incoming;
  },

  proxyConfig(value) { return parseProxy(value); },

  /** Include running windows and starts that have acquired a launch slot. */
  proxyConcurrencyUsage(profile, { cappedOnly = false } = {}) {
    const association = profileProxyAssociation(profile);
    const proxyId = normalizedProxyAssociationId(association.value);
    if (!proxyId || !this.proxyStore) return null;
    let item = null;
    try { item = this.proxyStore.get?.(proxyId) || null; } catch (_) { return null; }
    const limit = Number.isInteger(item?.maxConcurrency) ? item.maxConcurrency : 0;
    if (!item || (cappedOnly && !limit)) return null;
    const raw = String(item.raw || '').trim();
    const running = [];
    const seen = new Set([String(profile.id)]);
    const consider = (candidate, fallbackId) => {
      if (!candidate) return;
      const candidateId = String(candidate.id || fallbackId || '');
      if (!candidateId || seen.has(candidateId)) return;
      const candidateAssociation = profileProxyAssociation(candidate);
      const sameProxy = normalizedProxyAssociationId(candidateAssociation.value) === proxyId
        || (raw && String(candidate.proxy || '').trim() === raw);
      if (!sameProxy) return;
      seen.add(candidateId);
      running.push({ id: candidate.id || fallbackId, label: candidate.name || candidate.title || fallbackId });
    };
    for (const [runningId, runningItem] of this.running) {
      if (runningItem?.cleanedUp || runningItem?.stopping) continue;
      consider(runningItem?.profile, runningId);
    }
    for (const [id, { proxyReservation }] of this.starting) consider(proxyReservation, id);
    return { item, limit, running };
  },

  /**
   * Per-proxy window cap (issue #25). Enforced before any data directory, profile lock, proxy
   * bridge or child process exists, so a blocked start leaves nothing behind to clean up.
   */
  assertProxyConcurrencyAvailable(profile) {
    const usage = this.proxyConcurrencyUsage(profile, { cappedOnly: true });
    if (!usage || !usage.limit) return;
    if (usage.running.length < usage.limit) return;
    const name = usage.item.name || `${usage.item.host}:${usage.item.port}`;
    const holders = usage.running.slice(0, 3).map((entry) => entry.label).join('、');
    const error = new Error(`代理「${name}」已达并发窗口上限（${usage.running.length}/${usage.limit}）。占用窗口：${holders}${usage.running.length > 3 ? ' 等' : ''}。请先关闭其中一个窗口，或调高该代理的并发上限。`);
    error.code = 'ERR_PROXY_MAX_CONCURRENCY';
    this.emit({ type: 'proxy-error', id: profile.id, code: 'proxy-max-concurrency', message: error.message, policy: 'block' });
    throw error;
  },
};
