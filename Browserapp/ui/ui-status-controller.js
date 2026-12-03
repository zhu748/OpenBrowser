(() => {
  'use strict';

  function validateStatusRows(rows) {
    if (!Array.isArray(rows)) throw new Error('Invalid status response');
    const ids = new Set();
    for (const row of rows) {
      if (!row || typeof row !== 'object' || Array.isArray(row)
        || typeof row.id !== 'string' || !row.id.trim() || ids.has(row.id)) throw new Error('Invalid status row');
      ids.add(row.id);
    }
    return rows;
  }

  function mergeStatusDelta(rows, delta) {
    if (!delta) throw new Error('Invalid status response');
    validateStatusRows(delta.rows);
    if (delta.full === true) return delta.rows;
    if (delta.full !== false || (delta.removed != null && !Array.isArray(delta.removed))) throw new Error('Invalid status delta');
    if (!delta.rows.length && !delta.removed?.length) return rows;
    const changed = new Map(delta.rows.map((row) => [row.id, row]));
    const removed = new Set(delta.removed || []);
    for (const id of removed) {
      if (typeof id !== 'string' || !id.trim() || changed.has(id)) throw new Error('Invalid status removal');
    }
    const result = [];
    for (const row of rows) {
      if (!removed.has(row.id)) result.push(changed.get(row.id) || row);
      changed.delete(row.id);
    }
    for (const row of changed.values()) if (!removed.has(row.id)) result.push(row);
    return result;
  }

  /** One IPC lane, with a watermark derived from the exact in-memory rows.
   * A persisted watermark alone cannot establish what rows the UI has loaded.
   * An edit replacing those rows while IPC waits wins over the stale reply. */
  function createStatusController({ getRows, setRows, fetchDelta, fetchFull, onRows = () => {} }) {
    let pending = null;
    let watermarkRows = null;
    let watermark = null;
    let cursor = null;
    let cursorRows = null;
    function watermarkFor(base) {
      if (watermarkRows !== base) {
        watermarkRows = base;
        watermark = base.length ? Object.freeze(Object.fromEntries(base.map((row) => [row.id, row.statusRev ?? row.rev ?? 0]))) : null;
      }
      return watermark;
    }
    function refresh() {
      if (pending) return pending;
      const base = getRows();
      pending = (async () => {
        const readFull = async () => ({ full: true, rows: validateStatusRows(await fetchFull()) });
        let next, change;
        if (typeof fetchDelta === 'function') {
          const delta = await fetchDelta(cursorRows === base ? cursor : watermarkFor(base));
          try {
            next = mergeStatusDelta(base, delta);
            change = delta;
          } catch (_) {
            cursor = cursorRows = null;
            change = await readFull();
            next = change.rows;
          }
          if (change === delta && getRows() === base && typeof delta.cursor === 'string') {
            cursor = delta.cursor;
            cursorRows = next;
            watermark = watermarkRows = null;
          }
        } else {
          change = await readFull();
          next = change.rows;
        }
        if (getRows() !== base) return false;
        if (next !== base || change.full) setRows(next, change);
        onRows(next);
        return true;
      })().finally(() => { pending = null; });
      return pending;
    }
    return { refresh };
  }

  const api = { mergeStatusDelta, createStatusController };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else globalThis.OpenBrowserStatusController = api;
})();
