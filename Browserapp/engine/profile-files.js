'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const { enforceDataRetentionFirefox, removeBrowserFiles } = require('../automation/browser-data');
const { extensionIdFromPublicKey } = require('../automation/crx-reader');
const { extensionIdFromPath } = require('../automation/extension-identity');
const { allowGoogleLogin } = require('../automation/profile-defaults');
const { applyLanguagePreferences, applyDoNotTrackPreference, verifyLanguagePreferences, syncProfileLocalState } = require('../automation/profile-file-consistency');
const { chromiumPreferencesPath, readChromiumLaunchPreferences, reportPreferencesReadError, setDefaultSearchEngine } = require('./launch-preferences');
const { removeSingletonFiles } = require('./browser-candidates');
const { writeRawAtomically } = require('./state-storage');
const { preserveLegacySession } = require('./startup-session');

const CHROMIUM_SESSION_FILES = ['Sessions', 'Current Session', 'Current Tabs', 'Last Session', 'Last Tabs']
  .map(name => path.join('Default', name));
const CHROMIUM_RETENTION = [
  ['saveCookies', ['Network/Cookies', 'Network/Cookies-journal', 'Cookies', 'Cookies-journal']],
  ['savePasswords', ['Login Data', 'Login Data-journal', 'Login Data For Account', 'Login Data For Account-journal']],
  ['saveBookmarks', ['Bookmarks', 'Bookmarks.bak']],
  ['saveLocalStorage', ['Local Storage']],
  ['saveIndexedDB', ['IndexedDB']],
  ['saveHistory', ['History', 'History-journal', 'History-wal', 'History-shm', 'Visited Links', 'Top Sites', 'Top Sites-journal']],
];

function setCleanExit(prefs) {
  prefs.profile ||= {};
  prefs.profile.exit_type = 'Normal';
  prefs.profile.exited_cleanly = true;
}

function loadPreferencesForUpdate(engine, root, id) {
  return readChromiumLaunchPreferences(root).catch((error) => {
    reportPreferencesReadError(engine, id, error);
    throw error;
  });
}

module.exports = {
  async resetTabs(root) {
    await removeBrowserFiles(root, CHROMIUM_SESSION_FILES);
  },

  async enforceDataRetention(root, profile, engine = 'chromium') {
    if (engine === 'firefox') return enforceDataRetentionFirefox(root, profile);
    const advanced = profile?.advanced || {};
    const targets = CHROMIUM_RETENTION
      .filter(([preference]) => advanced[preference] === false)
      .flatMap(([, files]) => files);
    await removeBrowserFiles(root, targets.map(name => path.join('Default', name)));
  },

  async applyProfilePreferences(root, profile, existing) {
    const prefs = existing ?? await loadPreferencesForUpdate(this, root, profile.id);
    // Reset zoom in this same read/modify/write. An earlier independent
    // reset could already have replaced the file when the main read fails.
    if (prefs.partition && typeof prefs.partition === 'object') prefs.partition.per_host_zoom_levels = {};
    if (prefs.browser && typeof prefs.browser === 'object' && 'default_zoom_level' in prefs.browser) prefs.browser.default_zoom_level = 0;
    // Native extension identity follows Chromium's manifest key/path rules.
    // Save pins before process launch so Chrome does not overwrite live prefs.
    prefs.extensions ||= {};
    const pinned = new Set(Array.isArray(prefs.extensions.pinned_extensions) ? prefs.extensions.pinned_extensions : []);
    for (const id of this.assignments.get(profile.id) || []) {
      const extension = this.extensions.get(id);
      if (!extension || !['pin', 'unpin'].includes(extension.fixedPlugin)) continue;
      // Warn about missing or corrupt extensions and continue preparing the profile.
      try {
        const manifest = JSON.parse(await fsp.readFile(path.join(extension.path, 'manifest.json'), 'utf8'));
        const runtimeId = manifest.key
          ? extensionIdFromPublicKey(Buffer.from(manifest.key, 'base64'))
          : extensionIdFromPath(extension.path);
        if (extension.fixedPlugin === 'pin') pinned.add(runtimeId); else pinned.delete(runtimeId);
      } catch (error) {
        this.emit({ type: 'extension-error', id, code: 'manifest-unreadable', message: `扩展 ${extension.name || id} 无法读取，已跳过置顶设置：${error.message}` });
      }
    }
    prefs.extensions.pinned_extensions = [...pinned];
    setCleanExit(prefs);
    prefs.profile.default_content_setting_values ||= {};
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
    setDefaultSearchEngine(prefs, profile.privacy.searchEngine);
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
  },

  /** Prepare disjoint profile paths in parallel under the startup lock. */
  async prepareProfileFilesForStart(root, profile, restoreSession) {
    // Under the launch lock, validate the primary before clearing tabs, cache
    // or other retained data. An unreadable profile must be safe to retry.
    const prefs = await loadPreferencesForUpdate(this, root, profile.id);
    await removeSingletonFiles(root, { attempts: 6, delayMs: 40 });
    // The startup pipeline owns the application lock. Stale-lock recovery is
    // exclusively an acquisition concern, not part of profile-file preparation.
    const jobs = [
      () => this.applyProfilePreferences(root, profile, prefs),
      () => this.enforceDataRetention(root, profile),
      async () => {
        try {
          await syncProfileLocalState(root, profile);
        } catch (error) {
          this.emit?.({
            type: 'profile-file-sync-error', id: profile.id, key: 'local_state',
            code: error.code || 'PROFILE_LOCAL_STATE_MISMATCH', message: error.message, issues: error.issues,
          });
          throw error;
        }
      },
      async () => {
        // Preserve the saved tabs before clearing Chromium's native restore path.
        if (restoreSession) await preserveLegacySession(root, 'chromium');
        await this.resetTabs(root);
      },
    ];
    if (profile.advanced.clearCacheOnStart) jobs.push(() => this.clearProfileCache(root));
    // Keep ownership until every file job settles, including synchronous failures in a job.
    const results = await Promise.allSettled(jobs.map(async job => job()));
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
  },

  async markProfileCleanExit(root) {
    // Cleanup can continue if Preferences did not exist or cannot be written.
    try {
      const prefs = await readChromiumLaunchPreferences(root, { allowMissing: false });
      setCleanExit(prefs);
      await writeRawAtomically(await chromiumPreferencesPath(root), JSON.stringify(prefs), 0o600);
    } catch {
      return;
    }
    try {
      const persisted = await readChromiumLaunchPreferences(root, { allowMissing: false });
      if (persisted.profile?.exit_type !== 'Normal' || persisted.profile?.exited_cleanly !== true) {
        throw new Error('clean-exit 标记写入后回读不一致');
      }
    } catch (error) {
      console.error('[BrowserEngine] clean-exit 标记回读校验失败:', error.message);
      throw error;
    }
  },
};
