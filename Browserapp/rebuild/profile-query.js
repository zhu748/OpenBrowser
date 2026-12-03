"use strict";

const { pageBounds } = require("./page-bounds");
const { projectNameFor } = require("./profile-index");

const QUERY_FIELDS = { name: "windowName", remark: "windowRemark", note: "windowRemark", sortNum: "windowSortNum", id: "windowSortNum" };
const ORDER_FIELDS = {
  profile: "windowSortNum", profileName: "windowSortNum", windowSortNum: "windowSortNum",
  name: "windowName", windowName: "windowName", openTime: "openTime", createTime: "createdAt", updateTime: "updatedAt",
};
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const DATE_ORDER_FIELDS = new Set(["createdAt", "updatedAt", "openTime", "trashedAt"]);
const MAX_SORT_ORDERS = 4;
const values = value => (Array.isArray(value) ? value : String(value ?? "").split(",")).map(String).filter(Boolean);
const projectKey = id => id === "local-default" ? "" : id;

function projectScope(p) {
  const requested = p.projectId || p.projectIds;
  const ids = requested ? new Set(String(requested).split(",").map(projectKey)) : null;
  if (Object.hasOwn(p, "scopeProjectId")) {
    // A detail route scopes to one opaque project ID, including IDs containing commas.
    if (typeof p.scopeProjectId !== "string" || !p.scopeProjectId.length) throw Error("项目范围无效");
    const project = projectKey(p.scopeProjectId);
    return { project, conflict: ids !== null && !ids.has(project) };
  }
  if (ids?.size === 1) return { project: ids.values().next().value };
  return { project: null, ids };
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

const timestampsByProjection = new WeakMap();

function timestampsFor(index, key) {
  let byField = timestampsByProjection.get(index);
  if (!byField) timestampsByProjection.set(index, byField = {});
  // Allocate per used field. NaN is unparsed; missing and invalid dates sort
  // before known dates in ascending order and are excluded from date filters.
  return byField[key] ??= new Float64Array(index.snapshot.length).fill(NaN);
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

function compileFilters(p, index, runtimeFor) {
  const { snapshot } = index;
  const filters = [];
  if (p.windowName) filters.push(row => row.windowName.includes(p.windowName));
  if (p.openStatus) filters.push(row => runtimeFor(row)?.running);
  if (p.isOften) filters.push(row => row.isOften);
  const query = String(p.queryValue || "").toLowerCase();
  if (query) {
    if (!p.queryKey || p.queryKey === "name_remark") filters.push(row => row.searchText.includes(query));
    else if (Object.hasOwn(QUERY_FIELDS, p.queryKey)) {
      const field = QUERY_FIELDS[p.queryKey];
      filters.push(row => String(row[field]).toLowerCase().includes(query));
    } else if (p.queryKey === "tag") {
      const matching = new Set();
      for (const [id, label] of index.labelById) {
        if (String(label.name ?? "").toLowerCase().includes(query)) matching.add(id);
      }
      filters.push(row => row.labelIds.some(id => matching.has(id)));
    } else if (p.queryKey === "project_name") {
      filters.push(row => String(projectNameFor(snapshot[row.position], index.groupById)).toLowerCase().includes(query));
    }
  }
  if (p.sortNums) {
    const selected = new Set(values(p.sortNums));
    filters.push(row => selected.has(String(row.windowSortNum)));
  }
  if (p.osList?.length) {
    const selected = new Set(values(p.osList));
    filters.push(row => selected.has(row.os));
  }
  if (p.coreType?.length) {
    const selected = new Set(values(p.coreType));
    filters.push(row => {
      const engine = runtimeFor(row)?.engine;
      return selected.has(engine ? (engine === "firefox" ? "Firefox" : "Chrome") : row.coreType);
    });
  }
  if (p.labelIds?.length) {
    const selected = new Set(values(p.labelIds));
    filters.push(row => row.labelIds.some(id => selected.has(String(id))));
  }
  if (p.windowRemark) filters.push(row => row.windowRemark.includes(p.windowRemark));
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
  return filters;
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

function orderedCandidates(index, p, trashed, project, filters) {
  const field = p.orderName === "updateTime" && trashed ? "trashedAt"
    : Object.hasOwn(ORDER_FIELDS, p.orderName) ? ORDER_FIELDS[p.orderName] : null;
  const direction = /desc|^-1$/i.test(String(p.orderType)) ? -1 : 1;
  if (p.dirIds) {
    const selected = [...new Set(values(p.dirIds))]
      .map(id => index.summariesById.get(id))
      .filter(row => row?.trashed === trashed && (project === null || row.projectId === project) && filters.every(matches => matches(row)));
    return [field ? sortBy(selected, index, field, direction) : selected.sort((a, b) => a.position - b.position), []];
  }
  const rows = project === null
    ? (trashed ? index.deletedRows : index.activeRows)
    : (trashed ? index.deletedByProject : index.activeByProject).get(project) ?? [];
  if (!field) return [rows, filters];
  const key = JSON.stringify([trashed, field, direction, project]);
  const orders = index.sortOrders;
  const cached = orders.get(key);
  if (!cached && filters.length) {
    // A selective cold search should only sort its matches. An unfiltered
    // request can populate the reusable order for later pages and filters.
    const selected = rows.filter(row => filters.every(matches => matches(row)));
    return [sortBy(selected, index, field, direction), []];
  }
  const order = cached || sortBy(rows.slice(), index, field, direction);
  orders.delete(key);
  orders.set(key, order);
  if (orders.size > MAX_SORT_ORDERS) orders.delete(orders.keys().next().value);
  return [order, filters];
}

function selectPage(rows, filters, start, end) {
  if (!filters.length) return { total: rows.length, page: rows.slice(start, end) };
  const page = [];
  let total = 0;
  for (const row of rows) {
    if (!filters.every(matches => matches(row))) continue;
    if (total >= start && total < end) page.push(row);
    total++;
  }
  return { total, page };
}

// Sorting and metadata filters use saved rows. Read runtime state only for
// the page being returned, or when an explicit filter needs to count open rows.
function queryProfiles(service, p = {}, projectRow) {
  const { offset, limit } = pageBounds(p.page_index ?? p.pageIndex ?? 1, p.page_size ?? p.pageSize ?? 10);
  const { project, ids, conflict } = projectScope(p);
  if (conflict) return { rows: [], total: 0 };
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
  const filters = compileFilters(p, projection, runtimeFor);
  if (ids) filters.unshift(row => ids.has(row.projectId));
  const [candidates, remainingFilters] = orderedCandidates(projection, p, trashed, project, filters);
  const { total, page } = selectPage(candidates, remainingFilters, offset, offset + limit);
  return { rows: page.map(row => {
    const profile = snapshot[row.position];
    const runtime = runtimeViews?.get(profile.id);
    if (projectRow) {
      return projectRow(profile, projection.fromSavedProfiles ? runtime ?? engine.publicRunning(profile.id) : undefined);
    }
    const view = projection.fromSavedProfiles ? engine.publicProfileView(profile, runtime) : profile;
    return service.decorate(view, projection);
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
