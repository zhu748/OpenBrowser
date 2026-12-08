'use strict';

// Shared document/worker policy: writes and encoded roundtrips are hints, never
// a replacement for native reads. Pixel snapshots must survive caller mutations and drawing.
module.exports = `
  const createCanvasReadbackCache = () => {
    const returned = new WeakSet();
    const snapshots = new WeakSet();
    const writes = new WeakMap();
    const canvasContexts = new WeakMap();
    const encodedUrls = new Map();
    const encodedBlobs = new WeakMap();
    const encodedBlobUrls = new Map();
    const encodedBitmaps = new WeakMap();
    // drawImage hashes the full data: URL on every call; a sprite-sheet-sized URL
    // (several MB) at animation frame rate burned CPU and was measurable next to
    // a reference browser. Cache the digest per source element and URL.
    const urlKeyCache = new WeakMap();
    let encodedUrlBytes = 0;
    let encodedBlobUrlBytes = 0;
    const MAX_ENCODED_URLS = 32;
    const MAX_ENCODED_BYTES = 8 * 1024 * 1024;
    const MAX_BLOB_URLS = 64;
    const MAX_BLOB_URL_BYTES = 16 * 1024 * 1024;
    const MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024;

    const hashUrlKey = (str) => {
      let h1 = 0x811c9dc5;
      let h2 = 0x811c9dc5;
      for (let i = 0; i < str.length; i += 1) {
        const c = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 0x01000193);
        h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
      }
      return str.length + ':' + (h1 >>> 0).toString(16) + ':' + (h2 >>> 0).toString(16);
    };

    const cachedUrlKey = (source, url) => {
      let entry = null;
      try { entry = urlKeyCache.get(source); } catch (_) { entry = null; }
      if (entry && entry.url === url) return entry.key;
      const key = hashUrlKey(url);
      try { urlKeyCache.set(source, { url, key }); } catch (_) {}
      return key;
    };

    const makeSnapshot = (width, height, colorSpace, data) => {
      const snap = { width, height, colorSpace, data };
      snapshots.add(snap);
      return snap;
    };

    const toSnapshot = (imageOrSnap) => {
      if (!imageOrSnap) return null;
      if (snapshots.has(imageOrSnap)) {
        return imageOrSnap.data.length <= MAX_SNAPSHOT_BYTES ? imageOrSnap : null;
      }
      const data = canvasBytePixels(imageOrSnap);
      const len = data && (canvasArrayLength ? canvasArrayLength.call(data) : data.length);
      if (!data || !len || len > MAX_SNAPSHOT_BYTES) return null;
      return makeSnapshot(
        canvasImageWidth ? canvasImageWidth.call(imageOrSnap) : imageOrSnap.width,
        canvasImageHeight ? canvasImageHeight.call(imageOrSnap) : imageOrSnap.height,
        canvasImageColorSpace?.call(imageOrSnap) ?? 'srgb',
        new CanvasBytes(data),
      );
    };

    const bytesEqual = (a, aOff, b, bOff, byteLen) => {
      if (typeof Uint32Array === 'function' && a.buffer && b.buffer
          && Number.isInteger(a.byteOffset) && Number.isInteger(b.byteOffset)
          && ((a.byteOffset + aOff) & 3) === 0 && ((b.byteOffset + bOff) & 3) === 0
          && (a.byteOffset + aOff + byteLen) <= a.buffer.byteLength
          && (b.byteOffset + bOff + byteLen) <= b.buffer.byteLength) {
        const words = byteLen >> 2;
        if (words > 0) {
          const ua = new Uint32Array(a.buffer, a.byteOffset + aOff, words);
          const ub = new Uint32Array(b.buffer, b.byteOffset + bOff, words);
          for (let i = 0; i < words; i += 1) {
            if (ua[i] !== ub[i]) return false;
          }
        }
        for (let i = words << 2; i < byteLen; i += 1) {
          if (a[aOff + i] !== b[bOff + i]) return false;
        }
        return true;
      }
      for (let i = 0; i < byteLen; i += 1) {
        if (a[aOff + i] !== b[bOff + i]) return false;
      }
      return true;
    };

    const matches = (context, image, args) => {
      const last = writes.get(context);
      if (!last) return false;
      const rx = Math.trunc(Number(args[0]) || 0);
      const ry = Math.trunc(Number(args[1]) || 0);
      const rw = canvasImageWidth ? canvasImageWidth.call(image) : Math.trunc(Number(args[2]) || 0);
      const rh = canvasImageHeight ? canvasImageHeight.call(image) : Math.trunc(Number(args[3]) || 0);
      if ((canvasImageColorSpace?.call(image) ?? 'srgb') !== (last.colorSpace ?? 'srgb')) return false;
      const data = canvasBytePixels(image);
      const length = data && (canvasArrayLength ? canvasArrayLength.call(data) : data.length);
      if (!data || length !== rw * rh * 4) return false;

      if (rx === last.x && ry === last.y && rw === last.width && rh === last.height) {
        if (length === last.data.length && bytesEqual(data, 0, last.data, 0, length)) {
          return true;
        }
        writes.delete(context);
        return false;
      }

      if (rx >= last.x && ry >= last.y && (rx + rw) <= (last.x + last.width) && (ry + rh) <= (last.y + last.height)) {
        const rowBytes = rw * 4;
        for (let row = 0; row < rh; row += 1) {
          const srcOff = (row * rw) * 4;
          const dstOff = ((ry + row - last.y) * last.width + (rx - last.x)) * 4;
          if (!bytesEqual(data, srcOff, last.data, dstOff, rowBytes)) {
            writes.delete(context);
            return false;
          }
        }
        return true;
      }

      const ox0 = Math.max(rx, last.x), oy0 = Math.max(ry, last.y);
      const ox1 = Math.min(rx + rw, last.x + last.width), oy1 = Math.min(ry + rh, last.y + last.height);
      for (let y = oy0; y < oy1; y += 1) {
        for (let x = ox0; x < ox1; x += 1) {
          const a = ((y - ry) * rw + (x - rx)) * 4;
          const b = ((y - last.y) * last.width + (x - last.x)) * 4;
          if (data[a] !== last.data[b] || data[a + 1] !== last.data[b + 1]
              || data[a + 2] !== last.data[b + 2] || data[a + 3] !== last.data[b + 3]) {
            writes.delete(context);
            return false;
          }
        }
      }
      return false;
    };

    const matchesSnapshot = (image, snap) => {
      if (!snap || !image) return false;
      const w = canvasImageWidth ? canvasImageWidth.call(image) : image.width;
      const h = canvasImageHeight ? canvasImageHeight.call(image) : image.height;
      if (w !== snap.width || h !== snap.height) return false;
      if ((canvasImageColorSpace?.call(image) ?? 'srgb') !== (snap.colorSpace ?? 'srgb')) return false;
      const data = canvasBytePixels(image);
      const len = data && (canvasArrayLength ? canvasArrayLength.call(data) : data.length);
      if (!data || len !== snap.data.length) return false;
      return bytesEqual(data, 0, snap.data, 0, len);
    };

    const snapshotForCanvas = (canvasEl, expectedWidth, expectedHeight) => {
      const ctx = canvasEl && canvasContexts.get(canvasEl);
      const snap = ctx ? writes.get(ctx) : null;
      if (!snap || snap.x !== 0 || snap.y !== 0) return null;
      if (expectedWidth != null && (snap.width !== expectedWidth || snap.height !== expectedHeight)) return null;
      return snap;
    };

    const lookupSource = (source, urlGetter) => {
      if (!source || (typeof source !== 'object' && typeof source !== 'function')) return null;
      const bmpSnap = encodedBitmaps.get(source);
      if (bmpSnap) return bmpSnap;
      const blobSnap = encodedBlobs.get(source);
      if (blobSnap) return blobSnap;
      const canvasSnap = snapshotForCanvas(source);
      if (canvasSnap) return canvasSnap;
      if (typeof urlGetter === 'function') {
        const url = urlGetter(source);
        if (typeof url === 'string' && url) {
          if (url.startsWith('data:')) return encodedUrls.get(cachedUrlKey(source, url)) || null;
          if (url.startsWith('blob:')) return encodedBlobUrls.get(url) || null;
        }
      }
      return null;
    };

    return {
      tag(image) { returned.add(image); return image; },
      matches,
      matchesSnapshot,
      snapshotForCanvas,
      lookupSource,
      matchesCanvas(canvasEl, image) {
        const ctx = canvasEl && canvasContexts.get(canvasEl);
        if (!ctx) return false;
        const w = canvasImageWidth ? canvasImageWidth.call(image) : image.width;
        const h = canvasImageHeight ? canvasImageHeight.call(image) : image.height;
        return matches(ctx, image, [0, 0, w, h]);
      },
      wrote(context, args, canvasEl) {
        writes.delete(context);
        const [image, x, y] = args;
        // Dirty rectangles and converted coordinates require native clipping.
        if (args.length !== 3 || !returned.has(image)
          || !Number.isInteger(x) || !Number.isInteger(y)
          || x !== (x | 0) || y !== (y | 0)) return;
        const snap = toSnapshot(image);
        if (!snap) return;
        writes.set(context, { x, y, width: snap.width, height: snap.height, colorSpace: snap.colorSpace, data: snap.data });
        if (canvasEl) canvasContexts.set(canvasEl, context);
      },
      recordExternal(context, snap, canvasEl) {
        if (!context || !snap) return;
        writes.set(context, { x: 0, y: 0, width: snap.width, height: snap.height, colorSpace: snap.colorSpace ?? 'srgb', data: snap.data });
        if (canvasEl) canvasContexts.set(canvasEl, context);
      },
      recordDataUrl(url, imageOrSnap) {
        const snap = toSnapshot(imageOrSnap);
        if (!snap) return;
        const key = hashUrlKey(url);
        if (encodedUrls.has(key)) {
          const prev = encodedUrls.get(key);
          encodedUrlBytes -= prev.data.length;
          encodedUrls.delete(key);
        }
        while (encodedUrls.size >= MAX_ENCODED_URLS || (encodedUrlBytes + snap.data.length > MAX_ENCODED_BYTES && encodedUrls.size > 0)) {
          const oldest = encodedUrls.keys().next().value;
          const oldSnap = encodedUrls.get(oldest);
          encodedUrlBytes -= oldSnap.data.length;
          encodedUrls.delete(oldest);
        }
        encodedUrls.set(key, snap);
        encodedUrlBytes += snap.data.length;
      },
      recordBlob(blob, imageOrSnap) {
        if (!blob || typeof blob !== 'object') return;
        const snap = toSnapshot(imageOrSnap);
        if (snap) encodedBlobs.set(blob, snap);
      },
      recordBlobUrl(blobUrl, blob) {
        if (typeof blobUrl !== 'string' || !blob || !encodedBlobs.has(blob)) return;
        const snap = encodedBlobs.get(blob);
        if (encodedBlobUrls.has(blobUrl)) {
          const prev = encodedBlobUrls.get(blobUrl);
          encodedBlobUrlBytes -= prev.data.length;
          encodedBlobUrls.delete(blobUrl);
        }
        while (encodedBlobUrls.size >= MAX_BLOB_URLS
          || (encodedBlobUrlBytes + snap.data.length > MAX_BLOB_URL_BYTES && encodedBlobUrls.size > 0)) {
          const oldest = encodedBlobUrls.keys().next().value;
          const oldSnap = encodedBlobUrls.get(oldest);
          encodedBlobUrlBytes -= oldSnap.data.length;
          encodedBlobUrls.delete(oldest);
        }
        encodedBlobUrls.set(blobUrl, snap);
        encodedBlobUrlBytes += snap.data.length;
      },
      recordBitmap(bitmap, snap) {
        if (bitmap && typeof bitmap === 'object' && snap) encodedBitmaps.set(bitmap, snap);
      },
    };
  };
`;
