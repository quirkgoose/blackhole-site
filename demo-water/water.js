// Water prototype: a lake on a small planet, under a sky where the web app's black holes (src/three-body.js)
// roam far off. The lake mirrors that sky, and the holes' changing pull sets it sloshing
// (water-shaders.js explains the model).
import { createThreeBody, SCENE_SCALE } from './src/three-body.js';
import { backgroundCatalog } from './src/catalog.js';
import { renderShader, waterShader } from './water-shaders.js';

// The holes' box: the sim's 360-degree cube (fitFrame with cube), fitted for this distance and field of
// view (scene units).
const FIT_DISTANCE = 34;
// A roomy box, so the holes meet now and then rather than at once.
const FIT_FOV = 0.9;
// The planet: PLANET_DISTANCE from the box's middle, which stands PLANET_ELEVATION (radians) above its
// horizon, toward -z. Its up is the holes' +y. Every ray into the sky starts here; the planet is far too
// small to see from there, so none comes back to it.
const PLANET_DISTANCE = 46;
const PLANET_ELEVATION = 0.36;
const PLANET = [0, -PLANET_DISTANCE * Math.sin(PLANET_ELEVATION), PLANET_DISTANCE * Math.cos(PLANET_ELEVATION)];
// Simulation time units a second, as the app.
const TIME_SCALE = 0.2;
const LENSING_PER_MASS = 0.43;
// The lake (its own units, the water level at y = 0): a round lake LAKE_RADIUS across its middle, on a
// GRID-cell height grid just covering it. The eye stands EYE_HEIGHT above the water, EYE_FROM_SHORE in from
// the near shore, facing the holes.
const LAKE_RADIUS = 60;
const GRID = 512;
const GRID_SIZE = LAKE_RADIUS * 2;
const EYE_HEIGHT = 2.5;
const EYE_FROM_SHORE = 8;
const MAX_WATER_STEP = 0.004;
// The holes' pull at the planet tips the lake by its sideways change: the pull less its average over the
// last SLOW time units (a steady pull tips nothing the water has not long settled to), relative to its
// size, times params.tide (rise per unit of lake per unit of relative change).
const SLOW = 2;
const TILT_SMOOTHING = 0.6;
const MAX_SLOPE = 0.008;

const params = {
  holes: 3,
  tide: 0.15, // the lake's slope per unit of relative change in the pull
  waveSpeed: 8, // lake units a second (slower: the lake's short waves no longer shiver)
  damping: 0.35,
  ambient: 0.008, // swell height
  mirror: 0.12, // reflectance straight on (real water 0.02)
  reflect: 0.9, // reflected light's brightness (1: physical)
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
// The height grid in 32-bit floats where they can be filtered: in 16 bits a height of half a unit (the
// tilted level at the shore) is kept only to a few ten-thousandths, and the surface's slope flickered from
// frame to frame by that much (a fine tremor in the reflection, on top of the sloshing).
const float32Filterable = adapter.features.has('float32-filterable');
const device = await adapter.requestDevice({ requiredFeatures: float32Filterable ? ['float32-filterable'] : [] });
const HEIGHT_FORMAT = float32Filterable ? 'rgba32float' : 'rgba16float';
const context = canvas.getContext('webgpu');
const format = navigator.gpu.getPreferredCanvasFormat();
context.configure({ device, format, alphaMode: 'opaque' });

// ---- Textures ----

const heightTextures = [0, 1].map(() =>
  device.createTexture({
    size: [GRID, GRID],
    format: HEIGHT_FORMAT,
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

const waterModule = device.createShaderModule({ code: waterShader.replace('rgba16float', HEIGHT_FORMAT) });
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

const waterUniforms = device.createBuffer({ size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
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

// The holes drawn small, as if far off over the lake (as the Mac app's water view).
const HOLE_SIZE = 0.6;
let holes = createThreeBody(Math.random, params.holes);
holes.setSizeScale(HOLE_SIZE);
function setHoleCount(count) {
  params.holes = count;
  if (holes.setCount) holes.setCount(count);
  else holes = createThreeBody(Math.random, count);
  holes.setSizeScale(HOLE_SIZE);
}

// ---- Camera: stands on the shore; drag to look round, wheel to zoom ----

// A wide view facing -z (toward the holes), as the Mac app's, the whole box in it with sky round it (wider
// on a portrait screen, so the box still fits across): dragging turns it, tipping up from the horizon
// (pitch 0: the water fills at most the lower half) to MAX_PITCH, and MAX_YAW either way. The wheel zooms.
const MAX_PITCH = 0.6;
const MAX_YAW = 0.9;
// It starts with the horizon a quarter of the way up the screen (HORIZON_SHARE): water below, sky above
// (the screen spans fov in tangent, top to bottom).
const HORIZON_SHARE = 0.25;
const BASE_FOV = 1.0;
const baseFov = () => BASE_FOV * Math.max(1, 0.75 / (innerWidth / Math.max(innerHeight, 1)));
const camera = { yaw: 0, pitch: Math.atan((0.5 - HORIZON_SHARE) * baseFov()), fov: baseFov() };
const eye = [0, EYE_HEIGHT, LAKE_RADIUS - EYE_FROM_SHORE];
function cameraBasis() {
  camera.pitch = Math.min(Math.max(camera.pitch, 0), MAX_PITCH);
  camera.yaw = Math.min(Math.max(camera.yaw, -MAX_YAW), MAX_YAW);
  const cp = Math.cos(camera.pitch);
  const forward = [-Math.sin(camera.yaw) * cp, Math.sin(camera.pitch), -Math.cos(camera.yaw) * cp];
  const right = normalize(cross(forward, [0, 1, 0]));
  const up = cross(right, forward);
  return { position: eye, forward, right, up };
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
  camera.yaw -= (event.clientX - dragging.x) * 0.0035 * camera.fov;
  camera.pitch += (event.clientY - dragging.y) * 0.0035 * camera.fov;
  dragging = { x: event.clientX, y: event.clientY };
});
canvas.addEventListener('pointerup', () => (dragging = null));
canvas.addEventListener('wheel', (event) => {
  event.preventDefault();
  camera.fov = Math.min(Math.max(camera.fov * Math.exp(event.deltaY * 0.001), 0.3), 2.2);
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

const waterData = new Float32Array(16);
// Viscosity (lake units^2 a second): see water-shaders.js stepWater.
const VISCOSITY = 0.4; // damps the short waves the shore throws back
let waterStarted = false;
const renderData = new Float32Array(76);
const fpsLabel = document.querySelector('#fps');
let last = performance.now();
let start = last;
let frames = 0;
let fpsAt = last;
// The pull's slow average (sideways x, z, and its size).
let slowPull = null;
let lastTilt = [0, 0];
const debugView = Number(new URLSearchParams(location.search).get('debug') || 0);

// The holes' pull at the planet (simulation units, G = 1): sum m d / |d|^3.
function pullAtPlanet(bodies, masses) {
  const at = PLANET.map((x) => x / SCENE_SCALE);
  const pull = [0, 0, 0];
  bodies.forEach((b, i) => {
    if (!(masses[i] > 0)) return;
    const d = [b[0] / SCENE_SCALE - at[0], b[1] / SCENE_SCALE - at[1], b[2] / SCENE_SCALE - at[2]];
    const r = Math.hypot(...d);
    for (let k = 0; k < 3; k++) pull[k] += (masses[i] * d[k]) / (r * r * r);
  });
  return pull;
}

function frame(now) {
  const dt = Math.min((now - last) / 1000, 0.05);
  last = now;
  const simDt = dt * TIME_SCALE * params.speed;
  holes.fitFrame(1, FIT_DISTANCE, FIT_FOV, true);
  holes.advance(simDt);

  const bodies = holes.sceneBodies().map((b) => (b[3] > 0 ? b : [0, 0, 5000, 0]));
  const masses = bodies.map((b) => b[3] / LENSING_PER_MASS);
  const disks = holes.disks();

  // The lake's slope: the pull's sideways change at the planet, relative to the pull.
  const pull = pullAtPlanet(bodies, masses);
  const size = Math.hypot(...pull);
  if (!slowPull) slowPull = [pull[0], pull[2], size];
  const blend = 1 - Math.exp(-simDt / SLOW);
  slowPull = [slowPull[0] + (pull[0] - slowPull[0]) * blend, slowPull[1] + (pull[2] - slowPull[1]) * blend, slowPull[2] + (size - slowPull[2]) * blend];
  const scale = params.tide / Math.max(slowPull[2], 1e-6);
  // Water stands higher where the pull points (the slope rises toward it).
  // Followed smoothly and capped: a sudden change (a merger, a hole swinging past) set the lake rocking.
  let target = [(pull[0] - slowPull[0]) * scale, (pull[2] - slowPull[1]) * scale];
  const targetSize = Math.hypot(...target);
  if (targetSize > MAX_SLOPE) target = target.map((x) => (x * MAX_SLOPE) / targetSize);
  const follow = 1 - Math.exp(-simDt / TILT_SMOOTHING);
  const tilt = [lastTilt[0] + (target[0] - lastTilt[0]) * follow, lastTilt[1] + (target[1] - lastTilt[1]) * follow];
  lastTilt = tilt;

  // Water steps.
  const steps = Math.max(1, Math.ceil(dt / MAX_WATER_STEP));
  const origin = [-GRID_SIZE / 2, -GRID_SIZE / 2];
  waterData.set([origin[0], origin[1], GRID_SIZE, GRID], 0);
  waterData.set([dt / steps, params.waveSpeed, params.damping, VISCOSITY], 4);
  waterData.set([tilt[0], tilt[1], 0, 0], 8);
  waterData.set([LAKE_RADIUS, waterStarted ? 0 : 1, 0, 0], 12);
  waterStarted = true;
  device.queue.writeBuffer(waterUniforms, 0, waterData);

  // The highest the water can stand, for the ray test (the slope at the shore, overshooting as it sloshes).
  const maxHeight = Math.hypot(...tilt) * LAKE_RADIUS * 2.5 + params.ambient * 1.2 + 0.3;

  const cam = cameraBasis();
  const aspect = canvas.width / Math.max(canvas.height, 1);
  // The photo spans the sky the resting view sees across, its height in proportion.
  const restFov = baseFov();
  const azimuthSpan = Math.min(2 * Math.atan(0.5 * restFov * aspect), Math.PI * 1.5);
  const photoAspect = photo.width / Math.max(photo.height, 1);
  const elevationSpan = Math.min(azimuthSpan / photoAspect, Math.PI * 0.45);
  // Mip level: the pixel's angle over the photo texel's.
  const baseLod = Math.log2(Math.max((camera.fov / canvas.height) / (azimuthSpan / photo.width), 1e-3));
  renderData.set([canvas.width, canvas.height, (now - start) / 1000, camera.fov], 0);
  renderData.set([...cam.position, aspect], 4);
  renderData.set([...cam.forward, 0], 8);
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
  renderData.set([params.mirror, params.glow, params.reflect, LAKE_RADIUS], 68);
  renderData.set([...PLANET, debugView], 72);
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

window.__water = { params, camera, holes: () => holes, scale: SCENE_SCALE, slope: () => lastTilt };
loadPhoto(photoIndex);
requestAnimationFrame(frame);
