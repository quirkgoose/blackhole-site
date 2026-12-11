// Builds the single-background sky off the main thread, like the native environmentBuildQueue.
// The photo is downloaded from its official source (or the site, for the few hosts without CORS), shrunk
// so its long edge fits the GPU's texture limit, and kept in Cache Storage so the next visit skips the
// download. Then, mirroring composeEnvironmentImage for backgroundMode "single" with repeat count 1, it is
// drawn onto a width x width/2 black canvas: aspect-filled into a tile 2% wider than the canvas, or (fit
// "contain", for planet photos) letterboxed so the whole disc stays in view.

const CACHE_NAME = 'blackhole-bg-v1';

self.onmessage = async (event) => {
  const { generation, id, url, maxEdge, maxTextureEdge, fit } = event.data;
  const post = (message, transfer) => self.postMessage({ generation, ...message }, transfer || []);
  try {
    const t0 = performance.now();
    const cacheKey = `https://cache.blackhole.invalid/${encodeURIComponent(id)}/${maxEdge}?src=${encodeURIComponent(url)}`;
    const cache = await openCache();
    let photo = null; // ImageBitmap, long edge <= maxEdge
    let downloaded = 0;
    let fromCache = false;

    const cached = cache ? await cache.match(cacheKey) : null;
    if (cached) {
      try {
        photo = await createImageBitmap(await cached.blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
        fromCache = true;
      } catch {
        await cache.delete(cacheKey);
      }
    }
    const t1 = performance.now();

    if (!photo) {
      post({ progress: { phase: 'download', loaded: 0, total: 0 } });
      const blob = await download(url, (loaded, total) => post({ progress: { phase: 'download', loaded, total } }));
      downloaded = blob.size;
      post({ progress: { phase: 'resize', loaded: downloaded, total: downloaded } });
      photo = await decodeShrunk(blob, maxEdge);
      if (cache) storeInCache(cache, cacheKey, photo).catch(() => {});
    }
    const t2 = performance.now();

    // effectiveSingleBackgroundEnvironmentWidth: max(photo width, 6144), capped by the GPU limit.
    const width = Math.min(Math.max(photo.width, 6144), maxTextureEdge);
    const height = Math.max(256, Math.floor(width / 2));
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d', { alpha: false });
    context.fillStyle = '#000';
    context.fillRect(0, 0, width, height);
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';

    const imageAspect = photo.width / Math.max(photo.height, 1);
    let x, y, drawWidth, drawHeight;
    if (fit === 'contain') {
      // Whole photo on the black sky, a little smaller than the canvas height so the edge stays clear.
      const scale = Math.min((width * 0.98) / photo.width, (height * 0.92) / photo.height);
      drawWidth = photo.width * scale;
      drawHeight = photo.height * scale;
      x = (width - drawWidth) * 0.5;
      y = (height - drawHeight) * 0.5;
    } else {
      const overlap = Math.max(8, width * 0.02);
      const tileWidth = width + overlap;
      const tileHeight = height;
      const tileAspect = tileWidth / Math.max(tileHeight, 1);
      if (imageAspect > tileAspect) {
        drawWidth = tileHeight * imageAspect;
        drawHeight = tileHeight;
      } else {
        drawWidth = tileWidth;
        drawHeight = tileWidth / Math.max(imageAspect, 0.1);
      }
      x = (tileWidth - drawWidth) * 0.5;
      y = (tileHeight - drawHeight) * 0.5;
    }
    context.drawImage(photo, x, y, drawWidth, drawHeight);
    const photoSize = `${photo.width}x${photo.height}`;
    photo.close();
    const sky = canvas.transferToImageBitmap();
    const t3 = performance.now();

    post(
      {
        sky,
        timings: {
          source: fromCache ? 'cache' : 'network',
          downloadedMB: +(downloaded / 1e6).toFixed(1),
          photo: photoSize,
          cacheMs: t1 - t0,
          fetchDecodeMs: t2 - t1,
          composeMs: t3 - t2,
          totalMs: t3 - t0,
        },
      },
      [sky]
    );
  } catch (error) {
    post({ error: String(error && error.message ? error.message : error) });
  }
};

async function openCache() {
  try {
    return self.caches ? await self.caches.open(CACHE_NAME) : null;
  } catch {
    return null; // Not a secure context, or storage is blocked.
  }
}

async function download(url, onProgress) {
  const response = await fetch(url, { mode: 'cors', credentials: 'omit' });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  const total = Number(response.headers.get('content-length')) || 0;
  if (!response.body) return response.blob();
  const reader = response.body.getReader();
  const chunks = [];
  let loaded = 0;
  let lastReport = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    const now = performance.now();
    if (now - lastReport > 150) {
      lastReport = now;
      onProgress(loaded, total);
    }
  }
  onProgress(loaded, total);
  return new Blob(chunks, { type: response.headers.get('content-type') || 'image/jpeg' });
}

// Decodes the photo straight to a size whose long edge fits maxEdge, so a large source never sits in
// memory at full size next to its copy (the header gives the size before decoding).
async function decodeShrunk(blob, maxEdge) {
  let size = await imageSize(blob);
  if (!size) {
    const probe = await createImageBitmap(blob);
    size = { width: probe.width, height: probe.height };
    probe.close();
  }
  const scale = Math.min(1, maxEdge / Math.max(size.width, size.height));
  const options = { colorSpaceConversion: 'none', premultiplyAlpha: 'none' };
  if (scale < 1) {
    options.resizeWidth = Math.max(1, Math.round(size.width * scale));
    options.resizeHeight = Math.max(1, Math.round(size.height * scale));
    options.resizeQuality = 'high';
  }
  return createImageBitmap(blob, options);
}

async function storeInCache(cache, key, photo) {
  const canvas = new OffscreenCanvas(photo.width, photo.height);
  canvas.getContext('2d').drawImage(photo, 0, 0);
  const jpeg = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.92 });
  await cache.put(key, new Response(jpeg, { headers: { 'content-type': 'image/jpeg' } }));
}

// Width and height from a JPEG (SOFn marker) or PNG (IHDR) header; null for anything else.
async function imageSize(blob) {
  const head = new Uint8Array(await blob.slice(0, Math.min(blob.size, 1 << 20)).arrayBuffer());
  if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) {
    const v = new DataView(head.buffer);
    return { width: v.getUint32(16), height: v.getUint32(20) };
  }
  if (head[0] !== 0xff || head[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < head.length) {
    if (head[i] !== 0xff) {
      i += 1;
      continue;
    }
    const marker = head[i + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    const length = (head[i + 2] << 8) | head[i + 3];
    const isSOF = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSOF) {
      return { height: (head[i + 5] << 8) | head[i + 6], width: (head[i + 7] << 8) | head[i + 8] };
    }
    i += 2 + length;
  }
  return null;
}
