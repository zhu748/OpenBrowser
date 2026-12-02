'use strict';

function trackIpcRequests(isQuitting = () => false) {
  const pending = new Set();
  function assertOpen() {
    if (isQuitting()) throw Object.assign(new Error('应用正在退出'), { code: 'APP_SHUTTING_DOWN' });
  }
  function run(action) {
    assertOpen();
    const result = action();
    if (typeof result?.then !== 'function') return result;
    const request = Promise.resolve(result);
    pending.add(request);
    const release = () => pending.delete(request);
    request.then(release, release);
    return result;
  }
  return {
    assertOpen,
    run,
    wrap: handler => (...args) => run(() => handler(...args)),
    drain: () => Promise.allSettled([...pending]),
  };
}

module.exports = { trackIpcRequests };
