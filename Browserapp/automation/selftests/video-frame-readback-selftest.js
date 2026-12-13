'use strict';

const assert = require('node:assert/strict');
const vm = require('node:vm');
const { types } = require('node:util');
const { installVideoFrameCopy } = require('../fingerprint/runtime/video-frame-readback');

class Frame {
  constructor(width = 4, height = 3, fast = false) { this.width = width; this.height = height; this.fast = fast; this.closed = false; }
  get format() { return this.closed ? null : 'RGBA'; }
  get visibleRect() { return this.closed ? null : { width: this.width, height: this.height }; }
  close() { this.closed = true; }
  copyTo(destination, options = {}) {
    if (!(this instanceof Frame) || !arguments.length || (!ArrayBuffer.isView(destination) && !types.isAnyArrayBuffer(destination))) return Promise.reject(new TypeError('native destination'));
    if (this.closed) return Promise.reject(new Error('native closed frame'));
    const requestedFormat = options?.format;
    const format = requestedFormat === undefined ? 'RGBA' : `${requestedFormat}`;
    const rect = options?.rect;
    const width = rect ? +rect.width : this.width, height = rect ? +rect.height : this.height;
    const plane = options?.layout?.[0] || { offset: 0, stride: width * 4 };
    this.layouts = [{ offset: plane.offset, stride: plane.stride }];
    const bytes = ArrayBuffer.isView(destination)
      ? new Uint8Array(destination.buffer, destination.byteOffset, destination.byteLength) : new Uint8Array(destination);
    if (!this.fast) for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const base = plane.offset + y * plane.stride + x * 4;
      bytes.set(format.startsWith('BG') ? [70, 60, 50, format.endsWith('X') ? 0 : 255]
        : [50, 60, 70, format.endsWith('X') ? 0 : 255], base);
    }
    return Promise.resolve(this.layouts);
  }
}

async function main() {
  let calls = 0, observed;
  installVideoFrameCopy(Frame.prototype, (proto, key, factory) => { proto[key] = factory(proto[key]); }, (pixels, width, height, layout) => {
    calls++;
    observed = { pixels, layout };
    const red = layout.bgra ? 2 : 0;
    pixels[red] += 1;
    pixels[(height - 1) * layout.stride + (width - 1) * 4 + red] += 1;
  });
  for (const format of ['RGBA', 'BGRA', 'RGBX', 'BGRX']) {
    const storage = new Uint8Array(80).fill(9), destination = new DataView(storage.buffer, 5, 64);
    const frame = new Frame(); let widths = 0, heights = 0;
    const options = Object.freeze({ format, rect: Object.freeze({ width: { valueOf() { widths++; return 2; } }, height: { valueOf() { heights++; return 2; } } }),
      layout: [{ offset: 7, stride: 16 }] });
    const pending = frame.copyTo(destination, options); frame.close();
    let reads = 0;
    for (const property of ['buffer', 'byteOffset', 'byteLength']) Object.defineProperty(destination, property,
      { get() { reads++; throw new Error('shadowed buffer property'); } });
    const result = await pending;
    assert.ok(observed.pixels instanceof Uint8ClampedArray && ArrayBuffer.isView(observed.pixels));
    assert.equal(observed.pixels.buffer, storage.buffer);
    assert.equal(observed.pixels.byteOffset, 12);
    assert.equal(observed.pixels.length, 24);
    assert.equal(observed.layout.opaque, format.endsWith('X'));
    assert.equal(result, frame.layouts, 'native layout object identity is retained');
    assert.equal(widths, 1); assert.equal(heights, 1); assert.equal(reads, 0);
    const expected = new Uint8Array(80).fill(9), red = format.startsWith('BG') ? 2 : 0;
    for (let y = 0; y < 2; y++) for (let x = 0; x < 2; x++) expected.set(format.startsWith('BG')
      ? [70, 60, 50, format.endsWith('X') ? 0 : 255] : [50, 60, 70, format.endsWith('X') ? 0 : 255], 5 + 7 + y * 16 + x * 4);
    expected[5 + 7 + red]++; expected[5 + 7 + 16 + 4 + red]++;
    assert.deepEqual(storage, expected, 'only copied red bytes change; prefix, padding, alpha and suffix remain native');
  }
  const foreignBuffer = vm.runInNewContext('new ArrayBuffer(48)');
  await new Frame().copyTo(foreignBuffer);
  assert.equal(new Uint8Array(foreignBuffer)[0], 51, 'cross-realm ArrayBuffers retain their native storage');
  if (typeof SharedArrayBuffer === 'function') {
    const shared = new SharedArrayBuffer(48);
    await new Frame().copyTo(shared);
    assert.equal(new Uint8Array(shared)[0], 51, 'shared destinations keep their native storage');
  }
  const packed = new Uint8Array(64).fill(9);
  await new Frame().copyTo(new DataView(packed.buffer, 5, 55), { layout: [{ offset: 3, stride: 16 }] });
  assert.equal(packed[8], 51);
  assert.equal(packed[52], 51);
  assert.ok(packed.slice(0, 8).every(v => v === 9) && packed.slice(56).every(v => v === 9));
  const before = calls;
  const closed = new Frame(); closed.close();
  await assert.rejects(closed.copyTo(new Uint8Array(48)), /native closed frame/);
  await assert.rejects(new Frame().copyTo(), TypeError);
  await assert.rejects(new Frame().copyTo({ length: 48 }), TypeError);
  assert.equal(calls, before, 'native rejections never run the noise policy');
  const large = new Frame(4000, 3000, true);
  const expectedStorage = new ArrayBuffer(4000 * 3000 * 4);
  await large.copyTo(expectedStorage);
  assert.equal(observed.pixels.buffer, expectedStorage);
  assert.equal(observed.pixels.length, 48000000);
  // Compare the whole destination, including padding and X bytes, with an
  // independently unpacked RGBA reference.
  const { createCanvasPixelNoise } = require('../fingerprint/runtime/canvas-noise');
  const { noiseDelta } = require('../fingerprint/noise-policy');
  const policy = createCanvasPixelNoise({}, () => true, () => 1, () => 0.95, noiseDelta);
  class PolicyFrame extends Frame {
    get format() { return 'RGBA'; }
    get visibleRect() { return super.visibleRect; }
    copyTo(_dst, options) { void options.format; return Promise.resolve(options.layout); }
  }
  installVideoFrameCopy(PolicyFrame.prototype, (proto, key, factory) => { proto[key] = factory(proto[key]); },
    (pixels, w, h, layout) => policy(pixels, w, h, 7, { layout }));
  for (const format of ['RGBA', 'BGRA', 'RGBX', 'BGRX']) {
    for (const stride of [128, 129, 136]) {
      for (const uniform of [true, false]) {
        const offset = stride === 128 ? 0 : 3;
        const bytes = new Uint8Array(stride * 32 + 8).fill(177);
        const packed = new Uint8ClampedArray(32 * 32 * 4);
        const opaque = format.endsWith('X');
        const arrange = (r, g, b) => format.startsWith('BG') ? [b, g, r] : [r, g, b];
        for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) {
          const rgb = uniform ? [50, 60, 70] : [x, y, 100];
          const alpha = opaque ? (x + y) % 256 : uniform || y % 5 ? 255 : 80;
          bytes.set([...arrange(...rgb), alpha], offset + y * stride + x * 4);
          packed.set([...rgb, opaque ? 255 : alpha], (y * 32 + x) * 4);
        }
        policy(packed, 32, 32, 7);
        const expected = bytes.slice();
        for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) {
          const p = (y * 32 + x) * 4;
          expected.set(arrange(packed[p], packed[p + 1], packed[p + 2]), offset + y * stride + x * 4);
        }
        if (uniform) assert.deepEqual(expected, bytes);
        else assert.notDeepEqual(expected, bytes);
        await new PolicyFrame(32, 32).copyTo(bytes, { format, layout: [{ offset, stride }] });
        assert.deepEqual(bytes, expected, format + ' stride ' + stride + ' uniform ' + uniform);
      }
    }
  }
  console.log('VIDEO_FRAME_READBACK_SELFTEST OK (native layouts, cropped/strided byte views, four packed formats, coercion, closure, cross-realm buffers, errors, shared storage for 48 MB frame)');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
