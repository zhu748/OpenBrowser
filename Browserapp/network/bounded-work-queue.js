'use strict';

// Limit expensive work on a shared browser connection. Only queued work
// uses this deadline. A task keeps its own transport deadlines and releases
// its slot on every exit path, including cancellation during handoff.
class BoundedWorkQueue {
  constructor({ concurrency, maxQueued, waitMs }) {
    if (!Number.isSafeInteger(concurrency) || concurrency < 1
      || !Number.isSafeInteger(maxQueued) || maxQueued < 0 || !Number.isFinite(waitMs) || waitMs < 1) {
      throw new TypeError('Invalid work queue configuration');
    }
    this.concurrency = concurrency;
    this.maxQueued = maxQueued;
    this.waitMs = waitMs;
    this.active = 0;
    this.waiting = new Set();
  }

  // Immediate acquisition stays synchronous so an available response
  // reader starts on receipt of the pause. Only waiters need a promise.
  acquire(signal) {
    signal.throwIfAborted();
    if (this.active >= this.concurrency) return this.enqueue(signal);
    this.active++;
  }

  async run(signal, task) {
    const waiting = this.acquire(signal);
    if (waiting) await waiting;
    try {
      signal.throwIfAborted();
      return await task();
    } finally {
      // Transfer the slot directly so a new arrival cannot jump the queue.
      this.release();
    }
  }

  release() {
    for (const start of this.waiting) if (start()) return;
    this.active--;
  }

  enqueue(signal) {
    if (this.waiting.size >= this.maxQueued) {
      throw Object.assign(new Error('Browser work queue full'), { code: 'WORK_QUEUE_FULL' });
    }
    return new Promise((resolve, reject) => {
      const deadline = performance.now() + this.waitMs;
      const finish = () => {
        if (!this.waiting.delete(start)) return;
        signal.removeEventListener('abort', cancel);
        clearTimeout(timer);
        return true;
      };
      const cancel = () => {
        if (finish()) reject(signal.reason);
      };
      const expire = () => {
        if (finish()) reject(Object.assign(new Error('Browser work queue timeout'), { code: 'WORK_QUEUE_TIMEOUT' }));
      };
      const start = () => {
        if (performance.now() >= deadline) { expire(); return false; }
        finish();
        resolve();
        return true;
      };
      const timer = setTimeout(expire, this.waitMs);
      signal.addEventListener('abort', cancel, { once: true });
      this.waiting.add(start);
    });
  }
}

module.exports = { BoundedWorkQueue };
