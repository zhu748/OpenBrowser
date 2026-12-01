'use strict';

const { perturbOpaqueEdgePixels } = require('../noise-policy');

function createCanvasPixelNoise(stability, stableNow, amplitudeNow, noise, deltaFor) {
  const maxWidth = Number(stability?.maxWidth) || 600;
  const maxHeight = Number(stability?.maxHeight) || 600;

  return function applyCanvasPixelNoise(data, width, height, mark, originX = 0, originY = 0, neighborData = null, neighborWidth = 0, neighborHeight = 0, neighborOriginX = 0, neighborOriginY = 0) {
    stableNow();
    perturbOpaqueEdgePixels(data, width, height, mark, {
      originX,
      originY,
      maxWidth,
      maxHeight,
      neighborData,
      neighborWidth,
      neighborHeight,
      neighborOriginX,
      neighborOriginY,
      amplitude: amplitudeNow(),
      mask: 1,
      noise,
      deltaFor,
    });
  };
}

const runtimeSource = `
  const CanvasBytes = Uint8Array;
  const canvasTypedArrayProto = Object.getPrototypeOf(CanvasBytes.prototype);
  const canvasArrayTag = Object.getOwnPropertyDescriptor(canvasTypedArrayProto, Symbol.toStringTag).get;
  const canvasArrayLength = Object.getOwnPropertyDescriptor(canvasTypedArrayProto, 'length').get;
  const canvasImageProto = globalThis.ImageData?.prototype;
  const canvasImageGetter = (key) => canvasImageProto && Object.getOwnPropertyDescriptor(canvasImageProto, key)?.get;
  const canvasImageData = canvasImageGetter('data');
  const canvasImageWidth = canvasImageGetter('width');
  const canvasImageHeight = canvasImageGetter('height');
  const canvasImageColorSpace = canvasImageGetter('colorSpace');
  const canvasBytePixels = (image) => {
    const data = canvasImageData ? canvasImageData.call(image) : image?.data;
    const type = canvasArrayTag.call(data);
    return type === 'Uint8Array' || type === 'Uint8ClampedArray' ? data : null;
  };
  const canvasPixelNoise = (${createCanvasPixelNoise.toString()})(CFG.stability, stabilityActiveNow, noiseAmplitudeNow, noise, noiseDelta);
  const applyCanvasNoise = (image, mark, originX, originY, neighborData, neighborWidth, neighborHeight, neighborOriginX, neighborOriginY) => {
    try {
      const data = canvasBytePixels(image);
      if (data) canvasPixelNoise(
        data,
        canvasImageWidth ? canvasImageWidth.call(image) : image.width,
        canvasImageHeight ? canvasImageHeight.call(image) : image.height,
        mark,
        originX,
        originY,
        neighborData,
        neighborWidth,
        neighborHeight,
        neighborOriginX,
        neighborOriginY,
      );
    } catch (_) {}
    return image;
  };
`;

module.exports = { createCanvasPixelNoise, runtimeSource };
