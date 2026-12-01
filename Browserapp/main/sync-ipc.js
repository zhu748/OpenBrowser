'use strict';

const { setTimeout: sleep } = require('node:timers/promises');
const cdp = require('../cdp');
const { sanitizeIds } = require('../automation/isolation');

function createSyncActions({ engine, tile, syncTabs, browser = cdp }) {
  async function windowAction(payload) {
    const ids = sanitizeIds(payload.ids);
    const action = String(payload.action);
    if (action === 'matrix') return tile(ids, false, payload.options || {});
    if (action === 'tile') return tile(ids, false);
    if (action === 'cascade') return tile(ids, true);
    if (!['minimized', 'normal', 'maximized', 'fullscreen'].includes(action)) throw new Error('Unknown window action');
    const entries = engine.runningWithCdp(ids);
    const transitions = await Promise.all(entries.map(({ item }) => browser.setWindowState(item.port, action, action === 'fullscreen'
      ? { verify: true, fallbackState: 'maximized' }
      : {})));
    return { success: true, count: entries.length, degraded: transitions.filter((value) => value?.degraded).length };
  }
  async function textAssignments({ ids, resolveText, allowClear = false, clearAction = '', delayMin, delayMax }) {
    const entries = new Map(engine.runningWithCdp(ids).map((entry) => [entry.id, entry]));
    const min = Math.max(0, Math.min(5, Number(delayMin) || 0));
    const max = Math.max(min, Math.min(5, Number(delayMax) || min));
    const profiles = [];
    const failures = [];
    // Let delays overlap across windows.
    const outcomes = await Promise.all(ids.map(async (id) => {
      const entry = entries.get(id);
      if (!entry) return { id, failure: 'Environment is not running or has no CDP session' };
      try {
        if (allowClear && clearAction === 'clear') {
          const { targetId } = await browser.clearFocused(entry.item.port);
          return { id, profile: { id, targetId, textLength: 0 } };
        }
        const text = resolveText(id);
        const delay = min + Math.random() * (max - min);
        if (delay) await sleep(delay * 1000);
        const { targetId } = await browser.insertText(entry.item.port, text);
        return { id, profile: { id, targetId, textLength: text.length } };
      } catch (error) { return { id, failure: error.message }; }
    }));
    for (const outcome of outcomes) {
      if (outcome.profile) profiles.push(outcome.profile);
      else failures.push({ id: outcome.id, message: outcome.failure });
    }
    return { success: failures.length === 0 && profiles.length === ids.length, profiles, failures };
  }
  async function tabAction(payload) {
    const ids = sanitizeIds(payload.ids);
    const action = String(payload.action);
    if (action === 'sync') return syncTabs(ids);
    if (action === 'list') return engine.sessions();
    const entries = engine.runningWithCdp(ids);
    const value = payload.payload || {};
    const isBlankTab = (url) => /^(about:blank|chrome:\/\/(newtab|new-tab-page)\/?)/i.test(String(url || ''));
    const failures = [];
    await Promise.all(entries.map(async ({ item }) => {
      try {
        if (action === 'new') await browser.newTab(item.port, String(value.url || 'about:blank'));
        else if (action === 'navigate') {
          const current = await browser.activeTab(item.port);
          if (current) await browser.call(current.webSocketDebuggerUrl, 'Page.navigate', { url: String(value.url || 'about:blank') });
          else await browser.newTab(item.port, String(value.url || 'about:blank'));
        }
        else if (action === 'reload') await browser.reload(item.port);
        else if (action === 'close') { const tab = await browser.activeTab(item.port); if (tab) await browser.closeTab(item.port, tab.id); }
        else if (action === 'closeOthers') {
          const current = await browser.activeTab(item.port);
          for (const tab of await browser.tabs(item.port)) {
            if (current && tab.id === current.id) continue;
            await browser.closeTab(item.port, tab.id);
          }
        }
        else if (action === 'closeBlank') {
          for (const tab of await browser.tabs(item.port)) {
            if (!isBlankTab(tab.url)) continue;
            await browser.closeTab(item.port, tab.id);
          }
        }
        else throw new Error('Unknown tab action');
      } catch (error) {
        failures.push({ id: item.id, message: String(error?.message || error) });
      }
    }));
    if (failures.length) {
      const error = new Error(`部分环境标签页操作失败（${failures.length}/${entries.length}）：${failures.map((failure) => failure.message).join('; ')}`);
      error.failures = failures;
      throw error;
    }
    return { success: true, count: entries.length };
  }

  return { windowAction, tabAction, textAssignments };
}

function registerSyncIpc({ registerTrustedIpc, engine, liveSync, syncSession, actions }) {
  registerTrustedIpc('sync:sessions', () => engine.sessions());
  registerTrustedIpc('sync:selection', (_event, ids) => syncSession.setSelection(ids));
  registerTrustedIpc('sync:settings:get', () => liveSync.getSettings());
  registerTrustedIpc('sync:settings:set', (_event, value) => liveSync.updateSettings(value));
  registerTrustedIpc('sync:start', (_event, ids) => syncSession.start(ids));
  registerTrustedIpc('sync:stop', () => syncSession.stop());
  registerTrustedIpc('sync:restart', () => syncSession.restart());
  registerTrustedIpc('sync:window', (_event, payload) => actions.windowAction(payload));
  registerTrustedIpc('sync:text', async (_event, payload) => {
    const ids = sanitizeIds(payload.ids); const action = String(payload.action); const text = String(payload.text || '').slice(0, 100000);
    return actions.textAssignments({ ids, resolveText: () => text, allowClear: true, clearAction: action, delayMin: payload.delayMin, delayMax: payload.delayMax });
  });
  registerTrustedIpc('sync:text-batch', async (_event, payload) => {
    const ids = sanitizeIds(payload.ids);
    const texts = Array.isArray(payload.texts) ? payload.texts.map((value) => String(value || '').slice(0, 100000)) : [];
    if (!ids.length || texts.length !== ids.length) throw new Error('Text assignments must match the selected environments');
    const assignments = new Map(ids.map((id, index) => [id, texts[index]]));
    return actions.textAssignments({ ids, resolveText: (id) => assignments.get(id) || '', delayMin: payload.delayMin, delayMax: payload.delayMax });
  });
  registerTrustedIpc('sync:tabs', (_event, payload) => actions.tabAction(payload));
}

module.exports = { createSyncActions, registerSyncIpc };
