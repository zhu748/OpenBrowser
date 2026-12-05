const profileTables = new Set(["browser-list", "browser-recycle-list"]);

export function isProfileTable(key) { return profileTables.has(key); }

let profileCacheVersion = 0;
let projectCacheVersion = 0;
export function invalidateProfileTableCache() { profileCacheVersion += 1; }
export function invalidateProjectListCache() { projectCacheVersion += 1; }
export function listCacheVersion(key) {
  if (isProfileTable(key)) return profileCacheVersion;
  if (key === 'project-list') return projectCacheVersion;
}

const membershipActions = new Set(['delete', 'trash', 'restore']);
export function isProjectListChange(event) {
  const { type, action, ids, projectMembershipChanged } = event ?? {};
  if (type === 'profiles' && action === 'group-metadata') return true;
  // Untagged writes from older event sources still invalidate the list.
  if (projectMembershipChanged === false) return false;
  if (type === 'status') return ['profiles-update', 'profile-write-rollback'].includes(action);
  return type === 'profiles' && membershipActions.has(action)
    && (projectMembershipChanged === true || !Array.isArray(ids) || ids.length > 0);
}

const projectFields = ['scopeProjectId', 'projectId', 'projectIds'];

export function projectDetailId(route) {
  if (route.name !== 'project-item') return undefined;
  const value = route.params?.id;
  const id = Array.isArray(value) ? value[0] : value;
  return typeof id === 'string' || Number.isFinite(id) ? String(id) : '';
}

export function profileTableParams(values, projectId) {
  const query = { ...values };
  for (const key of projectId === undefined ? ['scopeProjectId'] : projectFields) delete query[key];
  return query;
}

export function detailProfileFilters(filters) {
  return filters.filter(field => !projectFields.includes(field.name));
}

export function profileRowsInProject(rows, projectId) {
  const expected = projectId === 'local-default' ? '' : projectId;
  return Boolean(projectId) && Array.isArray(rows) && rows.every(row => {
    const id = row?.projectId;
    return (typeof id === 'string' || Number.isFinite(id)) && String(id) === expected;
  });
}

export function canRestoreProjectProfileCache(entry, projectId) {
  // Older or foreign entries (including empty ones) are not proof of an exact read.
  if (entry?.meta?.scopeProjectId !== projectId || !profileRowsInProject(entry?.rows, projectId)) return false;
  const fields = entry.meta.filtersMenu ?? [];
  return Array.isArray(fields) && fields.every(field => field && !projectFields.includes(field.name))
    && !projectFields.some(key => Object.hasOwn(entry.outerParams ?? {}, key));
}

export function sortDirection(value) {
  return value ? { 1: 'asc', '-1': 'desc', asc: 1, desc: -1 }[String(value)] : undefined;
}

export function columnSlotDetails({ headerSlot, slot, headerRender, render, ...details }) {
  return details;
}

export function reuseProfilePage(previous, rows, equal) {
  if (!previous.length) return rows.length ? rows : previous;
  if (!rows.length) return rows;
  const byId = new Map(previous.map(row => [row.id, row]));
  let merged = rows;
  let unchanged = previous.length === rows.length;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i], prior = byId.get(row.id);
    // Runtime and catalogue fields can change without a saved revision change.
    if (prior && prior.rev === row.rev && equal(prior, row)) {
      if (merged === rows) merged = rows.slice();
      merged[i] = prior;
    }
    if (merged[i] !== previous[i]) unchanged = false;
  }
  return unchanged ? previous : merged;
}

export function buildTableQuery({ first, pageSize, filters, tableParams, runtimeParams, sortField, sortOrder }) {
  const query = {
    page_index: Math.ceil(first / pageSize) + 1, page_size: pageSize,
    ...filters, ...tableParams, ...runtimeParams,
  };
  if (sortField) {
    query.orderName = sortField;
    const direction = sortDirection(sortOrder);
    if (direction) query.orderType = direction;
  }
  return query;
}

function pageData(response) {
  if (response?.code != null && response.code !== 0) {
    throw Object.assign(Error(response.msg || response.message || "列表读取失败"), { code: response.code });
  }
  const data = response?.data ?? response;
  return { total: Number(data?.total) || 0, rows: Array.isArray(data?.rows) ? data.rows : [] };
}

const queryScalar = value => value == null || typeof value === 'string'
  || typeof value === 'number' || typeof value === 'boolean';

function matchTableQuery(query) {
  const fields = Object.entries(query);
  for (const entry of fields) {
    const value = entry[1];
    if (queryScalar(value)) continue;
    if (!Array.isArray(value)) return null;
    const copy = value.slice();
    if (Object.keys(copy).length !== copy.length || !copy.every(queryScalar)) return null;
    entry[1] = copy;
  }
  return other => Object.keys(other).length === fields.length && fields.every(([key, value]) => {
    if (!Object.hasOwn(other, key)) return false;
    const next = other[key];
    return Array.isArray(value) ? Array.isArray(next) && next.length === value.length
      && value.every((item, i) => Object.hasOwn(next, i) && Object.is(item, next[i]))
      : Object.is(value, next);
  });
}

export function createTableLoader({ wait, params, read, apply, busy, failed, paginate, version }) {
  let revision = 0, activation = 0, disposed = false, pending, dirty = false;
  let foregroundPending = false;
  let flight;
  async function load(background = false) {
    if (disposed) return;
    if (!background) {
      foregroundPending = true;
      busy(true);
    }
    // Preserve the active read's publication guard when a notification and
    // a foreground request need the same page at the same data version.
    if (flight?.current()) {
      try { if (flight.matches(params())) return flight.done; }
      catch (_) { /* The normal load reports invalid query inputs. */ }
    }
    const ticket = ++revision;
    const latest = () => !disposed && revision === ticket;
    let readVersion = version?.();
    const current = () => latest() && readVersion === version?.();
    const done = readPage();
    return done;

    async function readPage() {
      try {
        await wait();
        if (!latest()) return;
        // A notification during IPC invalidates the response even if the
        // coalesced follow-up hasn't started yet. Never cache it as current.
        readVersion = version?.();
        const query = params();
        const matches = readVersion === undefined ? null : matchTableQuery(query);
        if (matches) flight = { ticket, current, matches, done };
        let page = query.page_index;
        let result = pageData(await read(query, current));
        if (!current()) return;
        if (paginate() && result.rows.length === 0 && page > 1) {
          const lastPage = Math.max(1, Math.ceil(result.total / query.page_size));
          if (lastPage < page) {
            page = lastPage;
            result = pageData(await read({ ...query, page_index: page }, current));
            if (!current()) return;
          }
        }
        // A profile-change read can replace a manual read, but must still apply it as a manual refresh.
        apply(result, {
          background: !foregroundPending,
          first: page !== query.page_index ? (page - 1) * query.page_size : undefined,
        });
      } catch (error) {
        if (current()) failed(error);
      } finally {
        if (flight?.ticket === ticket) flight = null;
        // Keep foreground selection semantics and the loading state if an
        // invalidation already queued a replacement for this obsolete read.
        if (latest() && (readVersion === version?.() || !dirty)) {
          foregroundPending = false;
          busy(false);
        }
      }
    }
  }
  function refresh() {
    if (disposed) return;
    const active = activation;
    dirty = true;
    pending ||= Promise.resolve().then(async () => {
      while (active === activation && dirty && !disposed) {
        dirty = false;
        await load(true);
      }
    }).finally(() => {
      if (active !== activation) return;
      pending = null;
      if (dirty && !disposed) return refresh();
    });
    return pending;
  }
  function invalidate() {
    if (disposed) return;
    // Cache-only navigation supersedes reads just as a new request would.
    // Give a new scope its own background lane, even if the old IPC stalls.
    revision++;
    activation++;
    flight = null;
    pending = null;
    dirty = false;
    foregroundPending = false;
    busy(false);
  }
  return { load, refresh, invalidate, dispose() { disposed = true; } };
}
