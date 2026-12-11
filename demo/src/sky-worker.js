// Builds the single-background sky off the main thread, like the native environmentBuildQueue.
// Mirrors composeEnvironmentImage for backgroundMode "single" with repeat count 1: a width x width/2
// black canvas with the photo aspect-filled into a tile that is 2% wider than the canvas.

self.onmessage = async (event) => {
  const { generation, url, envWidth, imageWidth, imageHeight } = event.data;
  try {
    const t0 = performance.now();
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} for ${url}`);
    }
    const blob = await response.blob();
    const t1 = performance.now();

    const width = envWidth;
    const height = Math.max(256, Math.floor(width / 2));
    const overlap = Math.max(8, width * 0.02);
    const tileWidth = width + overlap;
    const tileHeight = height;

    const imageAspect = imageWidth / Math.max(imageHeight, 1);
    const tileAspect = tileWidth / Math.max(tileHeight, 1);
    let drawWidth;
    let drawHeight;
    if (imageAspect > tileAspect) {
      drawWidth = tileHeight * imageAspect;
      drawHeight = tileHeight;
    } else {
      drawWidth = tileWidth;
      drawHeight = tileWidth / Math.max(imageAspect, 0.1);
    }
    const x = (tileWidth - drawWidth) * 0.5;
    const y = (tileHeight - drawHeight) * 0.5;

    // Decode straight to the drawn size so a large photo never sits in memory at full resolution twice.
    const resizeWidth = Math.max(1, Math.round(drawWidth));
    const resizeHeight = Math.max(1, Math.round(drawHeight));
    const bitmap = await createImageBitmap(blob, {
      resizeWidth,
      resizeHeight,
      resizeQuality: 'high',
      colorSpaceConversion: 'none',
      premultiplyAlpha: 'none',
    });
    const t2 = performance.now();

    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d', { alpha: false });
    context.fillStyle = '#000';
    context.fillRect(0, 0, width, height);
    context.drawImage(bitmap, x, y, drawWidth, drawHeight);
    bitmap.close();
    const sky = canvas.transferToImageBitmap();
    const t3 = performance.now();

    self.postMessage(
      {
        generation,
        sky,
        timings: { fetchMs: t1 - t0, decodeMs: t2 - t1, composeMs: t3 - t2, totalMs: t3 - t0 },
      },
      [sky]
    );
  } catch (error) {
    self.postMessage({ generation, error: String(error && error.message ? error.message : error) });
  }
};
