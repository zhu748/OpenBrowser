'use strict';

const { runCancellable } = require('../network/cdp-operation');

// Cancel a setup operation as soon as its session loses ownership. Commands
// already sent cannot be recalled, but their late results cannot continue setup.
class FingerprintSession {
  constructor({ sessionId, targetId, targetType, item, connection }) {
    Object.assign(this, { sessionId, targetId, targetType, item, connection });
    this.ready = false;
    this.reason = null;
    this.controller = new AbortController();
  }

  cancel(reason, message = 'Fingerprint target session ' + reason) {
    if (this.reason) return;
    this.reason = reason;
    this.error = Object.assign(new Error(message), { code: 'FINGERPRINT_SESSION_CANCELLED', reason });
    this.controller.abort(this.error);
  }

  assertActive() {
    if (!this.reason && (this.item.stopping || this.item.cleanedUp || this.connection.closed)) this.cancel('closed');
    if (this.reason) throw this.error;
  }

  async run(operation, callerSignal) {
    this.assertActive();
    const signal = callerSignal ? AbortSignal.any([this.controller.signal, callerSignal]) : this.controller.signal;
    const result = await runCancellable(signal, () => Promise.resolve().then(() => {
      this.assertActive();
      signal.throwIfAborted();
      return operation(signal);
    }));
    this.assertActive();
    return result;
  }

  command(method, params = {}, options = {}) {
    return this.run(signal => this.connection.command(method, params, {
      ...options, sessionId: this.sessionId, signal,
    }), options.signal);
  }
}

function isActiveFingerprintSession(item, state) {
  return Boolean(state.connection && state.connection === item.workerFingerprintConnection
    && !state.connection.closed && !state.reason);
}

module.exports = { FingerprintSession, isActiveFingerprintSession };
