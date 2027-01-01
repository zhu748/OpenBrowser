'use strict';

// Serialized into the Firefox image and Worker extensions. StreamFilter
// emits ArrayBuffers of arbitrary size. Retaining one object per byte can
// exhaust the extension heap long before the decoded byte limit is reached.
class FirefoxResponseChunks {
  constructor() {
    this.parts = [];
    this.tail = null;
    this.used = 0;
  }

  push(data) {
    if (!data.byteLength) return;
    if (data.byteLength >= 4096) {
      this.flush();
      this.parts.push(data);
      return;
    }
    if (!this.tail) {
      const previous = this.parts.at(-1);
      if (!previous || previous.byteLength >= 4096) {
        // Keep a single small response zero-copy.
        this.parts.push(data);
        return;
      }
      // Both fragments are smaller than 4 KiB. Flush immediately once
      // their sum reaches 4 KiB, keeping at most one scratch block.
      this.tail = new Uint8Array(8192);
      this.tail.set(new Uint8Array(this.parts.pop()));
      this.used = previous.byteLength;
    }
    this.tail.set(new Uint8Array(data), this.used);
    this.used += data.byteLength;
    if (this.used >= 4096) this.flush();
  }

  flush() {
    if (!this.tail) return;
    this.parts.push(this.tail.buffer.slice(0, this.used));
    this.tail = null;
    this.used = 0;
  }

  take() {
    this.flush();
    const result = this.parts;
    this.parts = [];
    return result;
  }
}

module.exports = { FirefoxResponseChunks };
