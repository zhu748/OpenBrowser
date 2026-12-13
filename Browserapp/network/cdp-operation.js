'use strict';

// Pass cancellation through to the transport so a detached session cannot
// accrue timeouts on the shared socket. Older adapters may ignore the signal,
// so also stop waiting locally and release the listener after every command.
async function runCancellable(signal, start, timeout, timeoutMessage) {
  signal.throwIfAborted();
  let timer;
  const deadline = timeout ? new AbortController() : null;
  if (deadline) signal = AbortSignal.any([signal, deadline.signal]);
  const interrupted = Promise.withResolvers();
  const cancel = () => interrupted.reject(signal.reason);
  try {
    const pending = start(signal);
    // Register the adapter fallback after the real transport's timeout so
    // genuine timeouts still count towards connection health.
    if (deadline) {
      timer = setTimeout(() => deadline.abort(new Error(timeoutMessage)), timeout);
      timer.unref?.();
    }
    if (signal.aborted) cancel();
    else signal.addEventListener('abort', cancel, { once: true });
    return await Promise.race([interrupted.promise, pending]);
  } finally {
    signal.removeEventListener('abort', cancel);
    clearTimeout(timer);
  }
}

module.exports = { runCancellable };
