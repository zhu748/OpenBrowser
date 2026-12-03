'use strict';

async function applyWindowLayout(entries, bounds, { controller, browser, reason }) {
  const release = controller?.beginManualLayout?.(reason);
  if (!release) controller?.pauseGeometrySync?.(3500, reason);
  try {
    return await Promise.allSettled(entries.map(async ({ item }, index) =>
      browser.setWindowBounds(item.port, bounds[index])));
  } finally {
    if (release) release();
    else controller?.pauseGeometrySync?.(5000, reason + '-settle');
  }
}

module.exports = { applyWindowLayout };
