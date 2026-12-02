'use strict';

/** Load the trusted shell document, allowing an in-flight replacement to settle. */
async function loadMainWindowDocument(win, { loadDocument, isQuitting, isTrustedDocument }) {
  const contents = win.webContents;
  let trustedDocumentReady = false;
  const resetDocument = (_event, _url, isSameDocument, isMainFrame) => {
    if (isMainFrame && !isSameDocument) trustedDocumentReady = false;
  };
  const recordDocumentReady = () => { trustedDocumentReady = isTrustedDocument(contents.getURL()); };
  contents.on('did-start-navigation', resetDocument);
  contents.on('dom-ready', recordDocumentReady);
  const ready = () => !win.isDestroyed() && !contents.isCrashed()
    && trustedDocumentReady && isTrustedDocument(contents.getURL());
  const waitForReplacement = () => new Promise((resolve) => {
    const finish = (success) => {
      clearTimeout(timer);
      contents.removeListener('dom-ready', observe);
      win.removeListener('closed', closed);
      resolve(success);
    };
    const observe = () => { if (ready()) finish(true); };
    const closed = () => finish(false);
    const timer = setTimeout(() => finish(ready()), contents.isLoadingMainFrame() ? 1500 : 250);
    contents.on('dom-ready', observe);
    win.once('closed', closed);
  });
  try {
    await loadDocument();
  } catch (error) {
    const genericFailure = error?.code === 'ERR_FAILED' || error?.errno === -2;
    const aborted = error?.code === 'ERR_ABORTED' || error?.errno === -3;
    if (win.isDestroyed() || isQuitting()) return false;
    if (aborted && !ready() && !await waitForReplacement()) {
      if (win.isDestroyed() || isQuitting()) return false;
      if (contents.isCrashed()) throw error;
      try { await loadDocument(); }
      catch (retryError) { if (!ready()) throw retryError; }
    } else if (!aborted && (!genericFailure || !ready())) {
      throw error;
    }
  } finally {
    contents.removeListener('did-start-navigation', resetDocument);
    contents.removeListener('dom-ready', recordDocumentReady);
  }
  if (isQuitting() || win.isDestroyed()) return false;
  if (!ready()) throw new Error('OpenBrowser 工作台文档未完成加载');
  return true;
}

module.exports = { loadMainWindowDocument };
