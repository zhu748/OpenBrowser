export type SyncPrefs = {
  syncNavigate: boolean;
  syncReload: boolean;
  syncTabs: boolean;
  syncScroll: boolean;
  pollIntervalMs: number;
  typingDelayMs?: number;
};

export type SyncLogEntry = {
  time: string;
  level: string;
  action: string;
  detail: string;
};

export type SyncStatus = {
  running: boolean;
  masterId: string;
  followerIds: string[];
  prefs: SyncPrefs;
  startedAt?: string;
  lastSyncAt?: string;
  syncCount: number;
  errorCount: number;
  lastError?: string;
  logs: SyncLogEntry[];
};

export type SyncProfileResult = {
  profileId: string;
  ok: boolean;
  detail?: string;
};

export type SyncActionReport = {
  action: string;
  results: SyncProfileResult[];
};

export type RunningProfileItem = {
  id: string;
  name: string;
  family: string;
  version: string;
  state: string;
};

export type SyncBinding = {
  GetWindowSyncStatus: () => Promise<SyncStatus>;
  SaveWindowSyncPrefs: (prefs: SyncPrefs) => Promise<SyncPrefs>;
  StartWindowSync: (masterId: string, followerIds: string[], prefs: SyncPrefs) => Promise<SyncStatus>;
  StopWindowSync: () => Promise<SyncStatus>;
  WindowSyncOpenSites: (targetIds: string[], urls: string[]) => Promise<SyncActionReport>;
  WindowSyncSendText: (targetIds: string[], mode: string, selector: string, lines: string[]) => Promise<SyncActionReport>;
  WindowSyncReloadAll: (targetIds: string[]) => Promise<SyncActionReport>;
  WindowSyncCloseExtraTabs: (targetIds: string[]) => Promise<SyncActionReport>;
  WindowSyncApplyLayout?: (targetIds: string[], mode: string) => Promise<SyncActionReport>;
  ListProfiles?: () => Promise<Array<{ id: string; name: string; family: string; version: string }>>;
  ListPreviewProcesses?: () => Promise<Array<{ profileId: string; state: string }>>;
};
