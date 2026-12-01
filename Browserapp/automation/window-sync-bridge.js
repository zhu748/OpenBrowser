'use strict';

function settingsForOperateList(list) {
  const set = new Set(Array.isArray(list) ? list.map(String) : String(list).split(',').map(value => value.trim()).filter(Boolean));
  return {
    keyboard: set.has('keyboard') || set.has('key'),
    click: set.has('click'),
    scroll: set.has('scroll'),
    track: set.has('track') || set.has('move'),
  };
}

/**
 * Control surface that exposes OpenBrowser live-sync (window sync).
 * Does not reimplement CDP fan-out; delegates to existing LiveSyncController.
 */
class WindowSyncBridge {
  constructor({
    beginSync,
    endSync,
    restartSync,
    getSyncState,
    tile,
    getSettings,
    updateSettings,
  }) {
    this.beginSync = beginSync;
    this.endSync = endSync;
    this.restartSync = restartSync;
    this.getSyncState = getSyncState;
    this.tile = tile;
    this.getSettings = getSettings;
    this.updateSettings = updateSettings;
  }

  status() {
    // Same tolerance as the rest of this surface: an unwired getter must not
    // take down the health endpoint with it.
    const state = (this.getSyncState ? this.getSyncState() : null) || {};
    const settings = this.getSettings ? this.getSettings() : {};
    const operate = Array.isArray(settings.operate)
      ? settings.operate
      : Object.entries(settings)
        .filter(([key, value]) => ['keyboard', 'click', 'scroll', 'track', 'move'].includes(key) && value !== false)
        .map(([key]) => (key === 'track' ? 'move' : key));
    return {
      active: Boolean(state.active),
      master: state.master || null,
      selected: state.selected || [],
      settings,
      platform: process.platform,
      capabilities: settings.capabilities || null,
      // Compatibility aliases for Local API clients
      startSync: Boolean(state.active),
      syncOperateList: operate.includes('move') || operate.includes('track')
        ? [...new Set(operate.map((k) => (k === 'track' ? 'move' : k)))]
        : operate,
    };
  }

  async start(profileIds = [], options = {}) {
    const ids = Array.isArray(profileIds) ? profileIds.map(String) : [];
    const settings = options.operate ? { ...settingsForOperateList(options.operate), ...options.settings } : options.settings;
    return this.beginSync(ids.length ? ids : undefined, { tile: options.tile, cascade: options.cascade, settings });
  }

  stop() {
    return this.endSync();
  }

  async restart() {
    return this.restartSync();
  }

  async arrange(profileIds = [], mode = 'tile') {
    const ids = Array.isArray(profileIds) ? profileIds.map(String) : [];
    if (!ids.length) throw new Error('handles required');
    if (mode === 'cascade') return this.tile(ids, true);
    return this.tile(ids, false);
  }

}

module.exports = { WindowSyncBridge };
