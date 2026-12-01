'use strict';

const { fetchStoreEntries, validChromeStoreId } = require('../automation/store-fetch');

function registerAppCenterIpc({ registerTrustedIpc, getAppCenter, fetchChromeStoreIcon, fetchChromeStoreMetadata }) {
  registerTrustedIpc('automation:app-center', (_event, filter) => {
    const appCenter = getAppCenter();
    if (!appCenter) return { list: { builtin: [], recommended: [], local: [] }, counts: { builtin: 0, recommended: 0, local: 0, installed: 0 } };
    return appCenter.list(filter || {});
  });

  function lookup(fetchEntry) {
    return (_event, storeIds) => {
      const ids = Array.isArray(storeIds) ? storeIds.map(validChromeStoreId).filter(Boolean) : [];
      return fetchStoreEntries(ids, fetchEntry);
    };
  }

  registerTrustedIpc('automation:app-center-icons', lookup(fetchChromeStoreIcon));
  registerTrustedIpc('automation:app-center-metadata', lookup(fetchChromeStoreMetadata));
}

module.exports = { registerAppCenterIpc };
