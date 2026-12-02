const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { spawn } = require('child_process');
const cdp = require('./cdp');
const { TaskScheduler } = require('./automation/task-scheduler');
const { recordProfileLifecycle, profileLifecycle, recordProfileLaunchWarning, profileLaunchStatus,
  beginProfileStop, observeProfileStop, startCancelledError } = require('./engine/profile-lifecycle');
const { profileWriteGuard } = require('./engine/profile-write-guard');
const { allowGoogleLogin } = require('./automation/profile-defaults');
const { applyLanguagePreferences, applyDoNotTrackPreference, verifyLanguagePreferences, syncProfileLocalState } = require('./automation/profile-file-consistency');
const { chromiumPreferencesPath, readChromiumLaunchPreferences, reportPreferencesReadError } = require('./engine/launch-preferences');
const { preserveLegacySession, startupNavigationUrl, captureDeferredSessionUrls } = require('./engine/startup-session');
const { platformPreflight } = require('./automation/platform-preflight');
const { ensureStartPageServer } = require('./automation/start-page-server');
const { killProcessTree } = require('./automation/protocol/cross-platform');
const isolation = require('./automation/isolation');
const { lockPath, isProfileLockOwner, releaseProfileLock, isPidAlive, auditIsolation, validateDataRootIsolationSecure, assertProfileId, assertSafeProfileChild } = isolation;
const { BrowserKernelManager } = require('./automation/browser-kernel');
const {
  isChildExited,
  removeSingletonFiles,
  lifecycleTimeout,
  managedBrowserKillOptions,
  systemBrowserCandidatesForPlatform,
  appendDiagnosticOutput,
  formatBrowserStartupError,
  writeBrowserStartupDiagnostic,
  stopIpcStubForWindow,
  writeRawAtomically,
  sanitizeProfile: sanitizeProfileData,
} = require('./engine/index');
const { sanitizeInjectionScript, installCdpHardening } = require('./engine/cdp-hardening');
installCdpHardening(cdp);

const {
  RequestHeaderRewriter,
  backgroundNetworkFlagsForProfile,
  evaluateFingerprintDelivery,
} = require('./automation/request-header-rewriter');

const { isValidIanaTimezone, extractTimezoneFromArgs } = require('./engine/launch-display');
const { TrackedProfileMap } = require('./engine/profile-revisions');
const { assertProfileDataRootSettled, assertProfileNotMaintained } = require('./engine/profile-maintenance');
const { assertProfileRestoreReady } = require('./automation/cloud/file-restore');

const STOP_ALL_ITEM_TIMEOUT_MS = process.platform === 'win32' ? 22000 : 12000;
const BROWSER_START_CONCURRENCY = 4;

function loadPreferencesForUpdate(engine, root, id) {
  return readChromiumLaunchPreferences(root).catch((error) => {
    reportPreferencesReadError(engine, id, error);
    throw error;
  });
}

class BrowserEngine {
  constructor(app, options = {}) {
    this.app = app;
    // Host display scale provider (Windows). Defaulting the kernel UI scale to the real
    // display scale keeps browser chrome text/icons matching the rest of the OS on
    // high-DPI (125%/150%/200%) displays. Supplied by main.js; optional so tests and
    // non-Windows hosts keep the previous default of 1.
    this.getHostScaleFactor = typeof options.getHostScaleFactor === 'function' ? options.getHostScaleFactor : null;
    this.requestSystemNetwork = options.requestSystemNetwork;
    this.profiles = new TrackedProfileMap();
    this.running = new Map();
    // Per-profile lifecycle barriers. A browser must finish stopping (including
    // process-tree, proxy bridge, and profile-lock cleanup) before a new start
    // can acquire the same profile.
    this.starting = new Map();
    this.stopping = new Map();
    this.restarting = new Map();
    this.deletingProfiles = new Set();
    this.profileMaintenance = new Map();
    this.lifecycleGenerations = new Map(); // Active ownership, not queued start requests.
    this.lifecycleStopRequests = new Map();
    this.stopAllPromise = null;
    this.stopAllInProgress = false;
    this.shuttingDown = false;
    this._persistQueue = Promise.resolve();
    this.networkInfo = new Map();
    // The proxy library is loaded by the automation layer after engine.init().
    // Keep the reference here so linked profiles always resolve their current
    // credentials at sync/start time instead of relying on renderer storage.
    this.proxyStore = null;
    this.deliveryVerificationFailures = new Map();
    this.deliveryVerificationFailureTimestamps = new Map();
    this.extensions = new Map();
    this.assignments = new Map();
    this.listeners = new Set();
    this.stateFile = path.join(app.getPath('userData'), 'openbrowser-engine.json');
    this.dbFile = options.dbPath || path.join(app.getPath('userData'), 'openbrowser-data.db');
    this.sqliteStore = null;
    this.usingSqlite = false;
    const profileDataRoot = String(options.profileDataRoot || path.join(app.getPath('userData'), 'browser-profiles-v2'));
    const profileDataRootCheck = validateDataRootIsolationSecure(profileDataRoot);
    if (!profileDataRootCheck.ok) throw new Error(profileDataRootCheck.message);
    this.profileDataRootPath = profileDataRootCheck.root;
    // Source-tree + packaged discovery for OpenBrowser 148 kernel.
    // Layout: Browserapp/kernels/macos-x64/chrome_148/openbrowser_148/OpenBrowser.app/...
    // Env override: OPENBROWSER_KERNEL_ROOT = dir that contains openbrowser/ chrome_148 ...
    const resourceRoots = [];
    try {
      if (typeof process !== 'undefined' && process.resourcesPath) resourceRoots.push(process.resourcesPath);
    } catch (_) {}
    try {
      resourceRoots.push(__dirname);
      resourceRoots.push(path.join(__dirname, 'kernels'));
      resourceRoots.push(path.join(__dirname, 'resources'));
      resourceRoots.push(path.join(__dirname, '..', 'resources'));
    } catch (_) {}
    try {
      const envRoot = String(process.env.OPENBROWSER_KERNEL_ROOT || '').trim();
      if (envRoot) resourceRoots.push(envRoot);
    } catch (_) {}
    this.kernelManager = new BrowserKernelManager(app.getPath('userData'), {
      onProgress: (p) => this.emit({ type: 'kernel-progress', ...p }),
      isKernelTreeInUse: (tree) => this.isKernelTreeInUse(tree),
      resourceRoots,
    });
    this.preferIndependentKernel = options.preferIndependentKernel !== false;
    // A fingerprint environment must never launch the user's installed browser.
    this.allowSystemBrowserFallback = false;
    this.systemBrowserPath = null;
    this.kernelBootstrapPromise = null;
    this.startPageServer = null;
    this.startPagePromise = null;
  }

  async ensureStartPage() {
    if (this.startPageServer?.server) {
      this.startPageServer.setEngine?.(this);
      return this.startPageServer;
    }
    // Share the in-flight start across concurrent callers (the module-level
    // singleton guard alone still leaves a window while `await start()` runs:
    // `server` is only assigned after the port is bound).
    if (!this.startPagePromise) {
      this.startPagePromise = ensureStartPageServer({ engine: this })
        .catch((error) => {
          this.startPagePromise = null;
          throw error;
        });
    }
    this.startPageServer = await this.startPagePromise;
    this.startPageServer.setEngine?.(this);
    return this.startPageServer;
  }

  sanitizeProfile(value) {
    return sanitizeProfileData(value);
  }

  getProfileDataRoot() { return this.profileDataRootPath; }

  /**
   * Cross-platform preflight against the current data root + real profile ids.
   * Pure/cheap: surfaces Windows MAX_PATH risk, missing env, Linux sandbox, etc.
   */
  platformPreflightReport() {
    const ids = [...this.profiles.keys()];
    const maxProfileIdLen = ids.reduce((m, id) => Math.max(m, String(id).length), 0) || undefined;
    // The integrated anti-detect kernel (openbrowser-148) is x64-only by design — see
    // isOpenBrowser148SupportedHost / the macos-x64 bundle layout. Pass that fact through so
    // the arm64 advisories (mac-arm-rosetta / win-arm-kernel) can fire on Apple Silicon and
    // Windows-on-ARM; without it those branches were unreachable. The arch === 'arm64' guard
    // inside platformPreflight keeps x64 hosts silent.
    return platformPreflight({
      profileDataRoot: this.profileDataRootPath,
      maxProfileIdLen,
      kernelRequiresX64: true,
    });
  }

  setProfileDataRoot(value) {
    const lease = this.reserveProfileDataRootChange(value);
    try { return lease.publish(); }
    finally { lease.release(); }
  }

  reserveProfileDataRootChange(value) {
    assertProfileDataRootSettled(this);
    if (this.shuttingDown || this.stopAllInProgress) {
      throw Object.assign(new Error('Browser engine is stopping'), { code: 'ENGINE_SHUTTING_DOWN' });
    }
    const raw = String(value || '').trim();
    if (!raw) throw new Error('Environment data directory is required');
    if (this.running.size || this.starting.size || this.stopping.size || this.profileMaintenance?.size || this.deletingProfiles.size) {
      throw new Error('Stop all browser environments before changing the data directory');
    }
    const check = validateDataRootIsolationSecure(raw);
    if (!check.ok) throw new Error(check.message);
    const root = check.root;
    const token = Symbol('profile-data-root-change');
    this.profileDataRootChange = token;
    return {
      root,
      assertUsable: () => {
        const current = validateDataRootIsolationSecure(root);
        if (!current.ok) throw new Error(current.message);
        try {
          if (!fs.lstatSync(root).isDirectory()) throw new Error('Not a directory');
        } catch (cause) {
          throw Object.assign(new Error('环境数据目录不可用，设置未更改', { cause }), { code: cause.code || 'PROFILE_DATA_ROOT_UNAVAILABLE' });
        }
      },
      // The caller holds this lease through the file commit. Publishing
      // must be synchronous and infallible after the rename.
      publish: () => { this.profileDataRootPath = root; return root; },
      release: () => {
        if (this.profileDataRootChange === token) this.profileDataRootChange = null;
      },
    };
  }

  profileRoot(id) { return path.join(this.profileDataRootPath, assertProfileId(id)); }

  async resetTabs(root) {
    const profile = path.join(root, 'Default');
    for (const name of ['Sessions', 'Current Session', 'Current Tabs', 'Last Session', 'Last Tabs']) {
      const target = await assertSafeProfileChild(root, path.join(profile, name));
      await fsp.rm(target, { recursive: true, force: true });
    }
  }

  async enforceDataRetention(root, profile, engine = 'chromium') {
    const { enforceDataRetentionFirefox, removeBrowserFiles } = require('./automation/browser-data');
    if (engine === 'firefox') return enforceDataRetentionFirefox(root, profile);
    const a = profile?.advanced || {};
    const targets = [];
    if (a.saveCookies === false) targets.push('Network/Cookies', 'Network/Cookies-journal', 'Cookies', 'Cookies-journal');
    if (a.savePasswords === false) targets.push('Login Data', 'Login Data-journal', 'Login Data For Account', 'Login Data For Account-journal');
    if (a.saveBookmarks === false) targets.push('Bookmarks', 'Bookmarks.bak');
    if (a.saveLocalStorage === false) targets.push('Local Storage');
    if (a.saveIndexedDB === false) targets.push('IndexedDB');
    if (a.saveHistory === false) targets.push('History', 'History-journal', 'History-wal', 'History-shm', 'Visited Links', 'Top Sites', 'Top Sites-journal');
    await removeBrowserFiles(root, targets.map((name) => path.join('Default', name)));
  }

  async applyProfilePreferences(root, profile, existing) {
    const prefs = existing ?? await loadPreferencesForUpdate(this, root, profile.id);
    // Reset zoom in this same read/modify/write. An earlier independent
    // reset could already have replaced the file when the main read fails.
    if (prefs.partition && typeof prefs.partition === 'object') prefs.partition.per_host_zoom_levels = {};
    if (prefs.browser && typeof prefs.browser === 'object' && 'default_zoom_level' in prefs.browser) prefs.browser.default_zoom_level = 0;
    // Native extension identity follows Chromium's manifest key/path rules.
    // Save pins before process launch so Chrome does not overwrite live prefs.
    prefs.extensions ||= {};
    let pinned = new Set(Array.isArray(prefs.extensions.pinned_extensions) ? prefs.extensions.pinned_extensions : []);
    for (const id of this.assignments.get(profile.id) || []) {
      const extension = this.extensions.get(id);
      if (!extension || !['pin', 'unpin'].includes(extension.fixedPlugin)) continue;
      // Pinning is best-effort: an extension directory that was deleted or
      // corrupted outside the app (antivirus quarantine, half-finished store
      // update) must not abort the whole profile launch — it used to bubble a
      // bare ENOENT out of prepareProfileFilesForStart with no hint which
      // extension was at fault. Skip it and surface a warning instead,
      // matching the per-extension isolation used by reloadAllExtensions.
      try {
        const manifest = JSON.parse(await fsp.readFile(path.join(extension.path, 'manifest.json'), 'utf8'));
        const runtimeId = manifest.key
          ? require('./automation/crx-reader').extensionIdFromPublicKey(Buffer.from(manifest.key, 'base64'))
          : require('./automation/extension-identity').extensionIdFromPath(extension.path);
        if (extension.fixedPlugin === 'pin') pinned.add(runtimeId); else pinned.delete(runtimeId);
      } catch (error) {
        this.emit({ type: 'extension-error', id, code: 'manifest-unreadable', message: `扩展 ${extension.name || id} 无法读取，已跳过置顶设置：${error.message}` });
      }
    }
    prefs.extensions.pinned_extensions = [...pinned];
    prefs.profile ||= {}; prefs.profile.default_content_setting_values ||= {};
    prefs.profile.exit_type = 'Normal'; prefs.profile.exited_cleanly = true;
    prefs.devtools ||= {};
    prefs.devtools.preferences ||= {};
    prefs.policy ||= {};
    prefs.policy.developer_tools_availability = 1;
    prefs.DeveloperToolsAvailability = 1;
    const content = prefs.profile.default_content_setting_values;
    content.fullscreen = 1;
    content.automatic_fullscreen = 1;
    content.window_placement = 1;
    content.window_management = 1;
    prefs.fullscreen ||= {};
    prefs.fullscreen.allowed = true;
    prefs.profile.content_settings ||= {};
    prefs.profile.content_settings.exceptions ||= {};
    const exceptions = prefs.profile.content_settings.exceptions;
    for (const key of ['fullscreen', 'automatic_fullscreen', 'window_placement', 'window_management']) {
      exceptions[key] ||= {};
      exceptions[key]['*,*'] = { setting: 1 };
      exceptions[key]['[*.]*,*'] = { setting: 1 };
    }
    if (profile.advanced.blockImages) content.images = 2; else delete content.images;
    if (profile.advanced.blockSound) content.sound = 2; else delete content.sound;
    if (profile.advanced.blockNotifications) content.notifications = 2; else delete content.notifications;
    // 「完全禁用弹窗拦截」= 允许弹窗 (ALLOW=1)，不是屏蔽弹窗 (BLOCK=2)
    if (profile.advanced.blockPopups) content.popups = 1; else delete content.popups;
    if (profile.privacy.media === 'blocked') { content.media_stream_mic = 2; content.media_stream_camera = 2; } else { delete content.media_stream_mic; delete content.media_stream_camera; }
    if (profile.privacy.geoMode === 'disabled') content.geolocation = 2;
    else if (profile.privacy.geoMode === 'prompt') content.geolocation = 3;
    else delete content.geolocation;
    const allowPasswords = Boolean(profile.advanced.savePasswords) && !profile.advanced.blockPasswordPrompt;
    prefs.credentials_enable_service = allowPasswords;
    prefs.profile.password_manager_enabled = allowPasswords;
    prefs.signin ||= {}; prefs.signin.allowed = allowGoogleLogin(profile);
    applyLanguagePreferences(prefs, profile);
    const expectedDnt = applyDoNotTrackPreference(prefs, profile);
    prefs.webkit ||= {}; prefs.webkit.webprefs ||= {};
    if (profile.privacy.fontMode === 'custom') prefs.webkit.webprefs.default_font_size = profile.privacy.fontSize;
    else delete prefs.webkit.webprefs.default_font_size;
    prefs.bookmark_bar ||= {};
    prefs.bookmark_bar.show_on_all_tabs = Boolean(profile.advanced.showBookmarkBar);
    // Native auto-restore can execute pages before the injection barrier.
    prefs.session ||= {};
    prefs.session.restore_on_startup = 5;
    await writeRawAtomically(await chromiumPreferencesPath(root), JSON.stringify(prefs), 0o600);
    try {
      const persisted = await readChromiumLaunchPreferences(root, { allowMissing: false });
      const issues = verifyLanguagePreferences(persisted, profile);
      const dntMismatch = persisted.enable_do_not_track !== expectedDnt;
      if (dntMismatch) issues.push({ key: 'enable_do_not_track', expected: expectedDnt ?? null, actual: persisted.enable_do_not_track ?? null });
      if (issues.length && typeof this.emit === 'function') {
        this.emit({ type: 'profile-file-sync-error', id: profile.id, key: dntMismatch ? 'preferences' : 'language', issues });
      }
      return { issues };
    } catch (error) {
      if (typeof this.emit === 'function') {
        this.emit({ type: 'profile-file-sync-error', id: profile.id, key: 'language', message: error.message });
      }
      return { issues: [{ key: 'profile.preferences', expected: 'readable', actual: error.message }] };
    }
  }

  /**
   * Pre-spawn profile file prep, parallelized. Zoom and managed settings share
   * one read-modify-write of Default/Preferences. Everything else
   * only rm's disjoint paths (Sessions / cache dirs / retained data files) and can overlap,
   * shortening the launch critical path (scales with disk latency and profile size).
   */
  async prepareProfileFilesForStart(root, profile, restoreSession) {
    // Under the launch lock, validate the primary before clearing tabs, cache
    // or other retained data. An unreadable profile must be safe to retry.
    const prefs = await loadPreferencesForUpdate(this, root, profile.id);
    await removeSingletonFiles(root, { attempts: 6, delayMs: 40 });
    // The startup pipeline owns the application lock. Stale-lock recovery is
    // exclusively an acquisition concern, not part of profile-file preparation.
    const jobs = [
      this.applyProfilePreferences(root, profile, prefs),
      this.enforceDataRetention(root, profile),
      (async () => {
        try {
          await syncProfileLocalState(root, profile);
        } catch (err) {
          if (typeof this.emit === 'function') {
            this.emit({
              type: 'profile-file-sync-error',
              id: profile.id,
              key: 'local_state',
              code: err.code || 'PROFILE_LOCAL_STATE_MISMATCH',
              message: err.message,
              issues: err.issues,
            });
          }
          throw err;
        }
      })(),
    ];
    jobs.push((async () => {
      // Chromium may restore saved tabs even when launched with about:blank.
      // Preserve the original files before removing them from the native path.
      if (restoreSession) await preserveLegacySession(root, 'chromium');
      await this.resetTabs(root);
    })());
    if (profile.advanced.clearCacheOnStart) jobs.push(this.clearProfileCache(root));
    // Keep the startup lock until every file writer has settled, including
    // when archiving or one of the independent preparation steps fails.
    const results = await Promise.allSettled(jobs);
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
  }

  resolveStartupUrls(profile, onInvalid) {
    const urls = [];
    // blank page: no platform URL
    if (String(profile.platform?.type || '') !== 'blank') {
      const rootStartUrl = String(profile.startUrl || '').trim();
      if (rootStartUrl) urls.push(rootStartUrl);
      const platformUrl = String(profile.platform?.startUrl || '').trim();
      if (platformUrl && !urls.includes(platformUrl)) urls.push(platformUrl);
    }
    const normalized = new Set();
    let rejected = false;
    for (const value of urls.concat(String(profile.advanced?.startUrls || '').split(/\r?\n/))) {
      if (!value.trim()) continue;
      const url = startupNavigationUrl(value);
      if (url) normalized.add(url);
      else rejected = true;
      if (normalized.size === 20) break;
    }
    if (rejected) onInvalid?.('已跳过格式无效或协议不受支持的启动网址');
    if (String(profile.platform?.type || '') === 'blank' && !normalized.size) normalized.add('about:blank');
    return [...normalized];
  }

  isolationAudit() {
    const running = [...this.running.entries()].map(([id, item]) => ({
      id,
      root: item.root,
      port: item.port,
      pid: item.pid,
    }));
    return auditIsolation(running);
  }

  async markProfileCleanExit(root) {
    const file = path.join(root, 'Default', 'Preferences');
    // Write failures stay swallowed (existing semantics): a Preferences write
    // that cannot complete must not abort the surrounding cleanup commit.
    try {
      const prefs = JSON.parse(await fsp.readFile(file, 'utf8')); prefs.profile ||= {};
      prefs.profile.exit_type = 'Normal'; prefs.profile.exited_cleanly = true;
      await writeRawAtomically(file, JSON.stringify(prefs), 0o600);
    } catch {
      return;
    }
    // 写后回读校验单独执行：rename 原子性只保证"旧或新"，写设备异常时也可能整档丢失；
    // 校验失败必须上报（不吞），让调用方/lifecycle-cleanup 记录到 sync-error，而非留下
    // 可能被 Chromium 视为崩溃现场的 Preferences。所有既有调用方均已 .catch(() => {})
    // 兜底，这里上抛不会打断清理流程，只会把异常传递给记录侧。
    try {
      const persisted = JSON.parse(await fsp.readFile(file, 'utf8'));
      if (persisted?.profile?.exit_type !== 'Normal' || persisted?.profile?.exited_cleanly !== true) {
        throw new Error('clean-exit 标记写入后回读不一致');
      }
    } catch (verifyError) {
      console.error('[BrowserEngine] clean-exit 标记回读校验失败:', verifyError?.message || verifyError);
      throw verifyError instanceof Error ? verifyError : new Error(String(verifyError));
    }
  }

  startNativeProfileMarker(pid, profileId) {
    if (process.platform !== 'win32' || !Number.isInteger(pid) || pid <= 0) return null;
    const executable = path.join(__dirname, 'native-profile-marker.exe'); if (!fs.existsSync(executable)) return null;
    try { return spawn(executable, [String(pid), String(profileId)], { windowsHide: true, stdio: 'ignore' }); } catch (_) { return null; }
  }

  /**
   * Clean resources acquired before a running item is published. Startup can
   * fail after Chromium has spawned but before the item has enough state for
   * cleanupRunningItem(); keep this path idempotent and use the same bounded
   * close/kill/wait ordering on every failure branch.
   */
  cleanupStartupResources(resources = {}) {
    if (resources.cleanupPromise) return resources.cleanupPromise;
    const ownsSharedResources = () => isProfileLockOwner(resources.root, resources.profileLock);
    const cleanup = async () => {
      const child = resources.child;
      const connection = resources.connection;
      let exited = await this.waitForBrowserExitAfterClose(child, connection, 'Browser.close', 2500);
      if (!exited) {
        if (child.pid && !isChildExited(child)) {
          await killProcessTree(child.pid, managedBrowserKillOptions(
            resources.browser,
            resources.root,
            resources.launchBinary,
          )).catch(() => {});
        }
        exited = await this.waitForChildExit(child, 2500);
      }

      try { connection?.close?.(); } catch (_) {}
      if (resources.markerProcess && !resources.markerProcess.killed) {
        try { resources.markerProcess.kill(); } catch (_) {}
      }
      await resources.proxyForwarder?.close().catch(() => {});
      await resources.firefoxImageFilter?.close();
      if (ownsSharedResources()) await stopIpcStubForWindow(resources.kernelWindowName).catch(() => {});
      if (child && !exited) {
        // Startup owns the same profile lock safety rule as running cleanup: a
        // process that may still be alive must keep the lock as a tombstone.
        return { exited: false, lockReleased: false, cleanupBlocked: true };
      }
      // root is recorded before acquireProfileLock(). A rejected acquisition
      // must not drain the browser that already owns that directory.
      if (resources.root && ownsSharedResources()) {
        const helperDrain = await this.drainProfileHelpers(resources.root);
        if (!helperDrain.known || helperDrain.pids.length) {
          return {
            exited: false,
            lockReleased: false,
            cleanupBlocked: true,
            helperPids: helperDrain.pids,
          };
        }
        if (ownsSharedResources()) await removeSingletonFiles(resources.root, { attempts: 6, delayMs: 40 });
      }
      if (resources.profileLock && resources.root) {
        const released = await releaseProfileLock(resources.root, resources.profileLock).catch(() => false);
        const lockStillPresent = fs.existsSync(lockPath(resources.root));
        if (!released && lockStillPresent) {
          return { exited: false, lockReleased: false, cleanupBlocked: true };
        }
        return { exited, lockReleased: !lockStillPresent };
      }
      return { exited, lockReleased: true };
    };
    resources.cleanupPromise = cleanup();
    return resources.cleanupPromise;
  }

  async waitForDevToolsEndpoint(root, timeout = 30000, child = null, signal) {
    const file = path.join(root, 'DevToolsActivePort');
    const deadline = performance.now() + timeout;
    const controller = new AbortController();
    const cancel = () => controller.abort(signal.reason);
    const childDone = () => controller.abort();
    const timer = setTimeout(() => controller.abort(), timeout);
    let watcher;
    let wake;
    const onAbort = () => wake?.();
    controller.signal.addEventListener('abort', onAbort, { once: true });
    signal?.addEventListener('abort', cancel, { once: true });
    child?.once?.('exit', childDone);
    child?.once?.('error', childDone);

    const assertChildAlive = () => {
      if (child?._startupDiagnostic?.spawnError) {
        throw new Error(`Browser process could not start: ${child._startupDiagnostic.spawnError}`);
      }
      if (child && isChildExited(child)) {
        throw new Error(formatBrowserStartupError(
          `Browser exited before CDP was ready (code ${child.exitCode}${child.signalCode ? ', signal ' + child.signalCode : ''})`,
          child, child._startupDiagnostic,
        ));
      }
    };
    try {
      signal?.throwIfAborted();
      try {
        watcher = fs.watch(root, (_event, name) => {
          if (!name || name === 'DevToolsActivePort') wake?.();
        });
        watcher.on('error', () => {
          watcher?.close();
          watcher = null;
          wake?.();
        });
      } catch (_) { watcher = null; }

      const active = () => !controller.signal.aborted && performance.now() < deadline;
      while (active()) {
        assertChildAlive();
        try {
          const content = await fsp.readFile(file, { encoding: 'utf8', signal: controller.signal });
          const [portLine, debuggerPath] = content.trim().split(/\r?\n/);
          const port = Number(portLine);
          if (Number.isInteger(port) && port > 0 && port <= 65535 && active()) {
            const webSocketUrl = await cdp.browserSocket(port, {
              timeoutMs: Math.max(1, Math.min(5000, deadline - performance.now())), signal: controller.signal,
            });
            const endpoint = new URL(webSocketUrl);
            const loopback = endpoint.protocol === 'ws:' && (endpoint.hostname === '127.0.0.1' || endpoint.hostname === 'localhost')
              && Number(endpoint.port || 80) === port;
            // Chromium records the browser-specific path alongside the port.
            // A listener which reused a stale port must not receive commands.
            if (active() && loopback && (!debuggerPath || endpoint.pathname === debuggerPath.trim())) {
              assertChildAlive();
              return { port, webSocketUrl };
            }
          }
        } catch (_) { /* The browser may publish the port before it can serve requests. */ }
        if (!active()) break;
        assertChildAlive();
        await new Promise(resolve => {
          const retry = setTimeout(() => wake?.(), Math.min(watcher ? 250 : 120, deadline - performance.now()));
          wake = () => { clearTimeout(retry); wake = null; resolve(); };
        });
      }
      signal?.throwIfAborted();
      assertChildAlive();
    } finally {
      clearTimeout(timer);
      watcher?.close();
      signal?.removeEventListener('abort', cancel);
      child?.removeListener?.('exit', childDone);
      child?.removeListener?.('error', childDone);
    }
    throw new Error(formatBrowserStartupError(
      'Browser started but CDP port was not ready', child, child?._startupDiagnostic,
    ));
  }

  emitStartProgress(profileId, phase, percent, message = '', lifecycleGeneration = null) {
    this.emit({
      type: 'profile-start-progress',
      id: profileId,
      phase,
      percent: Math.max(0, Math.min(100, Math.round(Number(percent) || 0))),
      message: message || '',
      lifecycleGeneration,
      starting: phase !== 'ready' && phase !== 'error',
      running: phase === 'ready',
    });
  }

  retainBlockedStartup(profile, resources, cause, generation, cleanupResult = {}) {
    const current = this.running.get(profile.id);
    if (current) return current;
    const error = new Error(`Browser startup cleanup is incomplete for profile ${profile.id}`);
    error.code = cleanupResult.helperPids?.length
      ? 'BROWSER_HELPERS_EXIT_UNCONFIRMED'
      : 'BROWSER_EXIT_UNCONFIRMED';
    error.cause = cause;
    error.pids = cleanupResult.helperPids || [];
    const item = {
      child: resources.child || null,
      cdpConnection: resources.connection || null,
      proxyForwarder: resources.proxyForwarder || null,
      firefoxImageFilter: resources.firefoxImageFilter || null,
      markerProcess: resources.markerProcess || null,
      profileLock: resources.profileLock || null,
      pid: resources.child?.pid || null,
      browser: resources.browser || null,
      root: resources.root || null,
      profile,
      engine: resources.browser?.engine || profile.engine || 'chromium',
      port: null,
      launchBinary: resources.launchBinary || null,
      kernelWindowName: resources.kernelWindowName || null,
      childExitState: {
        exited: isChildExited(resources.child),
        code: resources.child?.exitCode ?? null,
        signal: resources.child?.signalCode || null,
        error: null,
      },
      lifecycleGeneration: generation,
      cleanupState: 'blocked',
      cleanupAttempts: 1,
      exitCleanupReason: 'start-failed',
      cleanedUp: false,
      cleanupFailed: true,
      cleanupError: error,
      stopping: true,
      cleanupPromise: null,
      statusEmitted: false,
      profileClosedEmitted: false,
      extensions: [],
      loadedExtensions: [],
    };
    this.running.set(profile.id, item);
    return item;
  }

  async start(raw, launchOptions = {}) {
    if (this.shuttingDown) {
      throw Object.assign(new Error('Browser engine is shutting down'), { code: 'ENGINE_SHUTTING_DOWN' });
    }
    launchOptions = { headless: launchOptions?.headless === true, blockImages: launchOptions?.blockImages === true };
    const candidate = this.restoreStoredProxyCredentials(
      this.resolveStoredProxyProfile(this.sanitizeProfile(raw)),
      raw,
    );
    const id = candidate.id;
    const existing = this.profiles.get(id);
    candidate.createdAt = existing?.createdAt || candidate.createdAt || new Date().toISOString();
    candidate.updatedAt = existing?.updatedAt || candidate.updatedAt || candidate.createdAt;
    assertProfileNotMaintained(this, id);
    if (this.deletingProfiles?.has(id)) {
      throw Object.assign(new Error(`Profile ${id} is being deleted`), { code: 'PROFILE_DELETING' });
    }
    if (existing?.trashed || candidate.trashed) {
      throw Object.assign(new Error('所选窗口已移入回收站，请恢复后再打开'), { code: 'PROFILE_INACTIVE' });
    }
    const pendingStart = this.starting.get(id);
    if ((launchOptions.headless || launchOptions.blockImages) && (pendingStart || (this.running.has(id) && !this.stopping.has(id)))) {
      throw Object.assign(new Error('请先停止环境，再应用临时启动选项'), { code: 'PROFILE_BUSY', profileId: id });
    }
    if (pendingStart) return pendingStart;
    if (this.stopAllInProgress) {
      const error = new Error('Browser engine is stopping all environments');
      error.code = 'ENGINE_STOPPING';
      throw error;
    }

    // Firefox kernels have no CDP; they take the dedicated launch pipeline.
    // The decision lives here so every caller (UI, local API, RPA) gets it.
    if (this.profilePrefersFirefox(candidate)) {
      return this.startManaged(id, candidate, (generation) => this._startFirefox(candidate, generation, launchOptions));
    }
    return this.startManaged(id, candidate, (generation) => this._start(candidate, generation, launchOptions));
  }

  /**
   * Shared start bookkeeping (starting map + generation barrier). start() used
   * to inline this; the Chromium and Firefox pipelines both go through it now.
   */
  async startManaged(id, candidate, run) {
    assertProfileNotMaintained(this, id);
    const current = this.running.get(id);
    // A no-op relaunch must retain the running item's generation: its exit
    // handlers and profile-lock ownership still belong to that same instance.
    if (current && !this.stopping.has(id) && !current.cleanupFailed && !current.cleanedUp && !current.stopping) {
      return { ...this.publicRunning(id), alreadyRunning: true };
    }
    const assertProfileCurrent = profileWriteGuard(this, id);
    const generation = this.reserveLifecycleGeneration(id);
    let active = false;
    const cancellation = new AbortController();
    const queuedCancellation = new AbortController();
    const cancelQueued = () => queuedCancellation.abort(cancellation.signal.reason);
    cancellation.signal.addEventListener('abort', cancelQueued, { once: true });
    this.startScheduler ||= new TaskScheduler({ name: 'browser-start', concurrency: BROWSER_START_CONCURRENCY });
    // Publish the queue entry before cleanup or synchronous progress listeners
    // can reenter start() or stop(). A reservation is not yet a new owner.
    const task = Promise.resolve().then(async () => {
      const pendingStop = this.stopping.get(id);
      if (pendingStop) await pendingStop.catch(() => {});
      this.assertStartGenerationActive(id, generation);

      let afterStop = this.running.get(id);
      if (afterStop && (afterStop.cleanupFailed || afterStop.cleanedUp || afterStop.stopping)) {
        const childExited = afterStop.child ? isChildExited(afterStop.child) : !isPidAlive(afterStop.pid);
        if (afterStop.cleanupFailed && !childExited) {
          // A replacement request must not run a second kill path for a still
          // live browser. The owner remains visible for an explicit stop retry.
          throw afterStop.cleanupError || Object.assign(
            new Error(`Browser environment ${id} is still stopping; child exit has not been confirmed`),
            { code: 'BROWSER_EXIT_UNCONFIRMED' },
          );
        }
        // Use normal cleanup for a stopped child whose prior cleanup did not
        // finish. Never drop the lock or running item around failed retention.
        await this.stopRunningItem(id, afterStop);
        afterStop = this.running.get(id);
        if (afterStop && (afterStop.cleanupFailed || afterStop.cleanedUp || afterStop.stopping)) {
          throw afterStop.cleanupError || Object.assign(new Error(`Browser cleanup is incomplete for profile ${id}`), {
            code: 'PROFILE_CLEANUP_INCOMPLETE',
          });
        }
      }
      if (afterStop) {
        // Healthy instance already running: mark it so callers can tell a
        // fresh start from a no-op relaunch (previously indistinguishable).
        return { ...this.publicRunning(id), alreadyRunning: true };
      }
      this.assertStartGenerationActive(id, generation);
      this.lifecycleGenerations.set(id, generation);
      active = true;
      this.emitStartProgress?.(id, 'prepare', 1, '启动中…', generation);
      this.assertStartGenerationActive(id, generation);
      return this.startScheduler.schedule(async () => {
        cancellation.signal.removeEventListener('abort', cancelQueued);
        this.assertStartGenerationActive(id, generation);
        assertProfileCurrent();
        const profile = this.resolveStoredProxyProfile(candidate);
        this.assertProxyConcurrencyAvailable(profile);
        task.proxyReservation = profile;
        try {
          await assertProfileRestoreReady(this.profileRoot(id));
          this.assertStartGenerationActive(id, generation);
          assertProfileCurrent();
          return await run(generation);
        } finally {
          task.proxyReservation = null;
        }
      }, undefined, { signal: queuedCancellation.signal });
    });
    task.lifecycleGeneration = generation;
    task.abortController = cancellation;
    this.starting.set(id, task);
    this.invalidateStatusCache?.(id);
    try {
      return await task;
    } catch (error) {
      const lifecycle = profileLifecycle(this, id);
      if (active && lifecycle?.operation === 'start' && lifecycle.pending) {
        this.emit({ type: 'profile-start-progress', id, phase: 'error', percent: 0,
          message: error.message || String(error), error: true, errorCode: error?.code, lifecycleGeneration: generation });
      }
      throw error;
    } finally {
      cancellation.signal.removeEventListener('abort', cancelQueued);
      if (this.starting.get(id) === task) this.starting.delete(id);
      this.invalidateStatusCache?.(id);
    }
  }

  publicRunning(id) {
    const lifecycle = profileLifecycle(this, id);
    const starting = lifecycle?.operation === 'start' ? lifecycle.pending : this.starting.has(id);
    const pendingStop = this.stopping.has(id);
    const item = this.running.get(id);
    if (!item) return { id, running: false, starting, stopping: pendingStop, ...(lifecycle ? { lifecycle } : {}) };
    if (item.cleanedUp || item.stopping) {
      return {
        id,
        running: false,
        stopping: true,
        pid: item.pid,
        port: item.port,
        browser: item.browser?.name,
        executable: item.browser?.path,
        profileDirectory: item.root,
        ...(lifecycle ? { lifecycle } : {}),
      };
    }
    const capabilities = item.engine === 'firefox'
      ? {
        engine: 'firefox',
        cdp: false,
        // Defaults stay false until the BiDi initialization verifies delivery.
        fingerprintDelivery: false,
        fingerprintVerification: false,
        runtimeInjection: false,
        extensionHotLoad: false,
        zoomReconcile: false,
        ...(item.capabilities || {}),
      }
      : null;
    return {
      id, running: !starting, starting, stopping: false, ...(lifecycle ? { lifecycle } : {}), pid: item.pid, port: item.port,
      ...(!starting ? { launchStatus: profileLaunchStatus(this, id, item) } : {}),
      engine: item.engine || 'chromium',
      browser: item.browser.name, executable: item.browser.path,
      profileDirectory: item.root,
      extensionCount: item.extensions.length,
      loadedExtensions: item.loadedExtensions || [],
      cdpError: item.cdpError || null,
      verificationBlocked: Boolean(item.verificationBlocked),
      fingerprintVerificationError: item.fingerprintVerificationError || null,
      ...(item.fingerprintWarnings?.length ? { fingerprintWarnings: [...item.fingerprintWarnings] } : {}),
      ...(capabilities ? { capabilities } : {}),
      fingerprint: item.fingerprint ? {
        platform: item.fingerprint.platform,
        hardwareConcurrency: item.fingerprint.hardwareConcurrency,
        deviceMemory: item.fingerprint.deviceMemory,
        canvas: item.fingerprint.canvas?.mode,
        webgl: item.fingerprint.webgl?.mode,
        webrtc: item.fingerprint.webrtc,
        delivery: (item.engine === 'firefox' ? item.capabilities?.fingerprintDelivery : item.fingerprintVerified)
          ? 'verified-document' : 'intent-only',
      } : null,
    };
  }

  stopRunningItem(safe, item) {
    if (!item) return Promise.resolve({ id: safe, running: false, alreadyStopped: true });
    const pending = this.stopping.get(safe);
    if (pending?.lifecycleSettled && this.stopping.get(safe) === pending) this.stopping.delete(safe);
    const activePending = this.stopping.get(safe);
    if (activePending && (!activePending.lifecycleItem || activePending.lifecycleItem === item)) return activePending;
    if (activePending) {
      return activePending.catch(() => {}).then(() => {
        if (this.running.get(safe) !== item) return { id: safe, running: false, alreadyStopped: true };
        return this.stopRunningItem(safe, item);
      });
    }
    if (item.cleanupPromise?.lifecycleSettled) item.cleanupPromise = null;
    if (item.cleanupPromise) {
      const cleanupPromise = item.cleanupPromise;
      cleanupPromise.lifecycleItem = item;
      cleanupPromise.lifecycleGeneration = item.lifecycleGeneration;
      this.stopping.set(safe, cleanupPromise);
      beginProfileStop(this, safe, item);
      observeProfileStop(this, safe, cleanupPromise, item);
      return cleanupPromise;
    }

    const task = this._stop(safe, item);
    task.lifecycleItem = item;
    task.lifecycleGeneration = item.lifecycleGeneration;
    task.lifecycleSettled = false;
    task.then(
      () => { task.lifecycleSettled = true; },
      () => { task.lifecycleSettled = true; },
    );
    this.stopping.set(safe, task);
    beginProfileStop(this, safe, item);
    observeProfileStop(this, safe, task, item);
    return task;
  }

  async restart(id) {
    const safe = assertProfileId(id);
    if (this.shuttingDown || this.stopAllInProgress) throw startCancelledError(safe);
    assertProfileNotMaintained(this, safe);
    this.restarting ||= new Map();
    const pending = this.restarting.get(safe);
    if (pending && !pending.abortController.signal.aborted) return pending.task;
    const abortController = new AbortController();
    const { signal } = abortController;
    const restart = { abortController, task: null };
    // Register the intent before stop can publish progress or a second
    // request can interleave with the close and reopen.
    restart.task = Promise.resolve().then(async () => {
      signal.throwIfAborted();
      const closed = await this.stop(safe, restart);
      signal.throwIfAborted();
      if (closed?.running || closed?.cleanupBlocked) {
        throw Object.assign(new Error('窗口关闭尚未确认，请稍后重试'), { code: 'BROWSER_EXIT_UNCONFIRMED' });
      }
      // Closing may save browser data and advance the profile revision.
      return this.start(this.profileForEdit(safe).profile);
    }).finally(() => {
      if (this.restarting.get(safe) === restart) this.restarting.delete(safe);
    });
    this.restarting.set(safe, restart);
    return restart.task;
  }

  async stop(id, restartOwner) {
    const safe = assertProfileId(id);
    const restart = this.restarting?.get(safe);
    if (restart && restart !== restartOwner) restart.abortController.abort(startCancelledError(safe));
    this.resetFingerprintVerificationFailures(safe);
    const pendingStop = this.stopping.get(safe);
    if (pendingStop?.lifecycleSettled && this.stopping.get(safe) === pendingStop) this.stopping.delete(safe);
    const pendingStart = this.starting.get(safe);
    if (!pendingStart && this.stopping.has(safe)) return this.stopping.get(safe);
    // A second stop can cancel a replacement already queued behind the first.
    const requestedGeneration = pendingStart?.lifecycleGeneration;
    if (pendingStart) {
      this.requestLifecycleStop(safe, requestedGeneration);
      await pendingStart.catch(() => {});
    }

    const afterStartStop = this.stopping.get(safe);
    if (afterStartStop) {
      try {
        return await afterStartStop;
      } finally {
        this.clearLifecycleStopRequest(safe, requestedGeneration);
      }
    }
    const item = this.running.get(safe);
    if (!item) {
      this.clearLifecycleStopRequest(safe, requestedGeneration);
      return { id: safe, running: false, alreadyStopped: true };
    }

    try {
      return await this.stopRunningItem(safe, item);
    } finally {
      this.clearLifecycleStopRequest(safe, requestedGeneration);
    }
  }

  async _stop(safe, item) {
    item.expectedExit = true;
    item.stopping = true;
    this.clearRunningWatch(item);
    const profile = this.profiles.get(safe) || item.profile || {};
    item.stopSessionCapture = captureDeferredSessionUrls(item);
    const [cookieExported] = await Promise.all([
      this.saveClosingCookies(safe, item), item.stopSessionCapture,
    ]);
    item.workerFingerprintConnection?.close();
    item.workerFingerprintConnection = null;
    const connection = item.engine === 'firefox' ? item.bidiConnection : item.cdpConnection;
    const method = item.engine === 'firefox' ? 'browser.close' : 'Browser.close';
    const graceful = await this.waitForBrowserExitAfterClose(item.child, connection, method, 6500);
    const cleanupResult = await this.cleanupRunningItem(safe, item, {
      reason: 'stop',
      expected: true,
      kill: !graceful,
      waitForExit: true,
      exitTimeout: 6500,
      emitProfileClosed: false,
    });
    if (profile.advanced?.cloudBackup) {
      item.profileClosedEmitted = true;
      this.emit({
        type: 'profile-closed',
        id: safe,
        cloudBackup: true,
        cookieExported,
        profile: this.profiles.get(safe) || profile,
        lifecycleGeneration: item.lifecycleGeneration,
        reason: 'stop',
      });
    }
    return { ...cleanupResult, id: safe, running: false, graceful, cookieExported };
  }

  async stopAll() {
    if (this.stopAllPromise) return this.stopAllPromise;
    this.stopAllInProgress = true;
    for (const [id, restart] of this.restarting || []) restart.abortController.abort(startCancelledError(id));
    const task = this._stopAll();
    this.stopAllPromise = task;
    try {
      return await task;
    } finally {
      if (this.stopAllPromise === task) this.stopAllPromise = null;
      this.stopAllInProgress = false;
    }
  }

  async _stopAll() {
    // Drain until the lifecycle maps reach a fixed point. A one-shot snapshot can
    // miss a restart that was queued while another environment was stopping.
    // Each environment also has its own deadline, so a stuck startup or WMI/CDP
    // operation cannot prevent unrelated environments and the start-page server
    // from being closed during application shutdown.
    // Whole-operation budget: 8 passes × the per-item timeout could otherwise
    // block shutdown for minutes. Once the budget is spent (or a full pass made
    // no progress), the loop breaks and the remaining ids are reported — the
    // OS/user-initiated force kill path takes over from there.
    const STOP_ALL_BUDGET_MS = 30_000;
    const startedAt = Date.now();
    const failed = [];
    const itemTimeout = Math.max(50, Number(this.stopAllItemTimeoutMs) || STOP_ALL_ITEM_TIMEOUT_MS);
    for (let pass = 0; pass < 8; pass += 1) {
      const ids = [...new Set([...this.running.keys(), ...this.starting.keys(), ...this.stopping.keys()])];
      if (!ids.length) break;
      const results = await Promise.allSettled(ids.map((id) => lifecycleTimeout(
        this.stop(id),
        itemTimeout,
        `Timed out stopping browser environment ${id}`,
      )));
      for (let index = 0; index < results.length; index += 1) {
        const result = results[index];
        if (result.status === 'rejected') failed.push(`${ids[index]}: ${String(result.reason?.message || result.reason)}`);
      }
      const remaining = [...new Set([...this.running.keys(), ...this.starting.keys(), ...this.stopping.keys()])];
      if (!remaining.length) break;
      if (Date.now() - startedAt > STOP_ALL_BUDGET_MS) break;
    }
    const remaining = [...new Set([...this.running.keys(), ...this.starting.keys(), ...this.stopping.keys()])];
    if (remaining.length) failed.push(`lifecycle resources remain: ${remaining.join(', ')}`);
    if (this.startPageServer?.server) {
      try {
        await lifecycleTimeout(this.startPageServer.stop(), 4000, 'Timed out stopping start page server');
      } catch (error) {
        failed.push(`start page server: ${error.message || error}`);
      }
    }
    if (failed.length) this.emit({ type: 'sync-error', action: 'stop-all', message: `部分环境停止失败：${[...new Set(failed)].join('; ')}` });
    return { stopped: remaining.length === 0, remaining, errors: [...new Set(failed)] };
  }

  on(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  // 'status' events are emitted exactly at the points where the public view
  // (running/port/network/...) can change, so they double as the invalidation
  // signal for the status() snapshot cache. This one hook covers start/stop,
  // proxy checks, fingerprint-verification outcomes — anything that reports
  // itself as a status change.
  emit(value) {
    if (!recordProfileLifecycle(this, value)) return;
    const launchWarning = recordProfileLaunchWarning(this, value);
    if (launchWarning === false) return;
    const ready = value?.type === 'profile-start-progress' && value.phase === 'ready';
    if (launchWarning || value?.type === 'status' || /^(profile-start|profile-stop|profile-sync)-progress$/.test(value?.type || '')) {
      this.invalidateStatusCache(value.id);
      if (value.id) value = { ...value, lifecycle: profileLifecycle(this, value.id) };
    }
    if ((ready || launchWarning) && value.id && this.running.has(value.id)) {
      const runtime = this.publicRunning(value.id);
      if (runtime.running && runtime.launchStatus) value = { ...value, running: true, launchStatus: runtime.launchStatus };
    }
    // Listener isolation: a destroyed-window listener (or any single faulty
    // consumer) must not break the fan-out — the remaining listeners still
    // need the event, and cleanup paths depend on emit completing.
    for (const listener of this.listeners) {
      try {
        listener(value);
      } catch (error) {
        console.error('[BrowserEngine] listener dispatch failed:', error?.message || error);
      }
    }
  }
  runningWithCdp(ids) {
    return ids.map((id) => ({ id, item: this.running.get(id) }))
      .filter((entry) => entry.item?.port && !entry.item.cleanedUp && !entry.item.stopping);
  }

}

// Contributions retain the public engine API, but duplicates can no longer
// silently replace another domain's methods. Ownership is available for diagnostics.
const { installEngineModules } = require('./engine/compose');
Object.defineProperty(BrowserEngine, 'methodOwners', {
  value: installEngineModules(BrowserEngine.prototype, [
    ['runtime-settings', require('./engine/runtime-settings')],
    ['start-page', require('./engine/start-page')],
    ['init', require('./engine/init')],
    ['kernel-api', require('./engine/kernel-api'), { enumerable: false }],
    ['proxy-library', require('./engine/proxy-library'), { enumerable: false }],
    ['profile-proxy', require('./engine/profile-proxy')],
    ['start', require('./engine/start')],
    ['start-firefox', require('./engine/start-firefox')],
    ['fingerprint-injection', require('./engine/fingerprint-injection')],
    ['lifecycle-cleanup', require('./engine/lifecycle-cleanup')],
    ['profile-store-api', require('./engine/profile-store-api')],
    ['extensions-api', require('./engine/extensions-api')],
    ['persistence', require('./engine/persistence')],
    ['session-api', require('./engine/session-api')],
    ['status-api', require('./engine/status-api')],
  ]),
});

module.exports = {
  BrowserEngine,
  sanitizeInjectionScript,
  appendDiagnosticOutput,
  formatBrowserStartupError,
  writeBrowserStartupDiagnostic,
  systemBrowserCandidatesForPlatform,
  isValidIanaTimezone,
  extractTimezoneFromArgs,
  RequestHeaderRewriter,
  evaluateFingerprintDelivery,
  backgroundNetworkFlagsForProfile,
};
