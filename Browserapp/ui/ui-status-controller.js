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
    let readGeneration = 0;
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
      const generation = readGeneration;
      const isCurrent = () => generation === readGeneration && getRows() === base;
      pending = (async () => {
        const readFull = async () => validateStatusRows(await fetchFull());
        let next, changed;
        if (typeof fetchDelta === 'function') {
          const delta = await fetchDelta(cursorRows === base ? cursor : watermarkFor(base));
          if (!isCurrent()) return false;
          try { next = mergeStatusDelta(base, delta); changed = delta.rows; }
          catch (_) { cursor = cursorRows = null; next = await readFull(); }
          if (changed && typeof delta.cursor === 'string') {
            cursor = delta.cursor;
            cursorRows = next;
            watermark = watermarkRows = null;
          }
        } else next = await readFull();
        if (!isCurrent()) return false;
        if (next !== base) setRows(next, changed ?? next);
        onRows(next);
        return true;
      })().finally(() => { pending = null; });
      return pending;
    }
    async function refreshAfterWrite() {
      if (pending) {
        // Discard a pre-commit reply before it can restore a row just removed.
        readGeneration++;
        await pending.catch(() => {});
      }
      // A concurrent editor can replace the base while the delta is in flight.
      while (!(await refresh())) { /* Read against the latest published base. */ }
    }
    return { refresh, refreshAfterWrite };
  }

  const api = { mergeStatusDelta, createStatusController };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else globalThis.OpenBrowserStatusController = api;
})();
