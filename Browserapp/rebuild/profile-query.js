"use strict";

const { pageBounds } = require("./page-bounds");
const { catalogProjectName, decorateProfile } = require("./profile-index");
const { toProfileTableRow } = require("./profile-dto");

const QUERY_FIELDS = { name: "windowName", remark: "windowRemark", note: "windowRemark", sortNum: "windowSortNum", id: "windowSortNum" };
const ORDER_FIELDS = {
  profile: "windowSortNum", profileName: "windowSortNum", windowSortNum: "windowSortNum",
  name: "windowName", windowName: "windowName", openTime: "openTime", createTime: "createdAt", updateTime: "updatedAt",
};
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const DATE_ORDER_FIELDS = new Set(["createdAt", "updatedAt", "openTime", "trashedAt"]);
const MAX_SORT_ORDERS = 4;
const MAX_FILTER_ORDERS = 3;
const PAGE_FIELDS = new Set(["page_index", "pageIndex", "page_size", "pageSize", "projection"]);
const recentFilteredOrders = new WeakMap();
const values = value => (Array.isArray(value) ? value : String(value ?? "").split(",")).map(String).filter(Boolean);
const byPosition = (a, b) => a.position - b.position;

const normalizeProjectId = id => id === "local-default" ? "" : id;

function projectScope(p) {
  const requested = p.projectId || p.projectIds;
  const ids = requested ? new Set(String(requested).split(",").map(normalizeProjectId)) : null;
  if (!Object.hasOwn(p, "scopeProjectId")) {
    return { id: ids?.size === 1 ? ids.values().next().value : null, ids };
  }
  // Detail routes use one opaque ID, which may contain commas.
  if (typeof p.scopeProjectId !== "string" || !p.scopeProjectId.length) throw Error("项目范围无效");
  return { id: normalizeProjectId(p.scopeProjectId), ids };
}

function dateBoundary(value, end, calendar) {
  if (value == null || value === "") return null;
  const dateOnly = typeof value === "string" && DATE_ONLY.test(value);
  const date = new Date(dateOnly ? `${value}T00:00:00` : value);
  if (calendar || dateOnly) {
    if (end) date.setDate(date.getDate() + 1);
    date.setHours(0, 0, 0, 0);
  }
  return date.getTime();
}

function timestampsFor(index, key) {
  // Allocate per used field. NaN is unparsed; missing and invalid dates sort
  // before known dates in ascending order and are excluded from date filters.
  let timestamps = index.timestamps.get(key);
  if (!timestamps) index.timestamps.set(key, timestamps = new Float64Array(index.snapshot.length).fill(NaN));
  return timestamps;
}

function timestampAt(timestamps, row, key) {
  let time = timestamps[row.position];
  if (Number.isNaN(time)) {
    const raw = row[key];
    const parsed = raw == null || raw === "" ? NaN : Date.parse(raw);
    time = timestamps[row.position] = Number.isNaN(parsed) ? -Infinity : parsed;
  }
  return time;
}

function dateFilter(index, key, start, end, calendar) {
  const first = dateBoundary(start, false, calendar);
  const last = dateBoundary(end, true, calendar);
  if (first === null && last === null) return null;
  const exclusive = calendar || (typeof end === "string" && DATE_ONLY.test(end));
  const timestamps = timestampsFor(index, key);
  return row => {
    const time = timestampAt(timestamps, row, key);
    return Number.isFinite(time) && (first === null || time >= first)
      && (last === null || (exclusive ? time < last : time <= last));
  };
}

function containsText(field, value) {
  const text = Array.isArray(value) ? value.slice() : value;
  return row => row[field].includes(text);
}

function projectNameFilter(snapshot, groupById, query) {
  const matchesByProject = new Map();
  return row => {
    const profile = snapshot[row.position];
    const id = profile.groupId;
    let matches = matchesByProject.get(id);
    if (matches === undefined) {
      const name = catalogProjectName(id, groupById);
      matches = name ? String(name).toLowerCase().includes(query) : null;
      matchesByProject.set(id, matches);
    }
    // Old profiles can carry different fallback names for the same ID.
    return matches ?? String(profile.group_name || "").toLowerCase().includes(query);
  };
}

function compileFilter(p, index, runtimeFor, projects) {
  const { snapshot, lookups } = index;
  const filters = [];
  if (p.windowName) filters.push(containsText("windowName", p.windowName));
  if (p.isOften) filters.push(row => row.isOften);
  if (projects) filters.push(row => projects.has(row.projectId));
  const query = String(p.queryValue || "").toLowerCase();
  if (query) {
    if (!p.queryKey || p.queryKey === "name_remark") filters.push(row => row.searchText.includes(query));
    else if (Object.hasOwn(QUERY_FIELDS, p.queryKey)) {
      const field = QUERY_FIELDS[p.queryKey];
      filters.push(row => String(row[field]).toLowerCase().includes(query));
    } else if (p.queryKey === "tag") {
      const matching = new Set();
      for (const [id, label] of lookups.labelById) {
        if (String(label.name ?? "").toLowerCase().includes(query)) matching.add(id);
      }
      filters.push(row => row.labelIds.some(id => matching.has(id)));
    } else if (p.queryKey === "project_name") filters.push(projectNameFilter(snapshot, lookups.groupById, query));
  }
  if (p.sortNums) {
    const selected = new Set(values(p.sortNums));
    filters.push(row => selected.has(String(row.windowSortNum)));
  }
  if (p.osList?.length) {
    const selected = new Set(values(p.osList));
    filters.push(row => selected.has(row.os));
  }
  if (p.labelIds?.length) {
    const selected = new Set(values(p.labelIds));
    filters.push(row => row.labelIds.some(id => selected.has(String(id))));
  }
  if (p.windowRemark) filters.push(containsText("windowRemark", p.windowRemark));
  if (p.platformUrls?.length) {
    const urls = values(p.platformUrls);
    filters.push(row => row.platformUrls.some(url => urls.some(value => String(url).includes(value))));
  }
  const created = Array.isArray(p.createTime) ? p.createTime : null;
  const byCalendarDay = Boolean(created || p.startDate || p.endDate);
  const createdFilter = byCalendarDay
    ? dateFilter(index, "createdAt", p.startDate ?? created?.[0], p.endDate ?? created?.[1], true)
    : dateFilter(index, "createdAt", p.startTime, p.endTime, false);
  const modifyTime = p.modfiyTime ?? p.modifyTime;
  const updated = Array.isArray(modifyTime) ? modifyTime : [];
  const updatedFilter = dateFilter(index, "updatedAt", p.startUpdateDate ?? updated[0], p.endUpdateDate ?? updated[1], true);
  if (createdFilter) filters.push(createdFilter);
  if (updatedFilter) filters.push(updatedFilter);
  if (p.openStatus) filters.push(row => runtimeFor(row)?.running);
  if (p.coreType?.length) {
    const selected = new Set(values(p.coreType));
    filters.push(row => {
      const engine = runtimeFor(row)?.engine;
      return selected.has(engine ? (engine === "firefox" ? "Firefox" : "Chrome") : row.coreType);
    });
  }
  if (filters.length < 2) return filters[0];
  return row => {
    for (const matches of filters) if (!matches(row)) return false;
    return true;
  };
}

function sortBy(rows, index, field, direction) {
  if (rows.length < 2) return rows;
  if (DATE_ORDER_FIELDS.has(field)) {
    // Parse once per row, even if the persisted timestamps have differing UTC
    // offsets or the user re-sorts. Keep parsing out of the comparator.
    const timestamps = timestampsFor(index, field);
    for (const row of rows) timestampAt(timestamps, row, field);
    return rows.sort((a, b) => direction * (timestamps[a.position] - timestamps[b.position])
      || a.position - b.position);
  }
  return rows.sort((a, b) => {
    const left = a[field] ?? "", right = b[field] ?? "";
    const result = typeof left === "number" && typeof right === "number"
      ? left - right : String(left).localeCompare(String(right));
    return direction * result || a.position - b.position;
  });
}

function orderedCandidates(index, p, trashed, project, running, matches) {
  const field = p.orderName === "updateTime" && trashed ? "trashedAt"
    : Object.hasOwn(ORDER_FIELDS, p.orderName) ? ORDER_FIELDS[p.orderName] : null;
  const direction = /desc|^-1$/i.test(String(p.orderType)) ? -1 : 1;
  const all = trashed ? index.deletedRows : index.activeRows;
  const byProject = trashed ? index.deletedByProject : index.activeByProject;
  const rows = project === null ? all : byProject.get(project) ?? [];
  const runningIds = running && running.size < rows.length ? running.keys() : null;
  const ids = p.dirIds ? new Set(values(p.dirIds)) : runningIds;
  if (ids) {
    const selected = [];
    for (const id of ids) {
      const row = index.summariesById.get(String(id));
      if (row?.trashed === trashed && (project === null || row.projectId === project)) selected.push(row);
    }
    // Running sessions are recorded in launch order. Read their runtime state
    // in profile order, as when filtering the original project or fleet.
    if (!p.dirIds) selected.sort(byPosition);
    const matching = matches ? selected.filter(matches) : selected;
    if (field) sortBy(matching, index, field, direction);
    else if (p.dirIds) matching.sort(byPosition);
    return [matching, null];
  }
  if (!field) return [rows, matches];
  const key = JSON.stringify([trashed, field, direction, project]);
  const orders = index.sortOrders;
  const cached = orders.get(key);
  if (!cached && matches) {
    // A selective cold search should only sort its matches. An unfiltered
    // request can populate the reusable order for later pages and filters.
    return [sortBy(rows.filter(matches), index, field, direction), null];
  }
  const order = cached || { field, rows: sortBy(rows.slice(), index, field, direction) };
  orders.delete(key);
  orders.set(key, order);
  if (orders.size > MAX_SORT_ORDERS) orders.delete(orders.keys().next().value);
  return [order.rows, matches];
}

const comparableValue = value => value === null || typeof value === "string"
  || typeof value === "boolean" || Number.isFinite(value);

function filterSignature(p) {
  const prototype = Object.getPrototypeOf(p);
  if (prototype !== Object.prototype && prototype !== null) return null;
  const fields = [];
  for (const key of Object.keys(p).sort()) {
    if (PAGE_FIELDS.has(key)) continue;
    const value = p[key];
    if (value === undefined) continue;
    // Only ordinary IPC options can be compared without losing information
    // such as the difference between undefined and null inside an array.
    if (!comparableValue(value) && !(Array.isArray(value) && [...value].every(comparableValue))) return null;
    fields.push([key, value]);
  }
  return JSON.stringify(fields);
}

function filteredCandidates(index, p, { trashed, project, projects, running, runtimeFor }) {
  // Retain a few saved filter orders across independent list views. Runtime
  // filters and explicit ID queries already have their own candidates.
  const reusable = index.fromSavedProfiles && Number.isSafeInteger(index.version)
    && !p.openStatus && !p.coreType?.length && !p.dirIds;
  const cached = reusable ? recentFilteredOrders.get(index) : null;
  const orders = cached && cached.version === index.version && cached.lookups === index.lookups
    ? cached.orders : null;
  if (cached && !orders) recentFilteredOrders.delete(index);
  let signature;
  if (orders) {
    signature = filterSignature(p);
    const saved = orders.get(signature);
    if (saved) {
      if (saved.matches) {
        saved.rows = saved.rows.filter(saved.matches);
        saved.matches = null;
      }
      orders.delete(signature);
      orders.set(signature, saved);
      return [saved.rows, null];
    }
  }
  const filter = compileFilter(p, index, runtimeFor, project === null ? projects : null);
  const [rows, matches] = orderedCandidates(index, p, trashed, project, running, filter);
  if (!reusable || !filter) return [rows, matches];
  if (signature === undefined) signature = filterSignature(p);
  if (signature === null) return [rows, matches];
  // The first page collects only its own rows when the candidates are ordered.
  // Collect the full matching order on a subsequent request for the same filter.
  const entries = orders ?? new Map();
  if (!orders) recentFilteredOrders.set(index, { version: index.version, lookups: index.lookups, orders: entries });
  entries.set(signature, { rows, matches });
  if (entries.size > MAX_FILTER_ORDERS) entries.delete(entries.keys().next().value);
  return [rows, matches];
}

function selectPage(rows, matches, start, end) {
  if (!matches) return { total: rows.length, page: rows.slice(start, end) };
  const page = [];
  let total = 0;
  for (const row of rows) {
    if (!matches(row)) continue;
    if (total >= start && total < end) page.push(row);
    total++;
  }
  return { total, page };
}

// Sorting and metadata filters use saved rows. Read runtime state only for
// the page being returned, or when an explicit filter needs to count open rows.
function queryProfiles(service, p = {}, projectRow) {
  const { offset, limit } = pageBounds(p.page_index ?? p.pageIndex ?? 1, p.page_size ?? p.pageSize ?? 10);
  const { id: project, ids: projects } = projectScope(p);
  if (project !== null && projects && !projects.has(project)) return { rows: [], total: 0 };
  const projection = service.profileIndex();
  const snapshot = projection.snapshot;
  const { engine } = service;
  const runtimeViews = projection.fromSavedProfiles && (p.openStatus || p.coreType?.length) ? new Map() : null;
  const runtimeFor = row => {
    const profile = snapshot[row.position];
    if (!runtimeViews) return profile;
    if (!engine.running.has(profile.id)) return undefined;
    if (!runtimeViews.has(profile.id)) runtimeViews.set(profile.id, engine.publicRunning(profile.id));
    return runtimeViews.get(profile.id);
  };
  const trashed = p.isDelete === true || p.isDelete === 1 || p.isDelete === "1" || p.isDelete === "true";
  const running = projection.fromSavedProfiles && p.openStatus ? engine.running : null;
  const [candidates, matches] = filteredCandidates(projection, p, { trashed, project, projects, running, runtimeFor });
  const { total, page } = selectPage(candidates, matches, offset, offset + limit);
  const table = p.projection === "table";
  return { rows: page.map(row => {
    const profile = snapshot[row.position];
    const runtime = runtimeViews?.get(profile.id);
    if (projectRow) {
      // An idle window's reference takes its engine from the saved profile.
      const mayHaveRuntime = projection.fromSavedProfiles && (engine.running?.has?.(profile.id) ?? true);
      return projectRow(profile, runtime ?? (mayHaveRuntime ? engine.publicRunning(profile.id) : undefined));
    }
    const view = projection.fromSavedProfiles ? engine.publicProfileView(profile, runtime) : profile;
    return table ? decorateProfile(view, projection.lookups, toProfileTableRow) : service.decorate(view, projection.lookups);
  }), total };
}

function queryProfileReferences(service, p) {
  return queryProfiles(service, p, (profile, runtime) => ({
    dirId: profile.id,
    windowSortNum: profile.number,
    coreType: (runtime?.engine ?? profile.engine) === "firefox" ? "Firefox" : "Chrome",
  }));
}

module.exports = { queryProfiles, queryProfileReferences };
