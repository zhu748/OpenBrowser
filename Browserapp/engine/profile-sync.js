'use strict';

/**
 * Stage the entire sync before publishing any live profile, assignment or network changes.
 * Every object this module rewrites (previous, staged, resolved) is a sanitizeProfile
 * output, so merge paths rewrite only the affected fields; re-running the full
 * sanitizer on already-sanitized input was the dominant cost of large-fleet syncs
 * (3-4 extra passes per profile). Equivalence is pinned by
 * scripts/benchmark-profile-sync.js --compare.
 */
const { assertProfileNotMaintained } = require('./profile-maintenance');
const { isDeepStrictEqual } = require('node:util');
const { parseProxyIdentity, sameParsedEndpoint, sameParsedIdentity } = require('./index');

function extensionInheritance(engine) {
  const globallyEnabled = engine.listExtensions().filter((extension) => !Array.isArray(extension.assignedGroupIds) && (extension.enabledAll || extension.enabledByDefault)).map((extension) => extension.id);
  const builtInIds = [...engine.extensions.values()].filter((extension) => extension.builtIn).map((extension) => extension.id);
  const managedIds = [], projectExtensions = new Map();
  for (const extension of engine.extensions.values()) if (Array.isArray(extension.assignedGroupIds)) {
    managedIds.push(extension.id);
    for (const group of extension.assignedGroupIds) {
      if (!projectExtensions.has(group)) projectExtensions.set(group, []);
      projectExtensions.get(group).push(extension.id);
    }
  }
  return { globallyEnabled, builtInIds, managedIds, projectExtensions };
}

function prepareProfileSync(engine, values, { maintenanceToken, checkRevisions = false, createOnly = false, preserveTimestamps = false } = {}) {
  const profiles = new Map();
  const assignments = new Map();
  const networkInvalidations = new Set();
  const now = new Date().toISOString();
  // Transport limits bound external requests; full trusted UI snapshots must
  // accept every loaded profile, including fleets larger than 5000 records.
  if (!Array.isArray(values)) throw new Error('Invalid profile list');
  let inheritance;
  for (const value of values) {
    // Inputs are mutable, and IPC creates fresh objects anyway. Reference
    // equality cannot prove that this profile (or a nested field) is unchanged.
    const sanitized = engine.sanitizeProfile(value);
    assertProfileNotMaintained(engine, sanitized.id, maintenanceToken);
    if (engine.deletingProfiles?.has(sanitized.id)) throw Object.assign(new Error('Profile is being deleted: ' + sanitized.id), { code: 'PROFILE_DELETING' });
    const previous = (profiles.get(sanitized.id) || engine.profiles.get(sanitized.id));
    if (createOnly && previous) {
      throw Object.assign(new Error('环境 ID 已存在或重复：' + sanitized.id), { code: 'PROFILE_ALREADY_EXISTS' });
    }
    // A row excluded during startup decode is absent from memory, not from
    // storage. Do not let a stale renderer snapshot recreate it under this key.
    if (!previous && engine.sqliteStore?.hasProfile?.(sanitized.id)) {
      throw Object.assign(new Error('已保留未能加载的窗口记录。请恢复数据访问后重试。'), {
        code: 'STORAGE_DECODE_FAILED',
      });
    }
    if (checkRevisions && previous && Number(value.rev) !== engine.profiles.revisionOf(sanitized.id)) {
      throw Object.assign(new Error('环境配置已变更，请刷新后重试：' + sanitized.id), { code: 'PROFILE_STALE_REV' });
    }
    let profile = sanitized;
    let parsedSanitizedProxy = null;
    if (previous && sanitized.proxyId && previous.proxyId === sanitized.proxyId) {
      const stored = engine.proxyStore?.get?.(sanitized.proxyId);
      parsedSanitizedProxy = parseProxyIdentity(sanitized.proxy);
      const parsedPreviousProxy = parseProxyIdentity(previous.proxy);
      const sanitizedHasAuth = Boolean(parsedSanitizedProxy.config?.authenticated);
      const matchesPrevious = sameParsedIdentity(parsedSanitizedProxy, parsedPreviousProxy)
        || (!sanitizedHasAuth && sameParsedEndpoint(parsedSanitizedProxy, parsedPreviousProxy));
      let matchesStored = false;
      if (!matchesPrevious && stored?.raw) {
        const parsedStored = parseProxyIdentity(stored.raw);
        matchesStored = sameParsedIdentity(parsedSanitizedProxy, parsedStored)
          || (!sanitizedHasAuth && sameParsedEndpoint(parsedSanitizedProxy, parsedStored));
      }
      if (!matchesPrevious && !matchesStored) {
        // A linked profile whose endpoint/auth was manually edited becomes a
        // manual proxy. This prevents the old library id from overwriting it.
        // Field rewrite of an already-sanitized object; the re-sanitize it
        // replaced could only have reproduced these same two fields.
        profile = {
          ...sanitized,
          proxyId: null,
          proxyMeta: { ...(sanitized.proxyMeta || {}), proxyId: null },
        };
      }
    }
    profile = engine.resolveStoredProxyProfile(profile);
    const isNew = !previous;
    // UI may send redacted proxy (no auth) after localStorage reload. Prefer previous
    // authenticated form only when host:port match and incoming lacks credentials.
    let merged = profile;
    if (previous) {
      const nextProxy = String(profile.proxy || '');
      const prevProxy = String(previous.proxy || '');
      const parsedNext = (parsedSanitizedProxy && nextProxy === String(sanitized.proxy || ''))
        ? parsedSanitizedProxy
        : parseProxyIdentity(nextProxy);
      const parsedPrev = parseProxyIdentity(prevProxy);
      const nextHasAuth = Boolean(parsedNext.config?.authenticated);
      const prevHasAuth = Boolean(parsedPrev.config?.authenticated);
      const explicitlyCleared = String(value?.proxyAuthAction ?? value?.proxy_auth_action ?? '').toLowerCase() === 'clear';
      if (!explicitlyCleared && !nextHasAuth && prevHasAuth && sameParsedEndpoint(parsedPrev, parsedNext)) {
        merged = { ...profile, proxy: prevProxy };
      }
      // Restore cookies/platform secrets only when UI clearly redacted ALL of them
      // (post-localStorage load) while engine still holds values — not when user
      // intentionally cleared a single field in the editor.
      const secretAction = String(value?.secretsAction ?? value?.credentialsAction ?? '').trim().toLowerCase();
      const explicitSecretUpdate = value?.__secretsExplicit === true
        || secretAction === 'replace'
        || secretAction === 'clear';
      const uiLooksRedacted = !explicitSecretUpdate
        && !String(profile.cookies || '').trim()
        && !String(profile.platform?.password || '').trim()
        && !String(profile.platform?.totpSecret || '').trim()
        && (
          String(previous.cookies || '').trim()
          || String(previous.platform?.password || '').trim()
          || String(previous.platform?.totpSecret || '').trim()
        );
      if (uiLooksRedacted) {
        merged = {
          ...merged,
          cookies: previous.cookies || '',
          platform: {
            ...(merged.platform || {}),
            password: previous.platform?.password || '',
            totpSecret: previous.platform?.totpSecret || '',
          },
        };
      }
      // Account rows are redacted independently of the main account fields.
      // Restore only the same row/username during a non-explicit UI reload;
      // editor replace/clear commands must retain their requested empty values.
      const accounts = profile.platform?.accounts || [];
      const previousAccounts = previous.platform?.accounts || [];
      if (!explicitSecretUpdate && accounts.length && accounts.every((account) => !account.password && !account.totpSecret)) {
        const restored = accounts.map((account, index) => {
          const source = previousAccounts[index];
          return source?.username === account.username
            ? { ...account, password: source.password || '', totpSecret: source.totpSecret || '' } : account;
        });
        merged = { ...merged, platform: { ...merged.platform, accounts: restored } };
      }
      // Renderer storage intentionally omits runtime exit details. Keep the engine's
      // last successful result unless the proxy itself changed (which invalidates it).
      if (previous.proxy === merged.proxy && previous.exitIp && !profile.exitIp) {
        merged = {
          ...merged,
          exitIp: previous.exitIp,
          exitCountryCode: previous.exitCountryCode,
          exitTimezone: previous.exitTimezone,
          exitLatitude: previous.exitLatitude,
          exitLongitude: previous.exitLongitude,
          exitCheckedAt: previous.exitCheckedAt,
          exitLatencyMs: previous.exitLatencyMs,
          exitNetworkType: previous.exitNetworkType,
        };
      }
    }
    if (previous && previous.proxy !== merged.proxy) networkInvalidations.add(profile.id);
    const importedUpdate = merged.updatedAt;
    merged.createdAt = previous?.createdAt || merged.createdAt || now;
    merged.updatedAt = previous?.updatedAt || importedUpdate || merged.createdAt;
    if (preserveTimestamps && importedUpdate) merged.updatedAt = importedUpdate;
    else if (previous && !isDeepStrictEqual({ ...previous, lastOpenedAt: merged.lastOpenedAt }, merged)) merged.updatedAt = now;
    profiles.set(merged.id, merged);
    const hasSavedAssignment = (assignments.has(merged.id) || engine.assignments.has(merged.id));
    if (isNew || !hasSavedAssignment || previous.groupId !== merged.groupId) {
      // Ordinary edits keep their assignments. Only resolve fleet-wide
      // defaults when a row needs to inherit them, at most once per write.
      inheritance ??= extensionInheritance(engine);
      const { globallyEnabled, builtInIds, managedIds, projectExtensions } = inheritance;
      const assigned = new Set(assignments.get(merged.id) || engine.assignments.get(merged.id));
      for (const extensionId of globallyEnabled) assigned.add(extensionId);
      for (const extensionId of managedIds) assigned.delete(extensionId);
      for (const extensionId of projectExtensions.get(merged.groupId || 'local-default') || []) assigned.add(extensionId);
      // The bundled marker is part of the environment contract.
      for (const extensionId of builtInIds) assigned.add(extensionId);
      assignments.set(merged.id, assigned);
    }
  }
  return { profiles, assignments, networkInvalidations };
}

module.exports = { prepareProfileSync };
