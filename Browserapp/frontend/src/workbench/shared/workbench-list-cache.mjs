import { ref } from './workbench-vue.js';
import { i as defineStore } from './agent-BmSFI9WH.js';
import { useWorkspace } from './workbench-local-workspace.js';
import { listCacheVersion } from './workbench-table.js';

const keys = Object.freeze({ BROWSER_LIST: 'browser-list', ACCOUNT_LIST: 'account-list', PROJECT_LIST: 'project-list', ECOMMERCE_ACCOUNT_LIST: 'ecommerce-account-list' });
const MAX_RECENT_PROJECTS = 5;
const buildScopeKey = query => JSON.stringify(Object.fromEntries(Object.keys(query).sort().map(key => [key, query[key]])));
const isProjectDetailScope = ({ projectId }) => projectId != null && String(projectId) !== '';
const tracksProjects = (list, query) => (list === keys.BROWSER_LIST || list === keys.ECOMMERCE_ACCOUNT_LIST) && isProjectDetailScope(query);
const workspaceKey = (list, workspace) => JSON.stringify([list, String(workspace)]);

const useListCache = defineStore('listCache', () => {
  const workspaces = ref(new Map());
  function bucket(list, workspace, create = false) {
    if (!workspace) return;
    const key = workspaceKey(list, workspace);
    if (create && !workspaces.value.has(key)) {
      workspaces.value.set(key, { scopes: new Map(), recentProjects: new Set() });
    }
    return workspaces.value.get(key);
  }

  function remember({ scopes, recentProjects }, list, query, key) {
    if (!tracksProjects(list, query)) return;
    recentProjects.delete(key);
    recentProjects.add(key);
    if (recentProjects.size > MAX_RECENT_PROJECTS) {
      const oldest = recentProjects.values().next().value;
      recentProjects.delete(oldest);
      scopes.delete(oldest);
    }
  }

  function update(list, workspace, query, part, value) {
    const current = bucket(list, workspace, true);
    if (!current) return;
    const key = buildScopeKey(query);
    const scope = current.scopes.get(key);
    if (scope) scope[part] = value;
    else current.scopes.set(key, { [part]: value });
    remember(current, list, query, key);
  }

  function get(list, workspace, query) {
    const entry = bucket(list, workspace)?.scopes.get(buildScopeKey(query))?.rows;
    return entry?.version === listCacheVersion(list) ? entry ?? null : null;
  }

  function touch(list, workspace, query) {
    const current = bucket(list, workspace);
    if (!current) return;
    const key = buildScopeKey(query);
    const rows = current.scopes.get(key)?.rows;
    if (!rows) return;
    rows.lastAccessedAt = Date.now();
    remember(current, list, query, key);
  }

  function clearPart(list, workspace, query, part) {
    const current = bucket(list, workspace);
    if (!current) return;
    const { scopes, recentProjects } = current;
    const keys = query ? [buildScopeKey(query)] : scopes.keys();
    for (const key of keys) {
      const scope = scopes.get(key);
      if (!scope) continue;
      delete scope[part];
      if (!Object.hasOwn(scope, 'rows') && !Object.hasOwn(scope, 'scroll')) {
        scopes.delete(key);
        recentProjects.delete(key);
      }
    }
    if (!scopes.size) workspaces.value.delete(workspaceKey(list, workspace));
  }

  return {
    get,
    set: (list, workspace, query, data) => update(list, workspace, query, 'rows', {
      ...data, lastAccessedAt: Date.now(), version: listCacheVersion(list),
    }),
    touch,
    hasValid: (...args) => get(...args) !== null,
    invalidate: (list, workspace, query) => clearPart(list, workspace, query, 'rows'),
    clearAll: () => workspaces.value.clear(),
    setScrollOffset: (list, workspace, query, value) => update(list, workspace, query, 'scroll', value ?? 0),
    peekScrollOffset: (list, workspace, query) => bucket(list, workspace)?.scopes.get(buildScopeKey(query))?.scroll ?? null,
    clearScrollOffset: (list, workspace, query) => clearPart(list, workspace, query, 'scroll'),
    buildScopeKey,
    isProjectDetailScope,
  };
});
function useListInvalidation() {
  const cache = useListCache();
  const workspace = useWorkspace();
  return { invalidateCache(list, query) {
    const id = workspace.currentWorkspace?.id;
    if (id) cache.invalidate(list, String(id), query);
  } };
}
export { keys as vt, useListCache as bt, useListInvalidation as yt };
