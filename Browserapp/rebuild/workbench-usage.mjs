// Coalesce profile events into one in-flight count request and a trailing refresh.
const validCount = value => Number.isSafeInteger(value) && value >= 0;

export function createUsageCounter({ read, update, onError }) {
  let active, dirty = false, disposed = false;
  async function drain() {
    while (dirty && !disposed) {
      dirty = false;
      try {
        const value = await read();
        if (!validCount(value?.total) || !validCount(value.running) || value.running > value.total)
          throw Error("窗口用量响应无效");
        if (!disposed) update(value);
      } catch (error) { if (!disposed) onError(error); }
    }
  }
  function refresh() {
    if (disposed) return Promise.resolve();
    dirty = true;
    active ??= Promise.resolve().then(drain).finally(() => {
      active = null;
      if (dirty && !disposed) return refresh();
    });
    return active;
  }
  return {
    refresh,
    dispose() { disposed = true; dirty = false; },
  };
}
