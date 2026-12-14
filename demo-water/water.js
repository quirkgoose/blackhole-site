// Water prototype: the web app's black holes (src/three-body.js) roaming over a lake that mirrors the
// photo sky. The lake's surface rises under each hole and runs in waves as they move (water-shaders.js).
import { createThreeBody, SCENE_SCALE } from './src/three-body.js';
import { backgroundCatalog } from './src/catalog.js';
import { renderShader, waterShader } from './water-shaders.js';

// The holes' box: the sim's 360-degree cube (fitFrame with cube), fitted for this camera distance and
// field of view, and raised so its floor is LIFT_MARGIN above the water.
const FIT_DISTANCE = 34;
const FIT_FOV = 0.644;
const BOX_HALF = 0.5 * FIT_FOV * FIT_DISTANCE; // world units (CUBE_FILL 1)
const LIFT_MARGIN = 4.5;
const LIFT = BOX_HALF + LIFT_MARGIN;
// Simulation time units a second, as the app.
const TIME_SCALE = 0.2;
const LENSING_PER_MASS = 0.43;
// The water's height grid: GRID cells a side over GRID_SIZE world units, centred under the box.
const GRID = 512;
const GRID_SIZE = BOX_HALF * 5;
const MAX_WATER_STEP = 0.012;

const params = {
  holes: 3,
  lift: 9, // how high the water stands under a hole: lift * m / h at height h
  waveSpeed: 6, // world units a second
  damping: 0.35,
  ambient: 0.05, // wind-wave height
  mirror: 0.12, // reflectance straight on (real water 0.02)
  reflect: 2.2, // reflected light's brightness (1: physical)
  glow: 1.2, // disk light on the water
  renderScale: 0.75,
  speed: 1,
};

const canvas = document.querySelector('canvas');
const status = document.querySelector('#status');

if (!navigator.gpu) {
  status.textContent = 'WebGPU가 필요합니다 (Chrome / Safari 최신).';
  throw new Error('no WebGPU');
}
const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
const device = await adapter.requestDevice();
const context = canvas.getContext('webgpu');
const format = navigator.gpu.getPreferredCanvasFormat();
context.configure({ device, format, alphaMode: 'opaque' });

// ---- Textures ----

const heightTextures = [0, 1].map(() =>
  device.createTexture({
    size: [GRID, GRID],
    format: 'rgba16float',
    usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  })
);

// The app's disk colours (main.js DISK swatches, buildColorMapData).
function colorMapData() {
  const swatches = [0xfff3d4, 0xffdb8b, 0xffb660, 0xff7928, 0x992311, 0x14060b];
  const locations = [0, 0.16, 0.34, 0.56, 0.82, 1];
  const cols = swatches.map((hex) => [(hex >> 16) & 255, (hex >> 8) & 255, hex & 255]);
  const data = new Uint8Array(256 * 4);
  for (let x = 0; x < 256; x++) {
    const t = (x + 0.5) / 256;
    let k = 0;
    while (k < locations.length - 2 && t > locations[k + 1]) k++;
    const f = Math.min(Math.max((t - locations[k]) / (locations[k + 1] - locations[k]), 0), 1);
    for (let c = 0; c < 3; c++) data[x * 4 + c] = Math.round(cols[k][c] + (cols[k + 1][c] - cols[k][c]) * f);
    data[x * 4 + 3] = 255;
  }
  return data;
}
const colorMap = device.createTexture({ size: [256, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
device.queue.writeTexture({ texture: colorMap }, colorMapData(), { bytesPerRow: 256 * 4 }, [256, 1]);

const clampSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
const mirrorSampler = device.createSampler({
  magFilter: 'linear',
  minFilter: 'linear',
  mipmapFilter: 'linear',
  addressModeU: 'mirror-repeat',
  addressModeV: 'mirror-repeat',
  maxAnisotropy: 4,
});

// The photo, with a mip chain (halved on a canvas level by level).
let photo = { texture: null, width: 1, height: 1 };
function placeholderPhoto() {
  const texture = device.createTexture({ size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  device.queue.writeTexture({ texture }, new Uint8Array([4, 6, 14, 255]), { bytesPerRow: 4 }, [1, 1]);
  return { texture, width: 1, height: 1 };
}
photo = placeholderPhoto();

const photos = backgroundCatalog.filter((entry) => entry.telescope === 'webb' || entry.telescope === 'hubble');
let photoIndex = Math.max(0, photos.findIndex((entry) => entry.id === 'pillars-of-creation'));
let photoToken = 0;
async function loadPhoto(index) {
  const token = ++photoToken;
  const entry = photos[(index + photos.length) % photos.length];
  status.textContent = `사진 불러오는 중: ${entry.label}`;
  try {
    const blob = await (await fetch(entry.src, { mode: 'cors' })).blob();
    let bitmap = await createImageBitmap(blob);
    const limit = Math.min(4096, device.limits.maxTextureDimension2D);
    const scale = Math.min(1, limit / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const levels = Math.floor(Math.log2(Math.max(width, height))) + 1;
    const texture = device.createTexture({
      size: [width, height],
      mipLevelCount: levels,
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    let source = bitmap;
    for (let level = 0; level < levels; level++) {
      const w = Math.max(1, width >> level);
      const h = Math.max(1, height >> level);
      const canvasLevel = new OffscreenCanvas(w, h);
      const g = canvasLevel.getContext('2d');
      g.imageSmoothingQuality = 'high';
      g.drawImage(source, 0, 0, w, h);
      device.queue.copyExternalImageToTexture({ source: canvasLevel }, { texture, mipLevel: level }, [w, h]);
      source = canvasLevel;
    }
    bitmap.close();
    if (token !== photoToken) return;
    photo = { texture, width, height };
    photoIndex = (index + photos.length) % photos.length;
    status.textContent = `${entry.label} — ${entry.credit}`;
    rebuildRenderBindings();
  } catch (error) {
    status.textContent = `사진을 불러오지 못했습니다: ${entry.label}`;
    console.error(error);
  }
}

// ---- Pipelines ----

const waterModule = device.createShaderModule({ code: waterShader });
const renderModule = device.createShaderModule({ code: renderShader });
const waterPipeline = device.createComputePipeline({ layout: 'auto', compute: { module: waterModule, entryPoint: 'stepWater' } });
const renderPipeline = device.createRenderPipeline({
  layout: 'auto',
  vertex: { module: renderModule, entryPoint: 'fullscreenVertex' },
  fragment: { module: renderModule, entryPoint: 'waterFragment', targets: [{ format }] },
  primitive: { topology: 'triangle-list' },
});
for (const module of [waterModule, renderModule]) {
  module.getCompilationInfo().then((info) => {
    for (const m of info.messages) if (m.type === 'error') console.error(`WGSL ${m.lineNum}:${m.linePos} ${m.message}`);
  });
}

const waterUniforms = device.createBuffer({ size: 96, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
const renderUniforms = device.createBuffer({ size: 304, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
// waterBindings[k] reads height texture k and writes the other.
const waterBindings = [0, 1].map((k) =>
  device.createBindGroup({
    layout: waterPipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: waterUniforms } },
      { binding: 1, resource: heightTextures[k].createView() },
      { binding: 2, resource: heightTextures[1 - k].createView() },
    ],
  })
);
let renderBindings = [];
function rebuildRenderBindings() {
  renderBindings = [0, 1].map((k) =>
    device.createBindGroup({
      layout: renderPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: renderUniforms } },
        { binding: 1, resource: photo.texture.createView() },
        { binding: 2, resource: colorMap.createView() },
        { binding: 3, resource: clampSampler },
        { binding: 4, resource: mirrorSampler },
        { binding: 5, resource: heightTextures[k].createView() },
      ],
    })
  );
}
rebuildRenderBindings();
let current = 0;

// ---- Holes ----

let holes = createThreeBody(Math.random, params.holes);
function setHoleCount(count) {
  params.holes = count;
  if (holes.setCount) holes.setCount(count);
  else holes = createThreeBody(Math.random, count);
}

// ---- Camera: orbits the box's middle; drag to turn, wheel to come closer ----

const camera = { yaw: 0.35, pitch: 0.1, distance: 46 };
const target = [0, LIFT * 0.62, 0];
function cameraBasis() {
  // Keep the camera at least 2 units above the water.
  const maxPitch = Math.asin(Math.min(0.95, (target[1] - 2) / camera.distance));
  camera.pitch = Math.min(Math.max(camera.pitch, -0.6), maxPitch);
  const cp = Math.cos(camera.pitch);
  const forward = [-Math.sin(camera.yaw) * cp, Math.sin(camera.pitch), -Math.cos(camera.yaw) * cp];
  const position = target.map((x, k) => x - forward[k] * camera.distance);
  const right = normalize(cross(forward, [0, 1, 0]));
  const up = cross(right, forward);
  return { position, forward, right, up };
}
function cross(a, b) {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
function normalize(v) {
  const l = Math.hypot(...v) || 1;
  return v.map((x) => x / l);
}

let dragging = null;
canvas.addEventListener('pointerdown', (event) => {
  dragging = { x: event.clientX, y: event.clientY };
  canvas.setPointerCapture(event.pointerId);
});
canvas.addEventListener('pointermove', (event) => {
  if (!dragging) return;
  camera.yaw -= (event.clientX - dragging.x) * 0.005;
  camera.pitch += (event.clientY - dragging.y) * 0.004;
  dragging = { x: event.clientX, y: event.clientY };
});
canvas.addEventListener('pointerup', () => (dragging = null));
canvas.addEventListener('wheel', (event) => {
  event.preventDefault();
  camera.distance = Math.min(Math.max(camera.distance * Math.exp(event.deltaY * 0.001), 18), 90);
}, { passive: false });
window.addEventListener('keydown', (event) => {
  if (event.target instanceof HTMLInputElement) return;
  if (event.key === ']') loadPhoto(photoIndex + 1);
  else if (event.key === '[') loadPhoto(photoIndex - 1);
  else if (event.key === '2' || event.key === '3') setHoleCount(Number(event.key));
});

// ---- Controls ----

for (const input of document.querySelectorAll('[data-param]')) {
  const key = input.dataset.param;
  const output = input.parentElement.querySelector('output');
  input.value = params[key];
  const show = () => {
    params[key] = Number(input.value);
    if (output) output.textContent = input.value;
    if (key === 'holes') setHoleCount(params.holes);
    if (key === 'renderScale') resize();
  };
  input.addEventListener('input', show);
  if (output) output.textContent = input.value;
}
document.querySelector('#next-photo').addEventListener('click', () => loadPhoto(photoIndex + 1));

// ---- Frame ----

function resize() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.max(1, Math.round(canvas.clientWidth * dpr * params.renderScale));
  canvas.height = Math.max(1, Math.round(canvas.clientHeight * dpr * params.renderScale));
}
window.addEventListener('resize', resize);
resize();

const FOV = 0.9; // 2 tan(half the vertical field of view)
const waterData = new Float32Array(24);
// Viscosity (world units^2 a second): see water-shaders.js stepWater.
const VISCOSITY = 0.02;
let waterStarted = false;
const renderData = new Float32Array(76);
const fpsLabel = document.querySelector('#fps');
let last = performance.now();
let start = last;
let frames = 0;
let fpsAt = last;

function frame(now) {
  const dt = Math.min((now - last) / 1000, 0.05);
  last = now;
  holes.fitFrame(1, FIT_DISTANCE, FIT_FOV, true);
  holes.advance(dt * TIME_SCALE * params.speed);

  const bodies = holes.sceneBodies().map((b) => (b[3] > 0 ? [b[0], b[1] + LIFT, b[2], b[3]] : [0, -1000, 0, 0]));
  // The water feels each hole as it grows in (sceneBodies' w is 0.43 m while grown).
  const masses = bodies.map((b) => b[3] / LENSING_PER_MASS);
  const disks = holes.disks();

  // Water steps.
  const steps = Math.max(1, Math.ceil(dt / MAX_WATER_STEP));
  const origin = [target[0] - GRID_SIZE / 2, target[2] - GRID_SIZE / 2];
  waterData.set([origin[0], origin[1], GRID_SIZE, GRID, dt / steps, params.waveSpeed, params.damping, params.lift], 0);
  bodies.forEach((b, i) => waterData.set([b[0], b[1], b[2], masses[i]], 8 + i * 4));
  // The pull's mean height over the lake (water-shaders.js eqAt), on a coarse grid.
  let meanLift = 0;
  const SAMPLES = 24;
  for (let i = 0; i < SAMPLES; i++) {
    for (let j = 0; j < SAMPLES; j++) {
      const x = origin[0] + ((i + 0.5) / SAMPLES) * GRID_SIZE;
      const z = origin[1] + ((j + 0.5) / SAMPLES) * GRID_SIZE;
      bodies.forEach((b, k) => {
        if (masses[k] > 0) meanLift += (params.lift * masses[k]) / Math.hypot(x - b[0], z - b[2], Math.max(b[1], 1));
      });
    }
  }
  meanLift /= SAMPLES * SAMPLES;
  waterData.set([meanLift, VISCOSITY, waterStarted ? 0 : 1, 0], 20);
  waterStarted = true;
  device.queue.writeBuffer(waterUniforms, 0, waterData);

  // The highest the water can stand, for the ray test (the mounds overshoot a little as they move).
  let maxHeight = 0;
  bodies.forEach((b, i) => {
    if (masses[i] > 0) maxHeight += (params.lift * masses[i]) / Math.max(b[1], 1);
  });
  maxHeight = maxHeight * 1.6 + params.ambient * 1.2 + 0.1;

  const cam = cameraBasis();
  const aspect = canvas.width / Math.max(canvas.height, 1);
  const azimuthSpan = Math.PI * 0.75;
  const photoAspect = photo.width / Math.max(photo.height, 1);
  const elevationSpan = Math.min(azimuthSpan / photoAspect, Math.PI * 0.45);
  // Mip level: the pixel's angle over the photo texel's.
  const baseLod = Math.log2(Math.max((FOV / canvas.height) / (azimuthSpan / photo.width), 1e-3));
  renderData.set([canvas.width, canvas.height, (now - start) / 1000, FOV], 0);
  renderData.set([...cam.position, aspect], 4);
  renderData.set([...cam.forward, params.lift], 8);
  renderData.set([...cam.right, params.ambient], 12);
  renderData.set([...cam.up, photoAspect], 16);
  bodies.forEach((b, i) => renderData.set(b, 20 + i * 4));
  disks.diskOrientations.forEach((q, i) => renderData.set(q, 32 + i * 4));
  renderData.set([...disks.diskTide, 0], 44);
  renderData.set([...disks.diskTideAngle, 0], 48);
  renderData.set([...disks.diskFlare, 0], 52);
  renderData.set([...disks.diskFlareRadius, 0], 56);
  renderData.set([origin[0], origin[1], GRID_SIZE, maxHeight], 60);
  renderData.set([azimuthSpan, elevationSpan, baseLod, params.ambient], 64);
  renderData.set([params.mirror, params.glow, params.reflect, meanLift], 68);
  renderData.set([...masses, Number(new URLSearchParams(location.search).get('debug') || 0)], 72);
  device.queue.writeBuffer(renderUniforms, 0, renderData);

  const encoder = device.createCommandEncoder();
  for (let s = 0; s < steps; s++) {
    const pass = encoder.beginComputePass();
    pass.setPipeline(waterPipeline);
    pass.setBindGroup(0, waterBindings[current]);
    pass.dispatchWorkgroups(GRID / 8, GRID / 8);
    pass.end();
    current = 1 - current;
  }
  const pass = encoder.beginRenderPass({
    colorAttachments: [{ view: context.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }],
  });
  pass.setPipeline(renderPipeline);
  pass.setBindGroup(0, renderBindings[current]);
  pass.draw(3);
  pass.end();
  device.queue.submit([encoder.finish()]);

  frames++;
  if (now - fpsAt > 500) {
    fpsLabel.textContent = `${Math.round((frames * 1000) / (now - fpsAt))} fps · ${canvas.width}×${canvas.height}`;
    frames = 0;
    fpsAt = now;
  }
  requestAnimationFrame(frame);
}

window.__water = { params, camera, holes: () => holes, scale: SCENE_SCALE };
loadPhoto(photoIndex);
requestAnimationFrame(frame);
