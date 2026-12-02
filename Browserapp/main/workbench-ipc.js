'use strict';

const { existsSync } = require('node:fs');
const { captureIpcResult } = require('../shared/ipc-result');
const { trackIpcRequests } = require('./ipc-requests');

function registerWorkbenchRequest({ registerTrustedIpc, ready, dialogs, workspaces, getSync, getLocalService, isQuitting = () => false }) {
  const requests = trackIpcRequests(isQuitting);
  function dispatch(event, method, payload) {
    if (typeof method === 'string') {
      if (method.startsWith('ui:dialog:')) return dialogs.request(method, payload, event.sender);
      if (method.startsWith('ui:workspace:')) return workspaces.request(method, payload, event.sender);
      if (method.startsWith('sync:')) return getSync().request(method, payload);
    }
    return getLocalService().request(method, payload);
  }
  registerTrustedIpc('rebuild:request', (event, method, payload) => captureIpcResult(async () => {
    await ready;
    return requests.run(() => dispatch(event, method, payload));
  }));
  return requests.drain;
}

function registerStartupIpc({ registerTrustedIpc, ready, app, getEngine, getAutomation, settingsStore, defaultProfileDataRoot, syncSession }) {
  registerTrustedIpc('system:info', async (_event, options) => {
    await ready;
    const engine = getEngine();
    const workbenchInfo = { appVersion: app.getVersion(), profileStartupFailures: engine?.profileStartupFailures || 0 };
    if (options?.workbenchStartup === true) return workbenchInfo;
    return {
      ...workbenchInfo,
      chrome: process.versions.chrome,
      browsers: engine?.candidates?.() ?? [],
      profileRoot: engine?.getProfileDataRoot?.() ?? '',
      defaultProfileRoot: defaultProfileDataRoot,
      localApi: getAutomation()?.info || null,
      startPage: engine?.startPageServer?.info?.() || null,
      kernel: engine?.kernelStatus?.() ?? { installed: false },
      kernelSelection: engine?.browserSelection?.() ?? [],
      systemBrowsers: engine?.systemBrowserCandidates?.().filter(item => existsSync(item.path)) ?? [],
      preferIndependentKernel: engine?.preferIndependentKernel ?? true,
      allowSystemBrowserFallback: engine?.allowSystemBrowserFallback ?? false,
      systemBrowserPath: engine?.systemBrowserPath ?? '',
      titleBarIntegrated: false,
      platform: process.platform,
      closeAction: settingsStore.normalizeCloseAction(settingsStore.getLocalSettings().closeAction),
    };
  });
  registerTrustedIpc('sync:state', syncSession.snapshot);
}

module.exports = { registerWorkbenchRequest, registerStartupIpc };
