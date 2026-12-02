"use strict";

const { TrackedProfileMap } = require("../engine/profile-revisions");
const { isDeepStrictEqual } = require("node:util");

const indexByProfiles = new WeakMap();

function bindingOf(profile) {
  if (!profile || profile.trashed) return undefined;
  const accounts = profile.platform?.accounts;
  if (!accounts?.length) return undefined;
  const accountIds = accounts.map(account => account.accountId).filter(Boolean);
  if (accountIds.length) return { id: profile.id, number: profile.number, accountIds };
}

function collectBindings(profiles, selected, byProfile) {
  const bindings = new Map();
  for (const [key, profile] of profiles) {
    const binding = bindingOf(profile);
    if (!binding) continue;
    byProfile?.set(key, binding);
    let summary;
    for (const accountId of binding.accountIds) {
      if (selected && !selected.has(accountId)) continue;
      let windows = bindings.get(accountId);
      if (!windows) bindings.set(accountId, windows = []);
      // Legacy profiles can contain the same account more than once.
      if (windows.at(-1)?.id !== profile.id) {
        summary ??= { id: profile.id, number: profile.number };
        windows.push(summary);
      }
    }
  }
  return bindings;
}

function bindingsStillCurrent(profiles, index) {
  const updated = profiles.updatedIdsSince(index.version);
  // A membership change may also change the order of the returned windows.
  if (!updated) return false;
  for (const id of updated) {
    if (!isDeepStrictEqual(index.byProfile.get(id), bindingOf(profiles.get(id)))) return false;
  }
  return true;
}

function accountBindings(profiles, ids) {
  if (!ids.length) return new Map();
  if (!(profiles instanceof TrackedProfileMap)) return collectBindings(profiles, new Set(ids));

  const version = profiles.version;
  let index = indexByProfiles.get(profiles);
  if (index?.version !== version) {
    if (index && bindingsStillCurrent(profiles, index)) {
      index.version = version;
    } else {
      const byProfile = new Map();
      index = { version, byProfile, bindings: collectBindings(profiles, null, byProfile) };
      indexByProfiles.set(profiles, index);
    }
  }
  const bindings = new Map();
  for (const id of ids) {
    const windows = index.bindings.get(id);
    if (windows) bindings.set(id, windows);
  }
  return bindings;
}

module.exports = { accountBindings };
