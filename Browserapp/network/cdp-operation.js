'use strict';

const { isCommandTimeout } = require('./cdp-connection');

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

const READ_CHUNK_BYTES = 65536;

// Accumulate decoded bytes without retaining one object per fragment.
// A one-byte lookahead distinguishes an exact fit from an oversized body.
// The caller owns the handle and decides how to reject an oversized body.
async function readBoundedStream({ signal, limit, deadline, read }) {
  let size = 0, empty = 0;
  let body = Buffer.alloc(0);
  for (;;) {
    signal.throwIfAborted();
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) throw Error('Response stream read deadline exceeded');
    const response = await read(Math.min(READ_CHUNK_BYTES, limit - size + 1), remaining);
    signal.throwIfAborted();
    const data = response.result || response;
    if (typeof data.data !== 'string') throw Error('Missing response stream data');
    const chunk = Buffer.from(data.data, data.base64Encoded ? 'base64' : 'utf8');
    if (size + chunk.length > limit) return null;
    if (chunk.length) {
      if (!size) body = chunk;
      else {
        if (size + chunk.length > body.length) {
          const next = Buffer.allocUnsafe(Math.min(limit, Math.max(size + chunk.length, 4096, body.length * 2)));
          body.copy(next, 0, 0, size);
          body = next;
        }
        chunk.copy(body, size);
      }
      size += chunk.length;
      empty = 0;
    } else if (!data.eof && ++empty >= 3) throw Error('Response stream did not advance');
    if (data.eof) return body.subarray(0, size);
  }
}

// Network.loadingFailed identifies a load by Network id, not Fetch pause id.
// A browser-level navigation pause has no session. Its failure is announced
// on the page session, with the same document loader id. Never conflate
// subresource ids from distinct page sessions.
function matchesFailedLoad(state, event) {
  if (!state.networkId || state.networkId !== event.params?.requestId) return false;
  if (state.sessionId === event.sessionId) return true;
  return !state.sessionId && state.resourceType === 'Document' && event.params.type === 'Document';
}

const SESSION_END = 'Target closed|Session closed|Session with given id not found|No session with given id';
const ENDED_SESSION = new RegExp(`^(?:${SESSION_END})[.]?$`, 'i');
const ENDED_INTERCEPTION = new RegExp(`^(?:Invalid InterceptionId|${SESSION_END})[.]?$`, 'i');

// A navigation can revoke a Fetch id before its abort reply arrives. If
// that reply times out, make one more bounded attempt on the same pause.
// An expired id confirms there is no work left. Never retry a live block.
async function abortObsoleteResponse(signal, sendAbort) {
  for (let attempt = 0; attempt < 2 && !signal.aborted; attempt++) {
    try {
      await sendAbort();
      return;
    } catch (error) {
      if (signal.aborted || ENDED_INTERCEPTION.test(error?.message)) return;
      if (attempt || !isCommandTimeout(error, 'Fetch.failRequest')) throw error;
    }
  }
}

// Fetch pauses can outlive their document without a Network.loadingFailed
// event. Track only the identifiers needed to match a subresource to a frame.
// An evicted or unidentified request keeps its ordinary deadline.
const MAX_TRACKED_LOADS = 1024;
// Chromium may drop both the Fetch pause and the terminal Network event
// for an abandoned subresource. Keep a short window for a racing pause.
const RETIRED_LOAD_GRACE_MS = 4000;
const requestKey = (sessionId, id) => JSON.stringify([sessionId || '', id]);

class FrameLoads {
  constructor(resourceType) {
    this.resourceType = resourceType;
    this.pending = new Map();
    this.children = new Map();
    this.revision = 0;
    this.retireTimer = null;
  }

  get size() { return this.pending.size; }

  remember(key, load) {
    if (this.pending.size >= MAX_TRACKED_LOADS) this.pending.delete(this.pending.keys().next().value);
    this.pending.set(key, load);
    return load;
  }

  remove(key) {
    this.pending.delete(key);
    if (this.retireTimer && !this.pending.size && !this.children.size) this.clear();
  }

  // For a resource created by a parent in an about:blank child, Chromium
  // can report the parent in Fetch and the child in Network. Require proof
  // from the same session's frame tree before accepting different ids.
  rememberChild(sessionId, frameId, parentId, loaderId, expiresAt) {
    if (!frameId) return;
    const key = requestKey(sessionId, frameId);
    this.children.delete(key);
    if (!parentId && !expiresAt) return;
    if (this.children.size >= MAX_TRACKED_LOADS) this.children.delete(this.children.keys().next().value);
    this.children.set(key, { sessionId, parentId, loaderId, expiresAt, revision: ++this.revision });
  }

  // One unref'ed timer per resource type, independent of the number of tabs.
  scheduleSweep(delay) {
    if (this.retireTimer) return;
    this.retireTimer = setTimeout(() => this.sweep(), Math.ceil(delay));
    this.retireTimer.unref?.();
  }

  sweep(now = performance.now()) {
    clearTimeout(this.retireTimer);
    this.retireTimer = null;
    let next = Infinity;
    for (const entries of [this.pending, this.children]) {
      for (const [key, record] of entries) {
        if (!record.expiresAt) continue;
        if (record.expiresAt <= now) entries.delete(key);
        else next = Math.min(next, record.expiresAt);
      }
    }
    if (next < Infinity) this.scheduleSweep(next - now);
  }

  observe({ method, sessionId, params }, operations, onObsolete) {
    if (!sessionId || !params) return;
    if (method === 'Network.requestWillBeSent') {
      if (params.type !== this.resourceType || !params.requestId || !params.loaderId || !params.frameId) return;
      const key = requestKey(sessionId, params.requestId);
      const load = this.pending.get(key);
      const child = this.children.get(requestKey(sessionId, params.frameId));
      if (load) this.remove(key);
      // A parser-discovered resource can pause at Fetch before the page
      // reports its loader. Only join it to the exact, still-owned response.
      if (load?.fetchKey && (load.frameId === params.frameId || child?.parentId === load.frameId)) {
        const state = operations.get(load.fetchKey);
        if (state?.load === load) {
          if (load.frameId !== params.frameId) {
            load.frameId = params.frameId;
            load.detached ||= Boolean(child.expiresAt);
            // A commit predating the pause may still be the outgoing page.
            load.committed = child.revision > load.revision ? child.loaderId : undefined;
          }
          load.loaderId = params.loaderId;
          if (load.detached || (load.committed && load.committed !== load.loaderId)) {
            load.ended = true;
            onObsolete(load.fetchKey, state);
          }
          return;
        }
      }
      const request = this.remember(key, {
        sessionId, frameId: params.frameId, loaderId: params.loaderId, parentId: child?.parentId,
      });
      // A late start inherits the removal deadline. There may be no
      // further Fetch pause or terminal Network event.
      if (child?.expiresAt) {
        request.ended = true;
        request.expiresAt = child.expiresAt;
      }
    } else if (method === 'Page.frameAttached') {
      this.rememberChild(sessionId, params.frameId, params.parentFrameId);
    } else if (method === 'Network.loadingFinished') {
      this.forget(sessionId, params.requestId);
    } else if (method === 'Page.frameNavigated' || method === 'Page.frameDetached') {
      const detached = method === 'Page.frameDetached';
      const frameId = detached ? params.frameId : params.frame?.id;
      const loaderId = params.frame?.loaderId;
      if (!frameId || (!detached && !loaderId)) return;
      const removed = detached && params.reason === 'remove';
      const matches = load => load?.sessionId === sessionId && load.frameId === frameId && !load.ended;
      let expiresAt;
      if (detached) {
        const key = requestKey(sessionId, frameId);
        if (removed) {
          // Fetch and Network can arrive in either order, even after
          // removal. A renderer swap does not end the frame's lifetime.
          expiresAt = performance.now() + RETIRED_LOAD_GRACE_MS;
          this.rememberChild(sessionId, frameId, this.children.get(key)?.parentId, undefined, expiresAt);
        } else this.children.delete(key);
      } else this.rememberChild(sessionId, frameId, params.frame.parentId, loaderId);
      for (const load of this.pending.values()) {
        if (!matches(load) || !load.loaderId || (!detached && load.loaderId === loaderId)) continue;
        expiresAt ??= performance.now() + RETIRED_LOAD_GRACE_MS;
        load.ended = true;
        load.expiresAt = expiresAt;
      }
      if (expiresAt) this.scheduleSweep(RETIRED_LOAD_GRACE_MS);
      for (const [key, state] of operations) {
        const { load } = state;
        if (!matches(load)) continue;
        if (!load.loaderId && !removed) {
          // A speculative response may be for the incoming document.
          // Defer cancellation until Network identifies its loader.
          if (detached) load.detached = true;
          else load.committed = loaderId;
        } else if (detached || load.loaderId !== loaderId) {
          this.release(load);
          load.ended = true;
          onObsolete(key, state);
        }
      }
    }
  }

  take({ sessionId, params }, fetchKey) {
    if (!sessionId) return;
    const { frameId, networkId } = params;
    const key = networkId && requestKey(sessionId, networkId);
    const load = key && this.pending.get(key);
    if (load) {
      if (load.fetchKey || (frameId && load.frameId !== frameId && load.parentId !== frameId)) return;
      this.remove(key);
      return load;
    }
    if (!frameId) return;
    // Without Network data only explicit removal of this exact frame
    // proves that the pause no longer has a consumer.
    if (this.children.get(requestKey(sessionId, frameId))?.expiresAt) return { sessionId, frameId, ended: true };
    if (!key) return { sessionId, frameId };
    return this.remember(key, { sessionId, frameId, fetchKey, networkKey: key, revision: this.revision });
  }

  release(load) {
    if (load?.networkKey && this.pending.get(load.networkKey) === load) this.remove(load.networkKey);
  }

  forget(sessionId, id) {
    if (this.pending.size) this.remove(requestKey(sessionId, id));
  }

  cleanupSession(sessionId) {
    for (const [key, load] of this.pending) if (load.sessionId === sessionId) this.pending.delete(key);
    for (const [key, child] of this.children) if (child.sessionId === sessionId) this.children.delete(key);
    if (this.retireTimer && !this.pending.size && !this.children.size) this.clear();
  }

  clear() {
    clearTimeout(this.retireTimer);
    this.retireTimer = null;
    this.pending.clear();
    this.children.clear();
  }
}

module.exports = { readBoundedStream, READ_CHUNK_BYTES, runCancellable, matchesFailedLoad, FrameLoads, requestKey, abortObsoleteResponse, ENDED_INTERCEPTION, ENDED_SESSION };
