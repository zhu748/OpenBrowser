"use strict";

const { TrackedProfileMap } = require("../engine/profile-revisions");
const { isDeepStrictEqual } = require("node:util");

const indexByProfiles = new WeakMap();

function bindingOf(profile) {
  const accounts = profile?.platform?.accounts;
  if (!Array.isArray(accounts) || !accounts.length) return undefined;
  const accountIds = accounts.map(account => account?.accountId).filter(Boolean);
  if (accountIds.length) return { id: profile.id, number: profile.number, trashed: Boolean(profile.trashed), accountIds };
}

function appendActive(links, binding, summary) {
  if (!binding.trashed && links.active.at(-1)?.id !== binding.id) {
    summary ??= { id: binding.id, number: binding.number };
    links.active.push(summary);
  }
  return summary;
}

function collectBindings(profiles, selected) {
  const byProfile = new Map(), byAccount = new Map(), positions = new Map();
  for (const [key, profile] of profiles) {
    positions.set(key, positions.size);
    const binding = bindingOf(profile);
    if (!binding) continue;
    byProfile.set(key, binding);
    let summary;
    for (const accountId of binding.accountIds) {
      if (selected && !selected.has(accountId)) continue;
      let links = byAccount.get(accountId);
      if (!links) byAccount.set(accountId, links = { keys: [], active: [] });
      // Legacy profiles can contain the same account more than once.
      if (links.keys.at(-1) !== key) links.keys.push(key);
      summary = appendActive(links, binding, summary);
    }
  }
  return { byAccount, byProfile, positions };
}

function refreshBindings(profiles, index) {
  const updated = profiles.updatedIdsSince(index.version);
  // A roster membership change may also change the order of linked windows.
  if (!updated) return false;
  const bindings = new Map(), changedAccounts = new Map();
  for (const key of updated) {
    const previous = index.byProfile.get(key);
    const binding = bindingOf(profiles.get(key));
    if (isDeepStrictEqual(previous, binding)) continue;
    bindings.set(key, binding);
    for (const id of previous?.accountIds ?? []) {
      if (!changedAccounts.has(id)) changedAccounts.set(id, new Set());
    }
    for (const id of binding?.accountIds ?? []) {
      let keys = changedAccounts.get(id);
      if (!keys) changedAccounts.set(id, keys = new Set());
      keys.add(key);
    }
  }
  if (!bindings.size) return true;
  const replacements = new Map();
  for (const [id, additions] of changedAccounts) {
    const keys = index.byAccount.get(id)?.keys.filter(key => !bindings.has(key)) ?? [];
    keys.push(...additions);
    keys.sort((left, right) => index.positions.get(left) - index.positions.get(right));
    const links = { keys, active: [] };
    for (const key of keys) appendActive(links, bindings.get(key) ?? index.byProfile.get(key));
    replacements.set(id, links);
  }
  for (const [key, binding] of bindings) {
    if (binding) index.byProfile.set(key, binding);
    else index.byProfile.delete(key);
  }
  for (const [id, links] of replacements) {
    if (links.keys.length) index.byAccount.set(id, links);
    else index.byAccount.delete(id);
  }
  return true;
}

function bindingIndex(profiles, ids) {
  if (!(profiles instanceof TrackedProfileMap)) return collectBindings(profiles, new Set(ids));
  const version = profiles.version;
  let index = indexByProfiles.get(profiles);
  if (index?.version !== version) {
    if (index && refreshBindings(profiles, index)) {
      index.version = version;
    } else {
      index = { ...collectBindings(profiles), version };
      indexByProfiles.set(profiles, index);
    }
  }
  return index;
}

function accountBindings(profiles, ids) {
  const bindings = new Map();
  if (!ids.length) return bindings;
  const { byAccount } = bindingIndex(profiles, ids);
  for (const id of ids) {
    const windows = byAccount.get(id)?.active;
    if (windows?.length) bindings.set(id, windows);
  }
  return bindings;
}

// Account writes also target archived profiles. Preserve the engine's order
// when several accounts share a profile or the binding selection adds rows.
function accountProfileTargets(profiles, ids, selected = []) {
  const { byAccount, positions } = bindingIndex(profiles, ids);
  const keys = new Set();
  for (const key of selected) if (positions.has(key)) keys.add(key);
  for (const id of ids) {
    for (const key of byAccount.get(id)?.keys ?? []) keys.add(key);
  }
  return [...keys].sort((a, b) => positions.get(a) - positions.get(b)).map(key => profiles.get(key));
}

module.exports = { accountBindings, accountProfileTargets };
