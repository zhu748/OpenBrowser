'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');
const cdp = require('../cdp');
const { sanitizeIds } = require('../automation/isolation');
const { minHeightFor, planGridFor, planMatrix } = require('../automation/window-arrangement');
const { computeCascadeBounds } = require('../automation/protocol/window-sync-protocol');
const { applyWindowLayout } = require('../automation/sync/window-layout');
const {
  BLOCKED_INTERNAL_SCHEMES, BLOCKED_INTERNAL_HOSTS, ALLOWED_INTERNAL_HOSTS, ALLOWED_INTERNAL_PAGES,
  isNavigableInternalUrl, isDangerousOrBlockedInternalUrl, createTabUrlPolicy,
} = require('../automation/protocol/internal-pages');

const MAX_SYNC_TABS = 20;

function clampBoundsToWorkArea(bounds, work) {
  const left = Math.round(Number(bounds.left) || 0);
  const top = Math.round(Number(bounds.top) || 0);
  const width = Math.max(320, Math.min(Math.round(Number(bounds.width) || 800), work.width));
  const height = Math.max(240, Math.min(Math.round(Number(bounds.height) || 600), work.height));
  const maxX = work.x + Math.max(0, work.width - width);
  const maxY = work.y + Math.max(0, work.height - height);
  return { left: Math.max(work.x, Math.min(maxX, left)), top: Math.max(work.y, Math.min(maxY, top)), width, height };
}

function isEnvironmentStartUrl(engine, value) {
  const s = String(value || '');
  // Session-exact judgement first: the start-page server matches its own port
  // and its registered sessions (mixin fallback covers the boot window).
  // The previous loose `openbrowser-start|openbrowser-native` substring rule
  // let any third-party URL containing those words be treated as an internal
  // start page (reload/mirror-sync hazard); the substring match now only
  // recognises the exact file name we generate for the file:// fallback.
  if (Boolean(engine?.isStartPageUrl?.(s))) return true;
  return /^file:\/\/\//i.test(s) && /openbrowser-start\.html$/i.test(s);
}

function environmentStartUrl(engine, entry) {
  // Prefer live start URL from running session (http://127.0.0.1:PORT/?id=...)
  if (entry?.item?.startUrl) return entry.item.startUrl;
  const runningUrl = entry?.id && engine?.running?.get?.(entry.id)?.startUrl;
  if (runningUrl) return runningUrl;
  try {
    const profile = entry?.item?.profile || engine?.profiles?.get?.(entry?.id);
    if (profile && engine?.startPageServer) {
      return engine.startPageServer.buildUrl(profile);
    }
  } catch (_) {}
  const root = entry?.item?.root || entry?.root;
  if (!root) return null;
  // pathToFileURL percent-encodes spaces / CJK so Windows profiles under "C:\Users\Foo Bar\..." work.
  return pathToFileURL(path.join(root, 'openbrowser-start.html')).href;
}

function planDesktopLayout(entries, work, platform, cascade, matrix) {
  const size = { totalWindows: entries.length, workArea: work,
    minWidth: 320, minHeight: Math.max(240, minHeightFor(platform)) };
  if (matrix) {
    const { rows, cols, gap } = matrix;
    return { bounds: planMatrix({ ...size, rows, cols, gap }), overcrowded: false };
  }
  if (cascade) {
    const width = Math.max(760, work.width - 220);
    const height = Math.max(560, work.height - 180);
    const layout = computeCascadeBounds(entries.map(entry => entry.id), {
      left: work.x, top: work.y, width, height, vs: 38,
      workWidth: work.width, workHeight: work.height,
    });
    return { bounds: layout.map(({ bounds }) => clampBoundsToWorkArea(bounds, work)) };
  }

  const { rows, cols, overcrowded } = planGridFor(size);
  const baseWidth = Math.floor(work.width / cols);
  const baseHeight = Math.floor(work.height / rows);
  const bounds = entries.map((_, index) => {
    const column = index % cols;
    const row = Math.floor(index / cols);
    return clampBoundsToWorkArea({
      left: work.x + column * baseWidth,
      top: work.y + row * baseHeight,
      width: column === cols - 1 ? work.width - column * baseWidth : baseWidth,
      height: row === rows - 1 ? work.height - row * baseHeight : baseHeight,
    }, work);
  });
  return { bounds, overcrowded };
}

function createBrowserSyncActions({ getEngine, getController = () => null, pickWorkArea, browser = cdp, platform = process.platform }) {
  const { canMirrorTabUrl, canDomLiveSyncTabUrl } = createTabUrlPolicy({
    isEnvironmentStartUrl: url => isEnvironmentStartUrl(getEngine(), url),
  });

  async function tile(ids, cascade = false, matrix = null) {
    const entries = getEngine().runningWithCdp(sanitizeIds(ids));
    if (!entries.length) throw new Error('No selected browser has a CDP session');
    const workArea = pickWorkArea();
    const { bounds, overcrowded } = planDesktopLayout(entries, workArea, platform, cascade, matrix);
    const controller = getController();
    if (controller) controller.lastWindowSync = Date.now();
    const outcomes = await applyWindowLayout(entries, bounds, {
      controller, browser, reason: cascade ? 'manual-cascade' : 'manual-tile',
    });
    const failure = outcomes.find(outcome => outcome.status === 'rejected');
    if (failure) throw failure.reason;
    return {
      success: true, count: entries.length, mode: matrix ? 'matrix' : cascade ? 'cascade' : 'tile',
      platform, workArea, overcrowded: cascade ? undefined : overcrowded,
    };
  }

  async function syncTabsFromMaster(ids) {
    const engine = getEngine();
    const entries = engine.runningWithCdp(sanitizeIds(ids));
    if (entries.length < 2) throw new Error('Select at least two running browser environments');
    const masterEntry = entries[0];
    const slaveEntries = entries.slice(1);

    // Filter master tabs: mirror normal web pages and navigable internal pages,
    // excluding dangerous or malformed URLs. Cap at MAX_SYNC_TABS.
    const urls = [];
    for (const tab of await browser.tabs(masterEntry.item.port)) {
      const url = tab?.url;
      if (url && canMirrorTabUrl(url)) urls.push(url);
      if (urls.length === MAX_SYNC_TABS) break;
    }

    // Mirror windows concurrently and keep each window's tab order sequential.
    const slaveSummaries = await Promise.all(slaveEntries.map(async (slave) => {
      const summary = { id: slave.id, mirrored: 0, failed: 0, errors: [] };
      try {
        const existing = (await browser.tabs(slave.item.port)).filter((tab) => canMirrorTabUrl(tab?.url));
        for (let index = 0; index < urls.length; index += 1) {
          const sourceUrl = urls[index];
          const targetUrl = isEnvironmentStartUrl(engine, sourceUrl) ? (environmentStartUrl(engine, slave) || sourceUrl) : sourceUrl;
          try {
            if (existing[index]) {
              await browser.call(existing[index].webSocketDebuggerUrl, 'Page.navigate', { url: targetUrl })
                .catch(() => browser.navigate(slave.item.port, targetUrl));
            } else {
              await browser.newTab(slave.item.port, targetUrl);
            }
            summary.mirrored += 1;
          } catch (tabError) {
            // Failure isolation: failure on an internal or invalid tab navigation
            // must not block synchronization for subsequent normal pages.
            summary.failed += 1;
            summary.errors.push({ url: targetUrl, error: String(tabError?.message || tabError) });
          }
        }
      } catch (slaveError) {
        summary.errors.push({ url: null, error: String(slaveError?.message || slaveError) });
      }
      return summary;
    }));

    const liveSyncEligibleUrls = urls.filter(canDomLiveSyncTabUrl);
    const internalMirrorCount = urls.filter(isNavigableInternalUrl).length;

    return {
      success: true,
      master: masterEntry.id,
      slaves: slaveEntries.length,
      tabCount: urls.length,
      mirroredUrls: urls,
      liveSyncEligibleCount: liveSyncEligibleUrls.length,
      internalMirrorCount,
      mirrorOnlyCount: internalMirrorCount,
      slaveSummaries,
    };
  }

  return { tile, syncTabsFromMaster, canMirrorTabUrl, canDomLiveSyncTabUrl };
}

module.exports = {
  createBrowserSyncActions,
  BLOCKED_INTERNAL_SCHEMES, BLOCKED_INTERNAL_HOSTS, ALLOWED_INTERNAL_HOSTS, ALLOWED_INTERNAL_PAGES,
  isNavigableInternalUrl, isDangerousOrBlockedInternalUrl, MAX_SYNC_TABS,
};
