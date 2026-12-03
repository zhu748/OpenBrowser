import { request } from '../desktop';

export interface ProfileRow {
  id: string;
  windowName: string;
  windowRemark?: string;
  windowSortNum?: number;
  os?: string;
  coreType?: string;
  openStatus?: boolean;
  trashedAt?: string | null;
  rev?: number;
}

interface ProfileActionResult {
  warningMessages?: string[];
}

export type ProfileAction = 'start' | 'stop' | 'delete' | 'restore' | 'purge';

type ProfileRoutes = {
  'profiles:query': {
    input: { page_index: number; page_size: number; queryValue: string; isDelete: boolean; projection: 'table'; projectId?: string };
    output: { rows: ProfileRow[]; total: number };
  };
  'profiles:read': { input: { id: string }; output: ProfileRow & { rev: number } };
  'profiles:update': { input: Record<string, unknown> & { id: string; rev: number }; output: ProfileRow & { rev: number } };
  'profiles:create': { input: Record<string, unknown>; output: ProfileRow };
  'profiles:create-batch': {
    input: Record<string, unknown> & { createCount: number; windowNamePrefix: string };
    output: { successCount: number };
  };
  'profiles:start': { input: { id: string }; output: ProfileActionResult & { running: boolean } };
  'profiles:stop': { input: { id: string }; output: ProfileActionResult };
  'profiles:delete': { input: { ids: string[] }; output: ProfileActionResult & { trashed: number } };
  'profiles:restore': { input: { ids: string[] }; output: ProfileActionResult & { restored: number } };
  'profiles:purge-trash': {
    input: { ids: string[]; trashedAtById: Record<string, string | null>; revisions?: Record<string, number> };
    output: ProfileActionResult & { deleted: number };
  };
};

const requestProfile: <K extends keyof ProfileRoutes>(method: K, payload: ProfileRoutes[K]['input']) =>
  Promise<ProfileRoutes[K]['output']> = request;

export function queryProfiles(page: number, size: number, search: string, trash: boolean, projectId?: string) {
  return requestProfile('profiles:query', {
    page_index: page, page_size: size, queryValue: search, isDelete: trash, projection: 'table', ...(projectId && { projectId }),
  });
}

export function readProfile(id: string) {
  return requestProfile('profiles:read', { id });
}

export function editProfile(id: string, rev: number, patch: Record<string, unknown>) {
  return requestProfile('profiles:update', { ...patch, id, rev });
}

export function createProfile(fields: Record<string, unknown>) {
  return requestProfile('profiles:create', fields);
}

export function createProfiles(fields: Record<string, unknown>, count: number, namePrefix: string) {
  return requestProfile('profiles:create-batch', { ...fields, createCount: count, windowNamePrefix: namePrefix });
}

export function runProfileAction(action: ProfileAction, row: ProfileRow) {
  if (action === 'start' || action === 'stop') return requestProfile(`profiles:${action}`, { id: row.id });
  const ids = [row.id];
  if (action === 'delete' || action === 'restore') return requestProfile(`profiles:${action}`, { ids });
  return requestProfile('profiles:purge-trash', {
    ids,
    trashedAtById: { [row.id]: row.trashedAt ?? null },
    ...(row.rev === undefined ? {} : { revisions: { [row.id]: row.rev } }),
  });
}
