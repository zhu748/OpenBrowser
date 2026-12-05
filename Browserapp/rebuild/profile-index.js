"use strict";

const { labelIdsOf } = require("./profile-fields");
const { toRoxy } = require("./profile-dto");

function append(map, key, value) {
  let entries = map.get(key);
  if (!entries) map.set(key, entries = []);
  entries.push(value);
}

function buildProjectLookup(groups) {
  const groupById = new Map(groups.map(row => [row.id, row]));
  // Alias legacy numeric IDs, but preserve exact matches if both forms exist.
  for (const group of groups) {
    if (typeof group.id !== "number") continue;
    const id = String(group.id);
    if (!groupById.has(id)) groupById.set(id, group);
  }
  return groupById;
}

function buildProfileLookups(groups, labels) {
  return { groupById: buildProjectLookup(groups), labelById: new Map((labels || []).map(row => [row.id, row])) };
}

function summarizeProfile(profile, position) {
  const accounts = profile.platform?.accounts || (profile.platform ? [profile.platform] : []);
  const windowName = profile.name || "";
  const windowRemark = profile.note || "";
  return {
    id: profile.id, name: profile.name, proxyId: profile.proxyId,
    position, trashed: Boolean(profile.trashed), trashedAt: profile.trashedAt,
    windowName, windowRemark, searchText: `${windowName} ${windowRemark}`.toLowerCase(),
    windowSortNum: profile.number, projectId: String(profile.groupId ?? ""),
    isOften: Boolean(profile.favorite), os: profile.os,
    coreType: profile.engine === "firefox" ? "Firefox" : "Chrome",
    labelIds: labelIdsOf(profile),
    platformUrls: accounts.map(account => account.url || account.startUrl || profile.platform?.startUrl),
    createdAt: profile.createdAt, updatedAt: profile.updatedAt, openTime: profile.lastOpenedAt,
  };
}

function buildProxyProfiles(rows) {
  const bindings = new Map();
  for (const row of rows) {
    if (row.proxyId) append(bindings, row.proxyId, {
      id: row.id, windowName: row.name, windowSortNum: row.windowSortNum,
    });
  }
  return bindings;
}

function buildLabelProfiles(rows) {
  const bindings = new Map();
  for (const row of rows) for (const id of row.labelIds) append(bindings, id, row.id);
  return bindings;
}

function collectPlatformUrls(rows) {
  const urls = new Set();
  for (const row of rows) for (const url of row.platformUrls) if (url) urls.add(url);
  return urls;
}

function buildProfileIndex({ snapshot, profiles, version, groups, labels,
  lookups = buildProfileLookups(groups, labels), fromSavedProfiles = false }) {
  const index = {
    snapshot, profiles, version, lookups, fromSavedProfiles,
    activeByProject: new Map(),
    deletedByProject: new Map(),
    activeRows: [],
    deletedRows: [],
    summariesById: new Map(),
    sortOrders: new Map(),
    timestamps: new Map(),
    relations: {},
    get activeCount() { return this.activeRows.length; },
    get proxyProfiles() { return this.relations.proxyProfiles ??= buildProxyProfiles(this.activeRows); },
    get labelProfiles() { return this.relations.labelProfiles ??= buildLabelProfiles(this.activeRows); },
    get platformUrls() { return this.relations.platformUrls ??= collectPlatformUrls(this.activeRows); },
  };
  for (const [position, profile] of snapshot.entries()) {
    const summary = summarizeProfile(profile, position);
    index.summariesById.set(String(profile.id), summary);
    const rows = summary.trashed ? index.deletedRows : index.activeRows;
    const byProject = summary.trashed ? index.deletedByProject : index.activeByProject;
    rows.push(summary);
    append(byProject, summary.projectId, summary);
  }
  return index;
}

function sameValues(before, after) {
  return before.length === after.length && before.every((value, i) => value === after[i]);
}

function invalidateRelations(relations, row, next) {
  if (relations.proxyProfiles && (row.proxyId !== next.proxyId ||
      (row.proxyId && (row.name !== next.name || row.windowSortNum !== next.windowSortNum)))) {
    relations.proxyProfiles = null;
  }
  if (relations.labelProfiles && !sameValues(row.labelIds, next.labelIds)) relations.labelProfiles = null;
  if (relations.platformUrls && !sameValues(row.platformUrls, next.platformUrls)) relations.platformUrls = null;
}

// The workbench owns this index and reads it synchronously. Stage changes
// before mutating shared row references used by project and sort orders.
function refreshProfileIndex(index, version) {
  const ids = index.profiles.updatedIdsSince?.(index.version);
  if (!ids) return false;
  const changes = [];
  for (const id of ids) {
    const row = index.summariesById.get(String(id));
    const profile = index.profiles.get(id);
    if (!row || !profile || profile.id !== row.id) return false;
    const next = summarizeProfile(profile, row.position);
    if (next.projectId !== row.projectId || next.trashed !== row.trashed) return false;
    changes.push({ row, next, profile });
  }
  for (const { row, next, profile } of changes) {
    for (const [key, { field }] of index.sortOrders) {
      if (row[field] !== next[field]) index.sortOrders.delete(key);
    }
    for (const [field, timestamps] of index.timestamps) {
      if (row[field] !== next[field]) timestamps[row.position] = NaN;
    }
    if (!row.trashed) invalidateRelations(index.relations, row, next);
    index.snapshot[row.position] = profile;
    Object.assign(row, next);
  }
  index.version = version;
  return true;
}

function catalogProjectName(id, groupById) {
  const group = groupById.get(id)
    ?? (typeof id === "number" ? groupById.get(String(id)) : undefined);
  return group?.projectName;
}

function projectNameFor(profile, groupById) {
  return catalogProjectName(profile.groupId, groupById) || profile.group_name || "";
}

function decorateProfile(profile, lookups, toRow = toRoxy) {
  const row = toRow(profile);
  const labelInfo = [];
  for (const id of row.labelIds) {
    const label = lookups.labelById.get(id);
    if (label) labelInfo.push({ labelId: String(label.id), labelName: label.name, labelColor: label.color });
  }
  return {
    ...row,
    projectName: projectNameFor(profile, lookups.groupById),
    labelInfo,
    labelInfos: labelInfo,
  };
}

module.exports = {
  buildProfileIndex, refreshProfileIndex, buildProfileLookups, buildProjectLookup,
  decorateProfile, catalogProjectName, projectNameFor,
};
