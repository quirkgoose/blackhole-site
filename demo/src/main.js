// Web port of the Blackhole macOS renderer (BlackHoleMetalRenderer.swift) for the single-background,
// single-black-hole mode. Camera, hover path, frame offset, scene pacing, interpolation and dynamic
// render scale follow the Swift code; see the comments that name each native function.

import { sceneShader, compositeShader } from './shaders.js';
import { backgroundCatalog, backgroundTelescopes } from './catalog.js';
import { languages, setLanguage, t, translatePage } from './i18n.js';
import { createThreeBody, SCENE_SCALE, DISK_OUTER_RADII } from './three-body.js';
import { createGravitySound } from './gravity-sound.js';
import { createGas, MAX_GAS_PARTICLES } from './gas.js';

// ---------------------------------------------------------------------------------------------------
// Settings (SettingsStore.swift)

const PRESETS = {
  // single-medium-save, shown as "Light": cheaper frames (a smaller scene texture, fewer noise octaves,
  // longer ray steps) at the full frame rate. The native preset renders 30 scenes a second and fills in
  // between by reprojection, which the moving holes of the 2- and 3-hole scenes cannot use: there it
  // showed fewer frames than Medium.
  light: { id: 'single-medium-save', label: 'Light', renderScale: 0.75, traceSteps: 246, stepSize: 0.104, diskNoiseLod: 3, baseSceneTargetFPS: 60 },
  // single-medium, shown as "Medium"
  medium: { id: 'single-medium', label: 'Medium', renderScale: 1.0, traceSteps: 300, stepSize: 0.1, diskNoiseLod: 5, baseSceneTargetFPS: 60 },
};

// SimulationSettings.defaults / savedHighVisualTuning (identical for both single presets).
const DISK = {
  diskHeight: 0.83,
  diskInnerRadius: 3.3,
  diskOuterRadius: 15.0,
  diskLit: 0.39,
  diskDensityV: 4.6,
  diskDensityH: 4.1,
  diskNoiseScale: 1.85,
  diskSpeed: 0.44,
  diskRotationReversed: true,
  // amber-classic swatches at the CGGradient locations the native color map uses.
  swatches: [0xfff3d4, 0xffdb8b, 0xffb660, 0xff7928, 0x992311, 0x14060b],
  swatchLocations: [0, 0.16, 0.34, 0.56, 0.82, 1],
};

const CAMERA_DISTANCE = 15.0;
const CAMERA_FOV_SCALE = 1.0;
// SimulationSettings.defaults.cameraZoom; the wheel and pinch change settings.cameraZoom within 0.32...3.0.
const DEFAULT_CAMERA_ZOOM = 1.89;
const TARGET_FPS = 60;

const params = new URLSearchParams(location.search);
// Phones and tablets: a 4096-wide sky (32 MB) instead of 8192 (128 MB), so the tab is not killed for
// memory, and the smaller download of each background.
const HANDHELD = matchMedia('(pointer: coarse)').matches && Math.min(screen.width, screen.height) < 1100;
const STORAGE_KEY = 'blackhole-web-settings-v1';

function loadSettings() {
  const defaults = {
    preset: 'light',
    autoHoverEnabled: true,
    // Follow mode: the hole glides after the pointer, and the pointer's spot sets the viewing angle
    // (DesktopModeController's follow-mouse option). Takes precedence over hover and manual control.
    followPointer: false,
    // How many black holes (1: the single hole; 2 or 3: holes pulling on each other, three-body.js), and
    // the view: 'sky' (the 360-degree sky around the hole) or 'fixed' (the photo flat behind it, turned
    // to fill the screen).
    holeCount: 1,
    view: 'sky',
    // The holes' gravity as a deep-sea drone (gravity-sound.js); starts on the first click or key.
    sound: false,
    // Gas torn off the disks in three-body mode (gas.js).
    gas: true,
    hoverAngleLocked: true,
    hoverSpeed: 0.6,
    backgroundBrightness: 1.0,
    fixedBackgroundID: 'pillars-of-creation',
    hudVisible: false,
    photoInfoVisible: true,
    language: 'en',
    cameraZoom: DEFAULT_CAMERA_ZOOM,
  };
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
  } catch {
    saved = {};
  }
  const s = { ...defaults, ...saved };
  if (params.has('preset')) s.preset = params.get('preset');
  if (params.has('bg')) s.fixedBackgroundID = params.get('bg');
  if (params.has('hover')) s.autoHoverEnabled = params.get('hover') !== '0';
  if (params.has('follow')) s.followPointer = params.get('follow') !== '0';
  // Saved before the hole count and view were separate: three-body meant three holes over the photo, and
  // follow mode the photo too.
  if (saved.threeBody) Object.assign(s, { holeCount: 3, view: 'fixed' });
  if (s.followPointer) s.view = 'fixed';
  delete s.threeBody;
  if (params.has('three') && params.get('three') !== '0') Object.assign(s, { holeCount: 3, view: 'fixed' });
  if (params.has('holes')) s.holeCount = Number(params.get('holes'));
  if (params.has('view')) s.view = params.get('view');
  s.holeCount = [1, 2, 3].includes(Number(s.holeCount)) ? Number(s.holeCount) : 1;
  if (s.view !== 'fixed') s.view = 'sky';
  // Follow mode moves the one hole; several holes move by themselves.
  if (s.holeCount > 1) s.followPointer = false;
  if (params.has('lang')) s.language = params.get('lang');
  if (!languages.includes(s.language)) s.language = 'en';
  if (!PRESETS[s.preset]) s.preset = 'light';
  if (!backgroundCatalog.some((b) => b.id === s.fixedBackgroundID)) s.fixedBackgroundID = 'pillars-of-creation';
  s.hoverSpeed = clamp(Number(s.hoverSpeed) || 1, 0.2, 4.0);
  s.backgroundBrightness = clamp(Number(s.backgroundBrightness) || 1, 0.35, 1.8);
  s.cameraZoom = clamp(Number(s.cameraZoom) || DEFAULT_CAMERA_ZOOM, 0.32, 3.0);
  return s;
}

const settings = loadSettings();
setLanguage(settings.language);
function saveSettings() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Private mode: settings just don't persist.
  }
}

// ---------------------------------------------------------------------------------------------------
// Small math helpers

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}
function lerp(a, b, t) {
  return a + (b - a) * t;
}
function sub(a, b) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}
function cross(a, b) {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
function len(a) {
  return Math.hypot(a[0], a[1], a[2]);
}
function normalized(a) {
  const l = len(a);
  return l > 0 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 0];
}
function wrapUnit(v) {
  const w = v - Math.floor(v);
  return w < 0 ? w + 1 : w;
}

// ---------------------------------------------------------------------------------------------------
// DOM

const canvas = document.getElementById('scene');
const hud = document.getElementById('hud');
const splash = document.getElementById('splash');
const loadBadge = document.getElementById('load-badge');
const errorBox = document.getElementById('error');
const dock = document.getElementById('dock');

// Fades the splash out, then removes it so its pulsing mark stops compositing over the scene.
function hideSplash() {
  splash.classList.add('gone');
  setTimeout(() => (splash.hidden = true), 700);
}

function showError(message) {
  errorBox.hidden = false;
  errorBox.querySelector('.error-text').textContent = message;
  hideSplash();
}

// ---------------------------------------------------------------------------------------------------
// Renderer state (fields of BlackHoleMetalRenderer)

const state = {
  cameraYaw: 0,
  cameraPitch: 0.04,
  manualFrameOffset: [0, 0],
  manualFrameTarget: [0, 0],
  hoverFrameAnchor: null,
  hoverYawOffset: 0,
  hoverPitchOffset: 0,
  hoverClock: 0,
  hoverLockedPitch: 0.04,
  autoHoverPhase: Math.random() * Math.PI * 2,
  cameraRoll: 0,
  // Follow mode: pointer target in view units (-0.5...0.5 from the centre, +y up), the eased hole offset,
  // and a sideways lean from the pointer's horizontal speed.
  pointerTarget: [0, 0],
  followOffset: [0, 0],
  followLean: 0,
  lastPointerSample: null,
  lastFollowUpdate: 0,
  diskRotationDirection: DISK.diskRotationReversed ? -1 : 1,
  diskPhaseOffset: 0,
  paused: false,
  sceneTime: 0,
  lastTimestamp: 0,
  lastSceneCamera: null,
  backgroundLongitudeOffset: 0,
  // scene pacing / history
  sceneInterpolationAccumulator: 0,
  sceneHistoryInvalidated: true,
  sceneHistoryValidCount: 0,
  currentSceneHistoryIndex: 0,
  sceneHistoryCameras: [null, null],
  renderNextSceneWithoutTimeAdvance: true,
  dynamicSceneRenderScale: 1.0,
  lastDynamicSceneScaleChangeFrame: 0,
  drawFrameIndex: 0,
};

// ?bench=1: measures display fps and scene GPU time per preset and render scale, then POSTs the
// results to the dev server (server.mjs prints them). Used for the performance write-up.
const bench = { fixedScale: null, collecting: false, gpuSamples: [], frames: 0, sceneFrames: 0 };

const stats = {
  fps: TARGET_FPS,
  sceneFps: 30,
  onePercentLowFps: TARGET_FPS,
  frameMs: 0,
  gpuMs: 0,
  sceneGpuMs: 0,
  sceneRateWindowStart: 0,
  sceneRateWindowCount: 0,
  frameTimeHistory: [],
  lastSkyTimings: null,
  gpuTimingSource: 'none',
};
window.__bhStats = stats;
window.__bhState = state;
window.__bhSettings = settings;

function preset() {
  return PRESETS[settings.preset];
}
function isMediumSave() {
  return settings.preset === 'light';
}

function baseHoverAngles(hoverTime) {
  const p = state.autoHoverPhase;
  const yaw = p + hoverTime * 0.055 + Math.sin(hoverTime * 0.032 + p * 0.33) * 0.045;
  // Several holes in the 360-degree view: the camera also rises well above and dips well below their
  // plane (up to about 60 degrees), slowly, so their arrangement in depth shows from every side.
  const amplitude = orbitView() ? 0.9 : 0.34;
  const pitch = 0.04 + Math.sin(hoverTime * 0.078 + p * 0.7) * amplitude + Math.sin(hoverTime * 0.029 - p * 0.38) * 0.08;
  return { yaw, pitch };
}

// The 360-degree view of several holes, where the camera circles them.
function orbitView() {
  return multiHole() && settings.view === 'sky';
}
// How far the camera may tip above or below: further when circling several holes, but never so far that
// the top or bottom of the view reaches the sky's poles (where the panorama pinches to a point): the
// view's half height above the pitch stays POLE_MARGIN short of straight up or down.
const POLE_MARGIN = 0.2;
function pitchLimit() {
  const fov = orbitView() ? state.orbitFov || threeBodyFovScale() : effectiveFovScale();
  const poles = Math.PI / 2 - POLE_MARGIN - Math.atan(0.5 * fov);
  return Math.max(0.2, Math.min(orbitView() ? 1.15 : 0.58, poles));
}
// The drag's limit: a little past the hover's for one hole, never past the poles' (pitchLimit).
function dragPitchLimit() {
  const fov = orbitView() ? state.orbitFov || threeBodyFovScale() : effectiveFovScale();
  return Math.max(0.2, Math.min(Math.max(0.72, pitchLimit()), Math.PI / 2 - POLE_MARGIN - Math.atan(0.5 * fov)));
}

function alignCameraToCurrentAutoHoverStart() {
  if (!settings.autoHoverEnabled) return;
  state.hoverFrameAnchor = null;
  state.hoverYawOffset = 0;
  state.hoverPitchOffset = 0;
  const target = baseHoverAngles(state.hoverClock);
  state.cameraYaw = target.yaw;
  state.cameraPitch = settings.hoverAngleLocked ? state.hoverLockedPitch : clamp(target.pitch, -pitchLimit(), pitchLimit());
}

function continueHoverFromCurrentView() {
  const target = baseHoverAngles(state.hoverClock);
  state.hoverFrameAnchor = [...state.manualFrameOffset];
  state.hoverLockedPitch = clamp(state.cameraPitch, -pitchLimit(), pitchLimit());
  state.hoverYawOffset = state.cameraYaw - target.yaw;
  state.hoverPitchOffset = state.cameraPitch - target.pitch;
}

function invalidateSceneCaches() {
  state.sceneHistoryInvalidated = true;
  state.sceneHistoryCameras = [null, null];
}

function effectiveCameraDistance() {
  const zoomOut = Math.max(settings.cameraZoom - 1, 0);
  const zoomIn = Math.max(1 - settings.cameraZoom, 0);
  return CAMERA_DISTANCE * clamp(1 + zoomOut * 0.24 - zoomIn * 0.16, 0.76, 1.48);
}

function effectiveFovScale() {
  const zoomOut = Math.max(settings.cameraZoom - 1, 0);
  const zoomIn = Math.max(1 - settings.cameraZoom, 0);
  return CAMERA_FOV_SCALE * clamp(1 + zoomOut * 0.62 - zoomIn * 0.46, 0.56, 2.26);
}

function autoHoverFrameOffset(t) {
  // autoHoverFrameMode "roaming" (default)
  const p = state.autoHoverPhase;
  return [Math.sin(t * 0.023 + p * 0.41) * 0.18, Math.cos(t * 0.031 - p * 0.27) * 0.14];
}

function easedManualFrameOffset(dt) {
  const gx = state.manualFrameTarget[0] - state.manualFrameOffset[0];
  const gy = state.manualFrameTarget[1] - state.manualFrameOffset[1];
  if (gx * gx + gy * gy < 1e-8) {
    state.manualFrameOffset = [...state.manualFrameTarget];
  } else {
    const k = Math.min(1, Math.max(dt, 0) * 9);
    state.manualFrameOffset = [state.manualFrameOffset[0] + gx * k, state.manualFrameOffset[1] + gy * k];
  }
  return [...state.manualFrameOffset];
}

function cameraFromAngles(yaw, pitch, distance) {
  const cosPitch = Math.cos(pitch);
  const cameraPosition = [Math.sin(yaw) * cosPitch * distance, Math.sin(pitch) * distance, Math.cos(yaw) * cosPitch * distance];
  const forward = normalized([-cameraPosition[0], -cameraPosition[1], -cameraPosition[2]]);
  let right = cross(forward, [0, 1, 0]);
  right = len(right) < 0.0001 ? [1, 0, 0] : normalized(right);
  const up = normalized(cross(right, forward));
  return { cameraPosition, forward, right, up };
}

// buildScene (orbit hover / manual control)
function buildScene(dt) {
  const distance = effectiveCameraDistance();
  const hoverActive = settings.autoHoverEnabled;
  if (hoverActive) state.hoverClock += Math.max(dt, 0) * 1.15 * settings.hoverSpeed;
  const orbitHoverTime = state.hoverClock;
  const orbitFrameOffset = autoHoverFrameOffset(orbitHoverTime);
  if (hoverActive) state.hoverPitchOffset *= Math.exp(-Math.max(dt, 0) / 12);
  const baseHover = baseHoverAngles(orbitHoverTime);
  const autoHoverYaw = baseHover.yaw + state.hoverYawOffset;
  const autoHoverPitch = settings.hoverAngleLocked ? state.hoverLockedPitch : baseHover.pitch + state.hoverPitchOffset;
  const smoothing = 1 - Math.exp(-dt * 2.0);

  if (multiHole() && settings.view === 'fixed') return buildThreeBodyScene(dt);
  if (!multiHole()) gravitySound.update(null, THREE_BODY_TIME_SCALE);
  if (settings.followPointer && !multiHole()) return buildFollowScene(dt, distance);
  if (hoverActive) {
    const targetPitch = clamp(autoHoverPitch, -pitchLimit(), pitchLimit());
    state.cameraYaw += (autoHoverYaw - state.cameraYaw) * smoothing;
    state.cameraPitch += (targetPitch - state.cameraPitch) * smoothing;
  } else {
    // Zooming out widens the view: the camera tips back from the poles.
    const limit = dragPitchLimit();
    state.cameraPitch += (clamp(state.cameraPitch, -limit, limit) - state.cameraPitch) * smoothing;
  }
  state.cameraRoll *= Math.exp(-Math.max(dt, 0) / 0.5);
  const camera = applyRoll(cameraFromAngles(state.cameraYaw, state.cameraPitch, distance), state.cameraRoll);
  // Several holes in the 360-degree view: the camera circles them (in their cube, three-body.js fitFrame)
  // as it circles the one hole, so they are seen from every side with the sky behind.
  if (multiHole()) {
    const orbit = applyRoll(cameraFromAngles(state.cameraYaw, state.cameraPitch, THREE_BODY_ORBIT_DISTANCE), state.cameraRoll);
    return buildThreeBodyScene(dt, orbit);
  }
  camera.frameOffset = hoverActive ? (state.hoverFrameAnchor ? [...state.hoverFrameAnchor] : orbitFrameOffset) : easedManualFrameOffset(dt);
  return camera;
}

// Three-body mode: a fixed front view twice as far back, so the walls in three-body.js line up with the
// edges of the photo; the holes move, the camera does not.
let threeBody = createThreeBody(Math.random, Math.max(settings.holeCount, 2));
let gas = createGas();
// Two or three holes run in three-body.js; one is the single hole.
const multiHole = () => settings.holeCount > 1;
const photoLayoutWanted = () => settings.view === 'fixed';
const gravitySound = createGravitySound();
const THREE_BODY_CAMERA_DISTANCE = CAMERA_DISTANCE * 2;
const FIXED_VIEW_HOLE_SIZE = 0.5;
// The fixed view as through a long telephoto lens: the camera FIXED_VIEW_TELEPHOTO times farther back with
// a field of view that much narrower, so the holes' box fills the frame as before (and they move and merge
// as before) but near and far holes look alike in size (no wide-angle stretching toward the edges). The
// photo lies at infinity, so seen from farther back the lensing round each hole spreads wider in
// proportion to the hole (the Einstein radius goes as one over the square root of the distance).
const FIXED_VIEW_TELEPHOTO = 4;
// The 360-degree view's camera circles the holes' cube from farther back, so the cube's near face still
// fits on screen (three-body.js CUBE_FILL).
const THREE_BODY_ORBIT_DISTANCE = CAMERA_DISTANCE * 3;
// Zoom changes the field of view only, relative to the default zoom (field of view 1 there).
function threeBodyFovScale() {
  const zoomOut = Math.max(settings.cameraZoom - 1, 0);
  const zoomIn = Math.max(1 - settings.cameraZoom, 0);
  const factor = clamp(1 + zoomOut * 0.62 - zoomIn * 0.46, 0.56, 2.26);
  return (CAMERA_FOV_SCALE * factor) / (1 + (DEFAULT_CAMERA_ZOOM - 1) * 0.62);
}
// Grabbing a hole. The shader's camera (buildThreeBodyScene): rayDir = forward - right * x * fov + up * y *
// fov (x and y centred, x times aspect). On screen the camera's right is on the left, and its up toward
// the bottom: the composite pass shows the scene texture flipped vertically.
function threeBodyScreenPoint(position) {
  const rect = canvas.getBoundingClientRect();
  const camera = state.threeBodyCamera || { cameraPosition: [0, 0, THREE_BODY_CAMERA_DISTANCE * FIXED_VIEW_TELEPHOTO], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0] };
  const d = [0, 1, 2].map((k) => position[k] - camera.cameraPosition[k]);
  const depth = Math.max(dot3(d, camera.forward), 1e-3);
  const fov = camera.fovScale || threeBodyFovScale();
  const aspect = rect.width / Math.max(rect.height, 1);
  const x = -dot3(d, camera.right) / depth / fov;
  const y = dot3(d, camera.up) / depth / fov;
  return { x: rect.left + (x / aspect + 0.5) * rect.width, y: rect.top + (0.5 + y) * rect.height, depth, fov, rect, camera };
}
function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}
// The hole under the pointer (within a generous radius around its shadow), or -1.
function threeBodyHoleAt(clientX, clientY) {
  let best = -1;
  let bestDistance = Infinity;
  threeBody.sceneBodies().forEach((body, i) => {
    if (!(body[3] > 0)) return;
    const point = threeBodyScreenPoint(body);
    const shadow = ((2.6 * body[3]) / point.depth / point.fov) * point.rect.height;
    const distance = Math.hypot(clientX - point.x, clientY - point.y);
    if (distance < Math.max(36, shadow * 3) && distance < bestDistance) {
      best = i;
      bestDistance = distance;
    }
  });
  return best;
}
// The scene point under the pointer at hole `index`'s depth.
function threeBodyPointerTarget(index, clientX, clientY) {
  const body = threeBody.sceneBodies()[index];
  const { depth, fov, rect, camera } = threeBodyScreenPoint(body);
  const aspect = rect.width / Math.max(rect.height, 1);
  const x = ((clientX - rect.left) / rect.width - 0.5) * aspect;
  const y = (clientY - rect.top) / rect.height - 0.5;
  return [0, 1, 2].map(
    (k) => camera.cameraPosition[k] + depth * (camera.forward[k] - camera.right[k] * x * fov + camera.up[k] * y * fov)
  );
}

// Fills a texture's mip levels from its first, each by drawing the one above at half size (linear filter).
let mipPipeline;
function generateMipmaps(texture) {
  if (!mipPipeline) {
    const module = device.createShaderModule({
      code: `
        struct V { @builtin(position) position: vec4f, @location(0) uv: vec2f };
        @vertex fn vs(@builtin(vertex_index) i: u32) -> V {
          let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
          var out: V;
          out.position = vec4f(p * 2.0 - 1.0, 0.0, 1.0);
          out.uv = vec2f(p.x, 1.0 - p.y);
          return out;
        }
        @group(0) @binding(0) var source: texture_2d<f32>;
        @group(0) @binding(1) var linearSampler: sampler;
        @fragment fn fs(in: V) -> @location(0) vec4f { return textureSampleLevel(source, linearSampler, in.uv, 0.0); }
      `,
    });
    mipPipeline = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module, entryPoint: 'vs' },
      fragment: { module, entryPoint: 'fs', targets: [{ format: texture.format }] },
      primitive: { topology: 'triangle-list' },
    });
  }
  const encoder = device.createCommandEncoder();
  for (let level = 1; level < texture.mipLevelCount; level++) {
    const bindGroup = device.createBindGroup({
      layout: mipPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: texture.createView({ baseMipLevel: level - 1, mipLevelCount: 1 }) },
        { binding: 1, resource: clampSampler },
      ],
    });
    const pass = encoder.beginRenderPass({
      colorAttachments: [{ view: texture.createView({ baseMipLevel: level, mipLevelCount: 1 }), loadOp: 'clear', storeOp: 'store' }],
    });
    pass.setPipeline(mipPipeline);
    pass.setBindGroup(0, bindGroup);
    pass.draw(3);
    pass.end();
  }
  device.queue.submit([encoder.finish()]);
}

// Simulation time units per real second.
const THREE_BODY_TIME_SCALE = 0.2;

// `orbit`, in the 360-degree view: the camera circling the holes (the fixed view looks down -z from
// (0, 0, THREE_BODY_CAMERA_DISTANCE)).
function buildThreeBodyScene(dt, orbit = null) {
  const distance = orbit ? THREE_BODY_ORBIT_DISTANCE : THREE_BODY_CAMERA_DISTANCE * FIXED_VIEW_TELEPHOTO;
  const fovScale = threeBodyFovScale() / (orbit ? 1 : FIXED_VIEW_TELEPHOTO);
  // The fixed view draws the holes at half size (more room round them over the photo).
  threeBody.setSizeScale(orbit ? 1 : FIXED_VIEW_HOLE_SIZE);
  threeBody.fitFrame(drawableWidth / Math.max(drawableHeight, 1), distance, fovScale, !!orbit);
  // About one figure-eight lap every 20 s, as in the macOS app at its default orbit speed.
  threeBody.advance(Math.max(dt, 0) * THREE_BODY_TIME_SCALE);
  if (settings.gas) gas.advance(Math.max(dt, 0) * THREE_BODY_TIME_SCALE, threeBody.gasSources(), threeBody.wallGap);
  gravitySound.update(threeBody.gravitySignal(), THREE_BODY_TIME_SCALE);
  const camera = orbit || { cameraPosition: [0, 0, distance], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0] };
  const viewFov = orbit ? orbitFovToFit(camera, fovScale, dt) : fovScale;
  state.threeBodyCamera = { ...camera, fovScale: viewFov };
  return {
    cameraPosition: camera.cameraPosition,
    forward: camera.forward,
    right: camera.right,
    up: camera.up,
    frameOffset: [0, 0],
    fovScale: viewFov,
    bodies: threeBody.sceneBodies(),
    disks: threeBody.disks(),
    // The ripple runs across the flat photo, seen from the front.
    mergerWave: orbit ? [0, 0, 0, 0] : mergerWave(threeBody.latestMerger(), distance, fovScale),
  };
}

// The 360-degree view zooms out as far as it takes to keep every hole and its disk on screen (with a
// margin), and back in to the chosen zoom when they gather: quickly out, slowly in, so a hole heading for
// the edge stays in and the view does not pump. The walls stay fitted to the chosen zoom.
const ORBIT_FIT_MARGIN = 0.86;
function orbitFovToFit(camera, baseFov, dt) {
  const aspect = drawableWidth / Math.max(drawableHeight, 1);
  let needed = baseFov;
  for (const body of threeBody.sceneBodies()) {
    if (!(body[3] > 0)) continue;
    const d = [0, 1, 2].map((k) => body[k] - camera.cameraPosition[k]);
    const depth = dot3(d, camera.forward);
    if (depth < 1) continue;
    const reach = DISK_OUTER_RADII * body[3] * 1.15;
    needed = Math.max(
      needed,
      (2 * (Math.abs(dot3(d, camera.up)) + reach)) / (depth * ORBIT_FIT_MARGIN),
      (2 * (Math.abs(dot3(d, camera.right)) + reach)) / (depth * ORBIT_FIT_MARGIN * aspect)
    );
  }
  needed = Math.min(needed, baseFov * 3);
  const current = state.orbitFov || needed;
  const rate = needed > current ? 4 : 0.6;
  state.orbitFov = current + (needed - current) * (1 - Math.exp(-Math.max(dt, 0) * rate));
  return state.orbitFov;
}

// The latest merger's gravitational wave for the shader (shaders.js mergerRipple): where it started on the
// photo, how far it has run (MERGER_WAVE_SPEED screen heights a second) and how strong it still is
// (MERGER_WAVE_GAIN per unit of mass radiated, fading over MERGER_WAVE_FADE seconds). The camera looks
// down -z from (0, 0, distance), as in buildThreeBodyScene.
const MERGER_WAVE_SPEED = 0.55;
const MERGER_WAVE_GAIN = 0.06;
const MERGER_WAVE_FADE = 2.2;
function mergerWave(merger, distance, fovScale) {
  if (!merger) return [0, 0, 0, 0];
  const seconds = merger.age / THREE_BODY_TIME_SCALE;
  if (seconds > 6 * MERGER_WAVE_FADE) return [0, 0, 0, 0];
  const aspect = drawableWidth / Math.max(drawableHeight, 1);
  const [x, y, z] = merger.position;
  const depth = Math.max(distance - z, 0.1);
  // photoScreenUV: screen = (-ray.right, ray.up) / depth / fovScale, x over aspect, plus 0.5. The camera's
  // right is +x.
  const center = [0.5 - x / depth / fovScale / aspect, 0.5 + y / depth / fovScale];
  const strength = Math.min(0.03, MERGER_WAVE_GAIN * merger.radiated) * Math.exp(-seconds / MERGER_WAVE_FADE);
  return [center[0], center[1], MERGER_WAVE_SPEED * seconds, strength];
}

// Follow mode (MouseFollower in DesktopWallpaperMode.swift): the hole eases toward the pointer; higher on
// the screen looks down on the disk, lower looks up at it, left/right lean the axis, and moving sideways
// leans it a little more. The yaw keeps turning slowly from wherever it is, so the view stays alive.
function buildFollowScene(dt, distance) {
  // Ease in wall-clock time, not scene time: on a slow GPU the scene steps stay short while real time
  // runs on, and the hole would trail far behind the pointer.
  const now = performance.now() / 1000;
  const step = dt > 0 && state.lastFollowUpdate > 0 ? Math.min(Math.max(now - state.lastFollowUpdate, 0), 0.25) : 0;
  state.lastFollowUpdate = now;
  const [tx, ty] = state.pointerTarget;
  // Slow drift toward the pointer, over a second or two.
  const positionBlend = 1 - Math.exp(-step / 1.1);
  state.followOffset = [
    state.followOffset[0] + (tx - state.followOffset[0]) * positionBlend,
    state.followOffset[1] + (ty - state.followOffset[1]) * positionBlend,
  ];
  state.followLean *= Math.exp(-step / 0.6);
  const angleBlend = 1 - Math.exp(-step / 0.47);
  const sway = Math.sin(state.sceneTime * 0.11) * 0.04;
  const targetPitch = clamp(ty * 1.1 + sway, -0.58, 0.58);
  const targetRoll = tx * 0.9 + state.followLean + sway * 0.5;
  state.cameraYaw += step * 0.04 * settings.hoverSpeed;
  state.cameraPitch += (targetPitch - state.cameraPitch) * angleBlend;
  state.cameraRoll += (targetRoll - state.cameraRoll) * angleBlend;
  const camera = applyRoll(cameraFromAngles(state.cameraYaw, state.cameraPitch, distance), state.cameraRoll);
  camera.frameOffset = frameOffsetForView(state.followOffset);
  return camera;
}

// View units (+y up) to the shader's frame offset, which shifts uv (+y down on the canvas).
function frameOffsetForView(offset) {
  return [offset[0], -offset[1]];
}
function viewForFrameOffset(offset) {
  return [offset[0], -offset[1]];
}

// Rolling the camera tilts the disk (and its axis) on screen (applyRoamingView).
function applyRoll(camera, roll) {
  if (Math.abs(roll) < 1e-6) return camera;
  const c = Math.cos(roll);
  const s = Math.sin(roll);
  const { right, up } = camera;
  camera.right = normalized([right[0] * c + up[0] * s, right[1] * c + up[1] * s, right[2] * c + up[2] * s]);
  camera.up = normalized([up[0] * c - right[0] * s, up[1] * c - right[1] * s, up[2] * c - right[2] * s]);
  return camera;
}

function setPointerTarget(clientX, clientY) {
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return;
  const x = clamp((clientX - rect.left) / rect.width - 0.5, -0.5, 0.5);
  const y = clamp(0.5 - (clientY - rect.top) / rect.height, -0.5, 0.5);
  const now = performance.now() / 1000;
  const last = state.lastPointerSample;
  if (last && now > last.t) {
    const speed = (x - last.x) / Math.min(Math.max(now - last.t, 1 / 240), 0.25);
    const lean = clamp(-speed * 0.35, -0.35, 0.35);
    state.followLean += (lean - state.followLean) * 0.35;
  }
  state.lastPointerSample = { x, y, t: now };
  state.pointerTarget = [x, y];
}

function sceneMatches(a, b, tol) {
  const t2 = tol * tol;
  const d2 = (x, y) => x.reduce((s, v, i) => s + (v - y[i]) ** 2, 0);
  // Three-body frames differ even with the camera still: never blend two of them.
  if (a.bodies || b.bodies) return false;
  return (
    d2(a.cameraPosition, b.cameraPosition) <= t2 &&
    d2(a.forward, b.forward) <= t2 &&
    d2(a.right, b.right) <= t2 &&
    d2(a.up, b.up) <= t2 &&
    d2(a.frameOffset, b.frameOffset) <= t2
  );
}

function updateBackgroundLongitudeOffsetForCurrentView() {
  const forward = state.lastSceneCamera ? state.lastSceneCamera.forward : cameraFromAngles(state.cameraYaw, state.cameraPitch, effectiveCameraDistance()).forward;
  const ray = normalized(forward);
  const longitude = wrapUnit(0.5 - Math.atan2(ray[2], ray[0]) / (Math.PI * 2));
  state.backgroundLongitudeOffset = wrapUnit(0.5 - longitude);
}

// ---------------------------------------------------------------------------------------------------
// Pacing (sceneComputationTargetFPS, effectiveSceneRenderStep, updateDynamicSceneRenderScale)

let drawableWidth = 2;
let drawableHeight = 2;
function drawablePixelCount() {
  return drawableWidth * drawableHeight;
}
function drawablePressureBoost() {
  const n = drawablePixelCount();
  if (n > 5_000_000) return 0.38;
  if (n > 3_200_000) return 0.18;
  return 0;
}
function gpuPressure() {
  return stats.gpuMs / Math.max(1000 / TARGET_FPS, 0.1) + drawablePressureBoost();
}

function sceneComputationTargetFPS() {
  const base = preset().baseSceneTargetFPS;
  if (!(stats.gpuMs > 0) || state.drawFrameIndex <= 8) return base;
  const p = gpuPressure();
  if (isMediumSave()) {
    if (p > 3.0) return 14;
    if (p > 2.2) return 18;
    if (p > 1.6) return 22;
    if (p > 1.25) return 26;
    return base;
  }
  if (p > 3.0) return 16;
  if (p > 2.2) return 20;
  if (p > 1.6) return 24;
  if (p > 1.25) return 30;
  return base;
}

function effectiveSceneRenderStep() {
  const target = sceneComputationTargetFPS();
  const gpuSustainable = stats.sceneGpuMs > 0 ? 1000 / (stats.sceneGpuMs * 1.15) : target;
  return 1 / Math.max(12, Math.min(target, TARGET_FPS, gpuSustainable));
}

function shouldUseFrameInterpolation() {
  // Fixed-scale bench runs render a scene every display frame to measure what the GPU sustains.
  if (bench.fixedScale !== null) return false;
  if (TARGET_FPS > sceneComputationTargetFPS() + 0.5) return true;
  const stable = Math.max(1, Math.min(stats.onePercentLowFps, stats.fps));
  return stable < TARGET_FPS * 0.94;
}

function minimumDynamicSceneRenderScale() {
  const n = drawablePixelCount();
  if (isMediumSave()) {
    if (n > 5_000_000) return 0.46;
    if (n > 3_200_000) return 0.5;
    return 0.54;
  }
  if (n > 5_000_000) return 0.46;
  if (n > 3_200_000) return 0.52;
  return 0.6;
}

function updateDynamicSceneRenderScale() {
  if (bench.fixedScale !== null) {
    if (state.dynamicSceneRenderScale !== bench.fixedScale) {
      state.dynamicSceneRenderScale = bench.fixedScale;
      invalidateSceneCaches();
    }
    return;
  }
  if (!(stats.gpuMs > 0) || state.drawFrameIndex <= 8) {
    state.dynamicSceneRenderScale = 1.0;
    return;
  }
  const p = gpuPressure();
  const displayRatio = stats.fps / Math.max(TARGET_FPS, 24);
  const minimumScale = minimumDynamicSceneRenderScale();
  const largeDrawable = drawablePixelCount() > 3_200_000;
  const conservativeMedium = settings.preset === 'medium';
  const reduced = isMediumSave();
  let next = state.dynamicSceneRenderScale;
  if (conservativeMedium) {
    if (p > 4.0) next -= 0.14;
    else if (p > 3.2) next -= 0.1;
    else if (p > 2.6) next -= 0.06;
    else if (p < 0.62 && displayRatio > 0.98) next += 0.02;
  } else {
    if (p > 3.2) next -= 0.16;
    else if (p > 2.4) next -= 0.12;
    else if (p > 1.8) next -= 0.09;
    else if (p > 1.35) next -= 0.06;
    else if (p > 1.12) next -= 0.04;
    else if (p < 0.74 && displayRatio > 0.94) next += 0.02;
    else if (p < 0.58 && displayRatio > 1.02) next += 0.04;
  }
  if (stats.sceneGpuMs > 0) {
    const budget = (1000 / Math.max(TARGET_FPS, 24)) * 0.85;
    if (stats.sceneGpuMs > budget * 1.15) next = Math.min(next, state.dynamicSceneRenderScale - 0.1);
    else if (stats.sceneGpuMs < budget * 0.55 && p < 1.0) next = Math.max(next, state.dynamicSceneRenderScale + 0.1);
  }
  next = Math.round(clamp(next, minimumScale, 1.0) * 10) / 10;
  const minFrames = largeDrawable ? (conservativeMedium ? 26 : reduced ? 12 : 20) : conservativeMedium ? 42 : reduced ? 18 : 30;
  if (Math.abs(next - state.dynamicSceneRenderScale) >= 0.095 && state.drawFrameIndex - state.lastDynamicSceneScaleChangeFrame >= minFrames) {
    state.dynamicSceneRenderScale = next;
    state.lastDynamicSceneScaleChangeFrame = state.drawFrameIndex;
    invalidateSceneCaches();
  }
}

function effectiveSceneTextureSize() {
  const scale = state.dynamicSceneRenderScale * preset().renderScale;
  const edge = (l) => Math.max(2, Math.min(Math.max(Math.round(l * scale), 2), maxTextureEdge) & ~1);
  return [edge(drawableWidth), edge(drawableHeight)];
}

function recordFrameSample(dt) {
  const h = stats.frameTimeHistory;
  h.push(dt);
  if (h.length > 240) h.shift();
  if (state.drawFrameIndex % 30 === 0 && h.length >= 30) {
    const sorted = [...h].sort((a, b) => b - a);
    const worst = sorted.slice(0, Math.max(1, Math.floor(sorted.length * 0.01)));
    const avgWorst = worst.reduce((s, v) => s + v, 0) / worst.length;
    stats.onePercentLowFps = 1 / Math.max(avgWorst, 1e-4);
  }
}

// ---------------------------------------------------------------------------------------------------
// WebGPU setup

let device;
let context;
let canvasFormat;
let scenePipeline;
let compositePipeline;
let gasPipeline;
let gasUniformBuffer;
let gasParticleBuffer;
let gasBindGroup;
let sceneUniformBuffer;
let compositeUniformBuffer;
let clampSampler;
let mipSampler;
let envTexture;
let colorMapTexture;
let sceneTextures = [null, null];
let sceneTextureSize = [0, 0];
let maxTextureEdge = 8192;
let timestamp = null; // { querySet, resolveBuffer, readBuffers: [], pending }

function buildColorMapData() {
  // CGGradient drawn into a 256-wide sRGB bitmap and uploaded without sRGB decode: linear interpolation of
  // the 8-bit component values between swatches.
  const width = 256;
  const data = new Uint8Array(width * 4);
  const cols = DISK.swatches.map((hex) => [(hex >> 16) & 255, (hex >> 8) & 255, hex & 255]);
  const locs = DISK.swatchLocations;
  for (let x = 0; x < width; x++) {
    const t = (x + 0.5) / width;
    let k = 0;
    while (k < locs.length - 2 && t > locs[k + 1]) k++;
    const f = clamp((t - locs[k]) / (locs[k + 1] - locs[k]), 0, 1);
    for (let c = 0; c < 3; c++) data[x * 4 + c] = Math.round(lerp(cols[k][c], cols[k + 1][c], f));
    data[x * 4 + 3] = 255;
  }
  return data;
}

async function initGPU() {
  if (!navigator.gpu) {
    throw new Error(t(/firefox\//i.test(navigator.userAgent) ? 'noWebGPUFirefox' : 'noWebGPU'));
  }
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) throw new Error(t('noAdapter'));
  const info = adapter.info || {};
  stats.adapterInfo = [info.vendor, info.architecture, info.device, info.description].filter(Boolean).join(' / ');
  const features = [];
  if (adapter.features.has('timestamp-query')) features.push('timestamp-query');
  // Phones and tablets: a 4096-wide sky (32 MB) instead of 8192 (128 MB), so the tab is not killed for memory.
  maxTextureEdge = Math.min(adapter.limits.maxTextureDimension2D, HANDHELD ? 4096 : 8192);
  device = await adapter.requestDevice({
    requiredFeatures: features,
    requiredLimits: { maxTextureDimension2D: maxTextureEdge },
  });
  device.lost.then((info) => showError(t('deviceLost', { message: info.message })));

  context = canvas.getContext('webgpu');
  canvasFormat = navigator.gpu.getPreferredCanvasFormat();
  // The native CAMetalLayer has no colorspace set, so values reach a P3 MacBook panel unconverted.
  // display-p3 reproduces that on wide-gamut screens; plain sRGB screens keep sRGB.
  const wideGamut = matchMedia('(color-gamut: p3)').matches;
  context.configure({ device, format: canvasFormat, alphaMode: 'opaque', colorSpace: wideGamut ? 'display-p3' : 'srgb' });

  const sceneModule = device.createShaderModule({ code: sceneShader });
  const compositeModule = device.createShaderModule({ code: compositeShader });
  for (const m of [sceneModule, compositeModule]) {
    const info = await m.getCompilationInfo();
    const errors = info.messages.filter((x) => x.type === 'error');
    if (errors.length) throw new Error(t('shaderError') + '\n' + errors.map((e) => `${e.lineNum}:${e.linePos} ${e.message}`).join('\n'));
  }

  scenePipeline = device.createRenderPipeline({
    layout: 'auto',
    vertex: { module: sceneModule, entryPoint: 'fullscreenVertex' },
    fragment: { module: sceneModule, entryPoint: 'blackHoleFragment', targets: [{ format: 'rgba8unorm' }] },
    primitive: { topology: 'triangle-list' },
  });
  compositePipeline = device.createRenderPipeline({
    layout: 'auto',
    vertex: { module: compositeModule, entryPoint: 'fullscreenVertex' },
    fragment: { module: compositeModule, entryPoint: 'interpolateFrameFragment', targets: [{ format: canvasFormat }] },
    primitive: { topology: 'triangle-list' },
  });

  createGasPipeline();
  sceneUniformBuffer = device.createBuffer({ size: 336, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  compositeUniformBuffer = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  clampSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });
  // Slightly anisotropic, so stars stretched by lensing stay sharp along the stretch; more would bring the
  // speckle back where the stretch is extreme.
  mipSampler = device.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
    maxAnisotropy: 4,
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  });

  envTexture = device.createTexture({ size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  device.queue.writeTexture({ texture: envTexture }, new Uint8Array([0, 0, 0, 255]), { bytesPerRow: 4 }, [1, 1]);
  colorMapTexture = device.createTexture({ size: [256, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  device.queue.writeTexture({ texture: colorMapTexture }, buildColorMapData(), { bytesPerRow: 256 * 4 }, [256, 1]);

  if (features.includes('timestamp-query')) {
    timestamp = {
      querySet: device.createQuerySet({ type: 'timestamp', count: 2 }),
      resolveBuffer: device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }),
      readBuffers: [],
    };
    stats.gpuTimingSource = 'timestamp-query';
  } else {
    stats.gpuTimingSource = 'submit-to-done';
  }
}

function ensureSceneTextures(size) {
  if (sceneTextures[0] && sceneTextureSize[0] === size[0] && sceneTextureSize[1] === size[1]) return;
  for (const t of sceneTextures) t && t.destroy();
  sceneTextures = [0, 1].map(() =>
    device.createTexture({ size, format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
  );
  sceneTextureSize = size;
  state.sceneHistoryCameras = [null, null];
  state.sceneHistoryValidCount = 0;
  state.currentSceneHistoryIndex = 0;
  state.sceneHistoryInvalidated = true;
}

const uniformData = new Float32Array(84);
// What the current envTex holds: the sky panorama, or (follow mode) the photo itself.
const envLayout = { photo: false, aspect: 1, contain: false };
function writeSceneUniforms(size, scene) {
  const p = preset();
  const u = uniformData;
  u[0] = size[0];
  u[1] = size[1];
  u[2] = state.sceneTime;
  u[3] = scene.fovScale ?? effectiveFovScale();
  u.set(scene.cameraPosition, 4);
  u[7] = Math.max(1, Math.min(p.traceSteps, 420));
  u.set(scene.forward, 8);
  u[11] = p.stepSize;
  u.set(scene.right, 12);
  u[15] = Math.max(1, Math.min(p.diskNoiseLod, 8));
  u.set(scene.up, 16);
  u[19] = DISK.diskHeight;
  u[20] = scene.frameOffset[0];
  u[21] = scene.frameOffset[1];
  u[22] = DISK.diskInnerRadius;
  u[23] = DISK.diskOuterRadius;
  u[24] = DISK.diskLit;
  u[25] = DISK.diskDensityV;
  u[26] = DISK.diskDensityH;
  u[27] = DISK.diskNoiseScale;
  u[28] = DISK.diskSpeed * 0.82 * state.diskRotationDirection; // currentSignedDiskSpeed
  u[29] = state.diskPhaseOffset;
  u[30] = settings.backgroundBrightness;
  u[31] = state.backgroundLongitudeOffset;
  u[32] = envLayout.photo ? 1 : 0;
  u[33] = envLayout.aspect;
  u[34] = envLayout.contain ? 1 : 0;
  u[35] = scene.bodies ? 1 : 0;
  if (scene.bodies) scene.bodies.forEach((body, i) => u.set(body, 36 + i * 4));
  if (scene.disks) {
    u.set([...scene.disks.diskTide, 0], 48);
    // .w: the holes' drawn size (three-body.js setSizeScale), for the disks' orbital speed.
    u.set([...scene.disks.diskTideAngle, threeBody.sizeScale], 52);
    scene.disks.diskOrientations.forEach((q, i) => u.set(q, 56 + i * 4));
    u.set([...scene.disks.diskFlare, 0], 68);
    u.set([...scene.disks.diskFlareRadius, 0], 72);
  }
  u.set(scene.mergerWave || [0, 0, 0, 0], 76);
  u.set(scene.bodies && settings.gas ? [...gas.fullness(), 1] : [1, 1, 1, 1], 80);

  device.queue.writeBuffer(sceneUniformBuffer, 0, u);
}

// ---------------------------------------------------------------------------------------------------
// Sky loading (worker decode, like the native environmentBuildQueue)

const skyWorker = new Worker(new URL('./sky-worker.js', import.meta.url), { type: 'module' });
let skyGeneration = 0;
let firstSkyLoaded = false;
let skyEntry = null;
// The background actually on screen, to fall back to when a download fails.
let shownBackgroundID = null;
let badgeTimer = 0;

function backgroundSourceURL(entry) {
  if (entry.hosted) return new URL(`../public/bg/${entry.hosted}`, import.meta.url).href;
  // Desktop takes the full-size file when there is one; phones keep the smaller one.
  return !HANDHELD && entry.srcHD ? entry.srcHD : entry.src;
}

// The preferred source, then smaller copies to fall back on when it will not load: the regular file for a
// full-size one, and the ESA "screen" size (1280 px) for ESA CDN images.
function backgroundSourceURLs(entry) {
  const urls = [backgroundSourceURL(entry)];
  if (entry.hosted) return urls;
  if (!urls.includes(entry.src)) urls.push(entry.src);
  if (/^https:\/\/cdn\.esa(webb|hubble)\.org\/archives\/images\/publicationjpg\//.test(entry.src)) {
    urls.push(entry.src.replace('/publicationjpg/', '/screen/'));
  }
  return urls;
}

function backgroundDownloadBytes(entry) {
  if (entry.hosted) return 0;
  return !HANDHELD && entry.srcHD ? entry.bytesHD : entry.bytes;
}

function megabytes(bytes) {
  return `${(bytes / 1e6).toFixed(bytes >= 1e7 ? 0 : 1)} MB`;
}

function showBadge(text, seconds) {
  clearTimeout(badgeTimer);
  loadBadge.hidden = false;
  loadBadge.textContent = text;
  if (seconds) badgeTimer = setTimeout(() => (loadBadge.hidden = true), seconds * 1000);
}

let skyRequestedLandscape = null;
function canvasLandscape() {
  return canvas.clientWidth >= canvas.clientHeight;
}

function requestSky() {
  skyRequestedLandscape = canvasLandscape();
  const entry = backgroundCatalog.find((b) => b.id === settings.fixedBackgroundID) || backgroundCatalog[0];
  skyGeneration += 1;
  skyEntry = entry;
  showBadge(t('loading', { label: entry.label }));
  skyWorker.postMessage({
    generation: skyGeneration,
    id: entry.id,
    urls: backgroundSourceURLs(entry),
    layout: photoLayoutWanted() ? 'photo' : 'sky',
    // The photo is turned to suit the screen's orientation (see resizeCanvas).
    screenAspect: canvasLandscape() ? 2 : 0.5,
    // Long edge kept after resizing: a cover-filled photo is drawn up to the sky width, so keep that much.
    maxEdge: maxTextureEdge,
    maxTextureEdge,
    fit: entry.fit || 'cover',
  });
}

skyWorker.onmessage = (event) => {
  const { generation, sky, error, timings, progress, layout } = event.data;
  if (generation !== skyGeneration) {
    sky && sky.close();
    return;
  }
  if (progress) {
    const entry = skyEntry;
    if (progress.phase === 'resize') {
      showBadge(t('resizing', { label: entry.label }));
    } else {
      const total = progress.total || backgroundDownloadBytes(entry);
      const share = total ? ` ${megabytes(progress.loaded)} / ${megabytes(total)}` : '';
      showBadge(t('downloading', { label: entry.label, share }));
    }
    return;
  }
  loadBadge.hidden = true;
  if (error) {
    console.error(error);
    const failed = skyEntry;
    failedBackgroundIDs.add(failed.id);
    if (shownBackgroundID) {
      // Keep the current sky and point the menu back at it; the message goes away on its own.
      showBadge(t('downloadFailed', { label: failed.label }), 5);
      settings.fixedBackgroundID = shownBackgroundID;
      saveSettings();
      renderDock();
      return;
    }
    // Nothing on screen yet: fall back to a photo the site hosts itself, so the app still starts.
    const fallback = backgroundCatalog.find((b) => b.hosted && b.id !== failed.id);
    if (fallback) {
      settings.fixedBackgroundID = fallback.id;
      requestSky();
      showBadge(t('fallback', { label: failed.label, fallback: fallback.label }), 6);
      renderDock();
      return;
    }
    showError(`${t('downloadFailed', { label: failed.label })}: ${error}`);
    return;
  }
  shownBackgroundID = skyEntry.id;
  saveSettings();
  const t0 = performance.now();
  // Photos get mipmaps: in three-body mode lensing squeezes much of the photo into a pixel near a hole,
  // and the shader reads it at that pixel's footprint (shaders.js photoFootprintDisplay).
  const mipLevelCount = layout === 'photo' ? Math.floor(Math.log2(Math.max(sky.width, sky.height))) + 1 : 1;
  const texture = device.createTexture({
    size: [sky.width, sky.height],
    format: 'rgba8unorm',
    mipLevelCount,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
  });
  device.queue.copyExternalImageToTexture({ source: sky }, { texture }, [sky.width, sky.height]);
  if (mipLevelCount > 1) generateMipmaps(texture);
  envLayout.photo = layout === 'photo';
  envLayout.aspect = sky.width / Math.max(sky.height, 1);
  envLayout.contain = skyEntry.fit === 'contain';
  sky.close();
  const old = envTexture;
  envTexture = texture;
  // Let in-flight frames finish with the old sky before freeing it.
  device.queue.onSubmittedWorkDone().then(() => old.destroy());
  stats.lastSkyTimings = { ...timings, uploadMs: performance.now() - t0, size: `${texture.width}x${texture.height}` };
  updateBackgroundLongitudeOffsetForCurrentView();
  invalidateSceneCaches();
  if (!firstSkyLoaded) {
    firstSkyLoaded = true;
    hideSplash();
    resetLiveSimulationStartState();
  }
  renderPhotoInfo();
};

function resetLiveSimulationStartState() {
  state.lastTimestamp = performance.now() / 1000;
  state.sceneTime = 0;
  state.sceneInterpolationAccumulator = 0;
  state.renderNextSceneWithoutTimeAdvance = true;
  stats.frameTimeHistory = [];
  state.drawFrameIndex = 0;
  stats.fps = TARGET_FPS;
  stats.onePercentLowFps = TARGET_FPS;
  state.lastSceneCamera = null;
  alignCameraToCurrentAutoHoverStart();
  invalidateSceneCaches();
}

// ---------------------------------------------------------------------------------------------------
// Frame loop (draw(in:))

let readbackBusy = false;
function encodeScenePass(encoder, target, withTimestamps) {
  const bindGroup = device.createBindGroup({
    layout: scenePipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: sceneUniformBuffer } },
      { binding: 1, resource: envTexture.createView() },
      { binding: 2, resource: colorMapTexture.createView() },
      { binding: 3, resource: clampSampler },
      { binding: 4, resource: mipSampler },
    ],
  });
  const desc = {
    colorAttachments: [{ view: target.createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 0.01, g: 0.02, b: 0.05, a: 1 } }],
  };
  if (withTimestamps) desc.timestampWrites = { querySet: timestamp.querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 };
  const pass = encoder.beginRenderPass(desc);
  pass.setPipeline(scenePipeline);
  pass.setBindGroup(0, bindGroup);
  pass.draw(3);
  pass.end();
}

function encodeComposite(encoder, previous, current, blend, useInterpolation) {
  device.queue.writeBuffer(compositeUniformBuffer, 0, new Float32Array([blend, useInterpolation ? 1 : 0, 0, 0]));
  const bindGroup = device.createBindGroup({
    layout: compositePipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: compositeUniformBuffer } },
      { binding: 1, resource: previous.createView() },
      { binding: 2, resource: current.createView() },
      { binding: 3, resource: clampSampler },
    ],
  });
  const pass = encoder.beginRenderPass({
    colorAttachments: [{ view: context.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } }],
  });
  pass.setPipeline(compositePipeline);
  pass.setBindGroup(0, bindGroup);
  pass.draw(3);
  pass.end();
}

// Torn gas (gas.js): each particle a soft dot a few pixels across, added on top of the finished frame,
// seen from the three-body scene's camera (buildThreeBodyScene). Gas behind a hole is lensed as a point
// lens would show it: seen at the primary image, theta = beta (1 + sqrt(1 + 4 thetaE^2 / beta^2)) / 2 for
// angular offset beta from the hole and Einstein radius thetaE^2 = 2 rs D_ls / (D_l D_s) (rs the hole's
// Schwarzschild radius, D_l, D_s the hole's and the gas's depth, D_ls the gap), and brightened by that
// image's magnification (u^2 + 2) / (u sqrt(u^2 + 4)) / 2 + 1/2, u = beta / thetaE (capped). The fainter
// second image inside the ring is left out, gas that lands on a shadow is hidden, and gas whose line of
// sight crosses a disk (unbent, the disk's plane and radius as the shader's) is dimmed by the disk's gas,
// most near the hole, where the disk is thickest.
// Half the dot's width in pixels, and its brightness at the centre (a Gaussian, fading to nothing at the
// edge, so neighbouring dots blend into a haze).
const GAS_DOT_PIXELS = 5.5;
const GAS_GLOW = 0.13;
function createGasPipeline() {
  const module = device.createShaderModule({
    code: `
      struct GasUniforms {
        holes: array<vec4f, 3>, axes: array<vec4f, 3>,
        camera: vec4f, forward: vec4f, right: vec4f, up: vec4f, dot: vec4f,
      };
      @group(0) @binding(0) var<uniform> g: GasUniforms;
      @group(0) @binding(1) var<storage, read> particles: array<vec4f>;
      struct V { @builtin(position) position: vec4f, @location(0) corner: vec2f, @location(1) brightness: f32, @location(2) redshift: f32 };
      // Tangent of the angle off the view axis, across (the camera's right) and up, and the depth.
      fn view(p: vec3f) -> vec3f {
        let d = p - g.camera.xyz;
        let depth = dot(d, g.forward.xyz);
        return vec3f(vec2f(dot(d, g.right.xyz), dot(d, g.up.xyz)) / max(depth, 1e-3), depth);
      }
      @vertex fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> V {
        var corners = array<vec2f, 6>(vec2f(-1, -1), vec2f(1, -1), vec2f(-1, 1), vec2f(-1, 1), vec2f(1, -1), vec2f(1, 1));
        let particle = particles[ii];
        var out: V;
        out.corner = corners[vi];
        out.brightness = particle.w;
        out.redshift = 1.0;
        let seen = view(particle.xyz);
        let depth = seen.z;
        if (depth < 0.5) {
          out.position = vec4f(2.0, 2.0, 0.0, 1.0);
          return out;
        }
        var angle = seen.xy;
        let sight = particle.xyz - g.camera.xyz;
        for (var h = 0; h < 3; h++) {
          let hole = g.holes[h];
          if (hole.w <= 0.0) { continue; }
          // A disk between the camera and the gas.
          let axis = g.axes[h].xyz;
          let across = dot(sight, axis);
          if (abs(across) > 1e-5) {
            let t = dot(hole.xyz - g.camera.xyz, axis) / across;
            if (t > 0.0 && t < 1.0) {
              let r = length(g.camera.xyz + sight * t - hole.xyz) / hole.w;
              if (r < 15.0) { out.brightness *= 1.0 - 0.85 * (1.0 - smoothstep(2.0, 15.0, r)); }
            }
          }
          let holeView = view(hole.xyz);
          let holeDepth = holeView.z;
          if (holeDepth < 0.5 || holeDepth >= depth) { continue; }
          let beta = angle - holeView.xy;
          let betaLength = max(length(beta), 1e-6);
          let einstein2 = 2.0 * hole.w * (depth - holeDepth) / (holeDepth * depth);
          let theta = betaLength * (1.0 + sqrt(1.0 + 4.0 * einstein2 / (betaLength * betaLength))) * 0.5;
          angle = holeView.xy + beta / betaLength * theta;
          let u2 = betaLength * betaLength / max(einstein2, 1e-12);
          let magnification = (u2 + 2.0) / (sqrt(u2) * sqrt(u2 + 4.0)) * 0.5 + 0.5;
          out.brightness *= min(magnification, 4.0);
          if (theta < 2.6 * hole.w / holeDepth) { out.brightness = 0.0; }
        }
        // As the scene shader's rays: right on screen is the camera's -right, and the composite pass shows
        // the scene upside down, so up is toward the bottom.
        let fov = g.camera.w;
        let aspect = g.forward.w;
        let screen = vec2f(-2.0 * angle.x / (fov * aspect), -2.0 * angle.y / fov);
        // Gravitational redshift sqrt(1 - rs / r) from every hole (as the disks): gas deep in a hole's well
        // arrives dimmer (about g^3) and redder.
        var potential = 0.0;
        for (var h = 0; h < 3; h++) {
          let hole = g.holes[h];
          if (hole.w > 0.0) { potential += hole.w / max(length(particle.xyz - hole.xyz), hole.w * 1.06); }
        }
        let redshift = sqrt(clamp(1.0 - potential, 0.16, 1.0));
        out.brightness *= redshift * redshift * redshift;
        out.redshift = redshift;
        out.position = vec4f(screen + out.corner * g.dot.xy, 0.0, 1.0);
        return out;
      }
      @fragment fn fs(in: V) -> @location(0) vec4f {
        let glow = max(exp(-dot(in.corner, in.corner) * 4.5) - 0.011, 0.0) * in.brightness;
        let base = vec3f(1.0, 0.64, 0.34);
        let color = mix(base, base * vec3f(1.22, 0.62, 0.38), clamp((1.0 - in.redshift) * 2.2, 0.0, 1.0));
        return vec4f(color * glow * ${GAS_GLOW}, 0.0);
      }
    `,
  });
  gasPipeline = device.createRenderPipeline({
    layout: 'auto',
    vertex: { module, entryPoint: 'vs' },
    fragment: {
      module,
      entryPoint: 'fs',
      targets: [{
        format: canvasFormat,
        blend: { color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' }, alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' } },
      }],
    },
    primitive: { topology: 'triangle-list' },
  });
  gasUniformBuffer = device.createBuffer({ size: 176, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  gasParticleBuffer = device.createBuffer({ size: MAX_GAS_PARTICLES * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  gasBindGroup = device.createBindGroup({
    layout: gasPipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: gasUniformBuffer } },
      { binding: 1, resource: { buffer: gasParticleBuffer } },
    ],
  });
}

function encodeGas(encoder) {
  if (!multiHole() || !settings.gas) return;
  const sources = threeBody.gasSources();
  const list = gas.drawList(sources, threeBody.wallGap);
  if (list.count === 0) return;
  device.queue.writeBuffer(gasParticleBuffer, 0, list.data, 0, list.count * 4);
  const camera = state.threeBodyCamera;
  if (!camera) return;
  const uniforms = new Float32Array(44);
  threeBody.sceneBodies().forEach((body, i) => uniforms.set(body, i * 4));
  threeBody.diskAxes().forEach((axis, i) => uniforms.set(axis, 12 + i * 4));
  uniforms.set([...camera.cameraPosition, camera.fovScale], 24);
  uniforms.set([...camera.forward, drawableWidth / Math.max(drawableHeight, 1)], 28);
  uniforms.set(camera.right, 32);
  uniforms.set(camera.up, 36);
  uniforms.set([(2 * GAS_DOT_PIXELS) / Math.max(drawableWidth, 1), (2 * GAS_DOT_PIXELS) / Math.max(drawableHeight, 1), 0, 0], 40);
  device.queue.writeBuffer(gasUniformBuffer, 0, uniforms);
  const pass = encoder.beginRenderPass({
    colorAttachments: [{ view: context.getCurrentTexture().createView(), loadOp: 'load', storeOp: 'store' }],
  });
  pass.setPipeline(gasPipeline);
  pass.setBindGroup(0, gasBindGroup);
  pass.draw(6, list.count);
  pass.end();
}

function setGas(enabled) {
  settings.gas = enabled;
  saveSettings();
  renderDock();
}

function noteSceneGpuMs(ms) {
  if (bench.collecting) bench.gpuSamples.push(ms);
  stats.sceneGpuMs = stats.sceneGpuMs > 0 ? lerp(stats.sceneGpuMs, ms, 0.2) : ms;
  stats.gpuMs = lerp(stats.gpuMs, ms, 0.18);
}

function resizeCanvas() {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(2, Math.round(canvas.clientWidth * dpr));
  const h = Math.max(2, Math.round(canvas.clientHeight * dpr));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
    invalidateSceneCaches();
  }
  drawableWidth = w;
  drawableHeight = h;
  // A photo shown flat was turned for the screen's orientation; turning the screen asks for it again.
  if (envLayout.photo && skyRequestedLandscape !== null && skyRequestedLandscape !== canvasLandscape()) requestSky();
}

function frame(nowMs) {
  requestAnimationFrame(frame);
  if (!firstSkyLoaded) return;
  resizeCanvas();
  const now = nowMs / 1000;

  if (state.paused) {
    // The native view stops drawing while paused; keep the clock from jumping on resume.
    state.lastTimestamp = now;
    updateHud(now);
    return;
  }

  const displayDelta = state.lastTimestamp > 0 ? Math.max(now - state.lastTimestamp, 1 / 240) : 1 / 60;
  const simulationStepDelta = Math.min(displayDelta, 0.05);
  state.lastTimestamp = now;
  state.drawFrameIndex += 1;
  recordFrameSample(displayDelta);
  updateDynamicSceneRenderScale();
  state.sceneInterpolationAccumulator = Math.min(
    state.sceneInterpolationAccumulator + displayDelta,
    Math.max(effectiveSceneRenderStep() * 2.0, displayDelta)
  );
  const sceneSize = effectiveSceneTextureSize();

  if (state.sceneHistoryInvalidated) {
    state.sceneHistoryValidCount = 0;
    state.currentSceneHistoryIndex = 0;
    if (state.renderNextSceneWithoutTimeAdvance) state.sceneInterpolationAccumulator = 0;
    else state.sceneInterpolationAccumulator = Math.max(state.sceneInterpolationAccumulator, effectiveSceneRenderStep());
  }

  const interpolationRequested = shouldUseFrameInterpolation();
  const sceneRenderStep = effectiveSceneRenderStep();
  const shouldRenderScene =
    state.sceneHistoryInvalidated ||
    state.sceneHistoryValidCount < 2 ||
    !interpolationRequested ||
    state.sceneInterpolationAccumulator >= sceneRenderStep;

  ensureSceneTextures(sceneSize);
  const encoder = device.createCommandEncoder();
  let sceneRendered = false;
  let useTimestamps = false;

  if (shouldRenderScene) {
    let simDelta;
    if (state.renderNextSceneWithoutTimeAdvance) {
      simDelta = 0;
      state.sceneInterpolationAccumulator = 0;
      state.renderNextSceneWithoutTimeAdvance = false;
    } else if (interpolationRequested) {
      simDelta = Math.max(sceneRenderStep, Math.min(state.sceneInterpolationAccumulator, sceneRenderStep * 1.18));
      state.sceneInterpolationAccumulator = Math.max(0, state.sceneInterpolationAccumulator - sceneRenderStep);
    } else {
      simDelta = simulationStepDelta;
      state.sceneInterpolationAccumulator = 0;
    }
    state.sceneTime += simDelta;
    const scene = buildScene(simDelta);
    state.lastSceneCamera = scene;
    writeSceneUniforms(sceneSize, scene);

    const renderIndex = state.sceneHistoryValidCount === 0 ? state.currentSceneHistoryIndex : 1 - state.currentSceneHistoryIndex;
    useTimestamps = !!timestamp && !readbackBusy;
    encodeScenePass(encoder, sceneTextures[renderIndex], useTimestamps);
    state.currentSceneHistoryIndex = renderIndex;
    state.sceneHistoryCameras[renderIndex] = scene;
    state.sceneHistoryValidCount = Math.min(2, Math.max(1, state.sceneHistoryValidCount + 1));
    state.sceneHistoryInvalidated = false;
    sceneRendered = true;
  }

  const cur = state.currentSceneHistoryIndex;
  const prev = state.sceneHistoryValidCount > 1 ? 1 - cur : cur;
  const curCam = state.sceneHistoryCameras[cur];
  const prevCam = state.sceneHistoryCameras[prev];
  const blend = clamp(state.sceneInterpolationAccumulator / Math.max(sceneRenderStep, 0.0001), 0, 1);
  const geometryMatches = !!(curCam && prevCam) && sceneMatches(prevCam, curCam, 0.00001);
  const useInterpolation = interpolationRequested && state.sceneHistoryValidCount > 1 && geometryMatches;
  encodeComposite(encoder, sceneTextures[prev], sceneTextures[cur], useInterpolation ? blend : 1, useInterpolation);
  encodeGas(encoder);

  let readBuffer = null;
  if (useTimestamps) {
    encoder.resolveQuerySet(timestamp.querySet, 0, 2, timestamp.resolveBuffer, 0);
    readBuffer = timestamp.readBuffers.pop() || device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    encoder.copyBufferToBuffer(timestamp.resolveBuffer, 0, readBuffer, 0, 16);
  }
  const submitAt = performance.now();
  device.queue.submit([encoder.finish()]);

  if (readBuffer) {
    readbackBusy = true;
    readBuffer.mapAsync(GPUMapMode.READ).then(() => {
      const t = new BigUint64Array(readBuffer.getMappedRange());
      const ms = Number(t[1] - t[0]) / 1e6;
      readBuffer.unmap();
      timestamp.readBuffers.push(readBuffer);
      readbackBusy = false;
      if (ms > 0 && ms < 1000) noteSceneGpuMs(ms);
    });
  } else if (sceneRendered && !timestamp) {
    device.queue.onSubmittedWorkDone().then(() => noteSceneGpuMs(performance.now() - submitAt));
  } else if (!sceneRendered) {
    stats.gpuMs = lerp(stats.gpuMs, 0.15, 0.18);
  }

  stats.fps = lerp(stats.fps, 1 / Math.max(displayDelta, 0.0001), 0.08);
  stats.frameMs = lerp(stats.frameMs, displayDelta * 1000, 0.12);
  if (sceneRendered) stats.sceneRateWindowCount += 1;
  if (bench.collecting) {
    bench.frames += 1;
    if (sceneRendered) bench.sceneFrames += 1;
  }
  if (stats.sceneRateWindowStart <= 0) {
    stats.sceneRateWindowStart = now;
    stats.sceneRateWindowCount = 0;
  } else if (now - stats.sceneRateWindowStart >= 0.5) {
    const measured = stats.sceneRateWindowCount / (now - stats.sceneRateWindowStart);
    stats.sceneFps = lerp(stats.sceneFps, measured, 0.5);
    stats.sceneRateWindowStart = now;
    stats.sceneRateWindowCount = 0;
  }
  stats.sceneSize = sceneSize;
  stats.drawableSize = [drawableWidth, drawableHeight];
  stats.sceneRenderScale = state.dynamicSceneRenderScale * preset().renderScale;
  updateHud(now);
}

// ---------------------------------------------------------------------------------------------------
// HUD (PerformanceHudView, reduced to an FPS readout)

let lastHudUpdate = 0;
function updateHud(now) {
  if (!settings.hudVisible) {
    hud.hidden = true;
    return;
  }
  hud.hidden = false;
  if (now - lastHudUpdate < 0.25) return;
  lastHudUpdate = now;
  const s = stats;
  const sz = s.sceneSize || [0, 0];
  hud.innerHTML =
    `<div class="hud-main"><b>${s.fps.toFixed(0)}</b> fps <span class="dim">· scene ${s.sceneFps.toFixed(0)} fps</span></div>` +
    `<div class="dim">${preset().label} · ${sz[0]}×${sz[1]} (${(s.sceneRenderScale || 0).toFixed(2)}x of ${drawableWidth}×${drawableHeight})</div>` +
    `<div class="dim">GPU scene ${s.sceneGpuMs.toFixed(1)} ms · 1% low ${s.onePercentLowFps.toFixed(0)} fps${state.paused ? ` · ${t('paused')}` : ''}</div>`;
}

// ---------------------------------------------------------------------------------------------------
// Settings changes (SettingsStore mutations + renderer.updateSettings)

function setAutoHoverEnabled(enabled) {
  if (settings.followPointer) {
    leaveFollowMode();
  } else if (settings.autoHoverEnabled === enabled) {
    return;
  }
  settings.autoHoverEnabled = enabled;
  // Manual control -> hover keeps the current view (continueHoverFromCurrentView).
  if (enabled) continueHoverFromCurrentView();
  invalidateSceneCaches();
  saveSettings();
  renderDock();
}

// Hands the follow view over to hover/manual control from where the hole is now, so it does not jump.
function leaveFollowMode() {
  settings.followPointer = false;
  const offset = state.lastSceneCamera ? viewForFrameOffset(state.lastSceneCamera.frameOffset) : state.followOffset;
  state.manualFrameOffset = frameOffsetForView(offset);
  state.manualFrameTarget = [...state.manualFrameOffset];
  if (settings.autoHoverEnabled) continueHoverFromCurrentView();
  if (firstSkyLoaded) requestSky();
}

function setFollowPointer(enabled) {
  if (settings.followPointer === enabled) return;
  if (enabled) {
    settings.followPointer = true;
    settings.view = 'fixed';
    const offset = state.lastSceneCamera ? viewForFrameOffset(state.lastSceneCamera.frameOffset) : [0, 0];
    state.followOffset = offset;
    state.pointerTarget = [...offset];
    state.followLean = 0;
    state.lastPointerSample = null;
    // Follow mode shows the photo flat behind the hole; the other modes go back to the sky panorama.
    if (firstSkyLoaded) requestSky();
  } else {
    leaveFollowMode();
  }
  invalidateSceneCaches();
  saveSettings();
  renderDock();
}

function setHoverAngleLocked(locked) {
  if (locked && !settings.hoverAngleLocked) state.hoverLockedPitch = clamp(state.cameraPitch, -pitchLimit(), pitchLimit());
  settings.hoverAngleLocked = locked;
  invalidateSceneCaches();
  saveSettings();
  renderDock();
}

function setPreset(id) {
  if (settings.preset === id) return;
  settings.preset = id;
  state.dynamicSceneRenderScale = 1.0;
  stats.sceneGpuMs = 0;
  stats.gpuMs = 0;
  state.lastDynamicSceneScaleChangeFrame = state.drawFrameIndex;
  invalidateSceneCaches();
  saveSettings();
  renderDock();
}

function setBackground(id) {
  if (settings.fixedBackgroundID === id) return;
  settings.fixedBackgroundID = id;
  saveSettings();
  requestSky();
  renderDock();
}

function orderedBackgroundIDs() {
  return backgroundTelescopes.flatMap((t) => backgroundCatalog.filter((b) => b.telescope === t).map((b) => b.id));
}

// Photos that failed to download this session: [ and ] step over them (a failed photo would otherwise
// send the menu back to the shown one and the next press to the same failure).
const failedBackgroundIDs = new Set();
function stepBackground(step) {
  const ids = orderedBackgroundIDs().filter((id) => !failedBackgroundIDs.has(id));
  if (!ids.length) return;
  // From the photo last asked for, so quick presses keep going while one is still loading.
  const from = skyEntry ? skyEntry.id : settings.fixedBackgroundID;
  const all = orderedBackgroundIDs();
  let i = all.indexOf(from);
  for (let n = 0; n < all.length; n++) {
    i = (((i + step) % all.length) + all.length) % all.length;
    if (!failedBackgroundIDs.has(all[i])) break;
  }
  setBackground(all[i]);
}

function nudgeManualFrame(dx, dy) {
  // Arrow keys switch to manual control first, as NativeMetalView does.
  if (settings.autoHoverEnabled || settings.followPointer) setAutoHoverEnabled(false);
  // Over the still photo the arrow moves the hole itself (up is up); in the sky it turns the view, so the
  // hole goes the other way. The frame offset's +y is down on the canvas.
  if (photoLayoutWanted()) dy = -dy;
  const next = [state.manualFrameTarget[0] + dx * 0.03, state.manualFrameTarget[1] + dy * 0.03];
  state.manualFrameTarget = [clamp(next[0], -0.45, 0.45), clamp(next[1], -0.42, 0.42)];
  invalidateSceneCaches();
}

function setPaused(paused) {
  state.paused = paused;
  state.lastTimestamp = performance.now() / 1000;
  document.body.classList.toggle('paused', paused);
}

// ---------------------------------------------------------------------------------------------------
// Quick Menu (ComputationPresetDock, reduced)

let pickerOpen = false;

function renderDock() {
  const bg = backgroundCatalog.find((b) => b.id === settings.fixedBackgroundID);
  dock.querySelector('[data-role=bg-current]').textContent = bg ? bg.label : '';
  dock.querySelector('[data-role=bg-thumb]').src = bg ? bg.thumb : '';
  const credit = dock.querySelector('[data-role=bg-credit]');
  credit.textContent = bg ? `© ${bg.credit}` : '';
  credit.href = bg ? bg.page : '#';
  for (const chip of dock.querySelectorAll('[data-preset]')) chip.classList.toggle('selected', chip.dataset.preset === settings.preset);
  dock.querySelector('[data-role=hover]').classList.toggle('selected', settings.autoHoverEnabled && !settings.followPointer);
  dock.querySelector('[data-role=follow]').classList.toggle('selected', settings.followPointer);
  dock.querySelector('[data-role=manual]').classList.toggle('selected', !settings.autoHoverEnabled && !settings.followPointer);
  dock.querySelector('[data-role=angle-lock]').classList.toggle('selected', settings.hoverAngleLocked);
  dock.querySelector('[data-role=hover-speed]').value = settings.hoverSpeed;
  dock.querySelector('[data-role=hover-speed-value]').textContent = `${settings.hoverSpeed.toFixed(1)}x`;
  dock.querySelector('[data-role=brightness]').value = settings.backgroundBrightness;
  dock.querySelector('[data-role=brightness-value]').textContent = `${settings.backgroundBrightness.toFixed(2)}x`;
  dock.querySelector('[data-role=hover-row]').classList.toggle('disabled', !settings.autoHoverEnabled || settings.followPointer);
  dock.querySelector('[data-role=hud]').classList.toggle('selected', settings.hudVisible);
  for (const chip of dock.querySelectorAll('[data-holes]')) chip.classList.toggle('selected', Number(chip.dataset.holes) === settings.holeCount);
  dock.querySelector('[data-role=view-sky]').classList.toggle('selected', settings.view === 'sky');
  dock.querySelector('[data-role=view-fixed]').classList.toggle('selected', settings.view === 'fixed');
  // Several holes over the fixed photo have no camera to move; in the 360-degree view the camera turns the sky.
  dock.querySelector('[data-role=view-section]').classList.toggle('disabled', multiHole() && settings.view === 'fixed');
  dock.querySelector('[data-role=follow]').classList.toggle('disabled', multiHole());
  dock.querySelector('[data-role=photo-info]').classList.toggle('selected', settings.photoInfoVisible);
  dock.querySelector('[data-role=sound]').classList.toggle('selected', settings.sound);
  dock.querySelector('[data-role=gas]').classList.toggle('selected', settings.gas);
  for (const chip of dock.querySelectorAll('[data-language]')) chip.classList.toggle('selected', chip.dataset.language === settings.language);
  dock.querySelector('[data-role=keys]').textContent = t(HANDHELD ? 'touchKeys' : 'keys');
  const picker = dock.querySelector('[data-role=picker]');
  picker.hidden = !pickerOpen;
  for (const card of picker.querySelectorAll('[data-bg]')) card.classList.toggle('selected', card.dataset.bg === settings.fixedBackgroundID);
}

function buildPicker() {
  const picker = dock.querySelector('[data-role=picker]');
  for (const telescope of backgroundTelescopes) {
    const group = document.createElement('section');
    group.className = 'picker-group';
    const h = document.createElement('h3');
    h.textContent = t('telescope')[telescope];
    group.appendChild(h);
    const grid = document.createElement('div');
    grid.className = 'picker-grid';
    for (const entry of backgroundCatalog.filter((b) => b.telescope === telescope)) {
      const card = document.createElement('button');
      card.className = 'picker-card';
      card.dataset.bg = entry.id;
      const bytes = backgroundDownloadBytes(entry);
      card.title = `${entry.label}\n© ${entry.credit}${bytes ? `\n${t('firstDownload', { size: megabytes(bytes) })}` : ''}`;
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.decoding = 'async';
      img.src = entry.thumb;
      img.alt = '';
      const label = document.createElement('span');
      label.textContent = entry.label;
      card.append(img, label);
      card.addEventListener('click', () => setBackground(entry.id));
      grid.appendChild(card);
    }
    group.appendChild(grid);
    picker.appendChild(group);
  }
}

function setHoleCount(count) {
  if (settings.holeCount === count) return;
  settings.holeCount = count;
  if (count > 1) {
    // The holes on screen stay where they are, moving as they were: one more comes in from far off, or the
    // oldest goes. (Back from one hole, the pair or trio left behind carries on.)
    threeBody.setCount(count);
    if (settings.followPointer) settings.followPointer = false;
  }
  invalidateSceneCaches();
  saveSettings();
  renderDock();
}

// The 360-degree sky or the photo fixed flat behind the holes. Follow mode needs the photo.
function setView(view) {
  if (settings.view === view) return;
  settings.view = view;
  if (view === 'sky' && settings.followPointer) leaveFollowMode();
  else if (firstSkyLoaded) requestSky();
  invalidateSceneCaches();
  saveSettings();
  renderDock();
}

function setSound(enabled) {
  settings.sound = enabled;
  if (enabled) gravitySound.start().catch((error) => console.warn('sound', error));
  else gravitySound.stop();
  saveSettings();
  renderDock();
}

// Browsers keep audio off until the page is clicked or typed into, so a saved "sound on" waits for that.
function startSoundOnFirstGesture() {
  const start = () => {
    window.removeEventListener('pointerdown', start, true);
    window.removeEventListener('keydown', start, true);
    if (settings.sound && !gravitySound.playing) gravitySound.start().catch((error) => console.warn('sound', error));
  };
  window.addEventListener('pointerdown', start, true);
  window.addEventListener('keydown', start, true);
}

function setHudVisible(visible) {
  settings.hudVisible = visible;
  saveSettings();
  renderDock();
}

const photoInfo = document.getElementById('photo-info');
function renderPhotoInfo() {
  const bg = backgroundCatalog.find((b) => b.id === shownBackgroundID);
  photoInfo.hidden = !settings.photoInfoVisible || !bg;
  if (!bg) return;
  photoInfo.querySelector('[data-role=photo-title]').textContent = `${bg.label} · ${t('telescope')[bg.telescope]}`;
  const credit = photoInfo.querySelector('[data-role=photo-credit]');
  credit.textContent = `© ${bg.credit}`;
  credit.href = bg.page;
}

function setPhotoInfoVisible(visible) {
  settings.photoInfoVisible = visible;
  saveSettings();
  renderPhotoInfo();
  renderDock();
}

function setUILanguage(language) {
  if (settings.language === language) return;
  settings.language = language;
  setLanguage(language);
  saveSettings();
  translatePage();
  dock.querySelector('[data-role=picker]').replaceChildren();
  buildPicker();
  renderDock();
  renderPhotoInfo();
}

function setDockVisible(visible) {
  dock.hidden = !visible;
  document.getElementById('dock-scrim').hidden = !visible;
  if (!visible) pickerOpen = false;
  renderDock();
}

function wireDock() {
  buildPicker();
  dock.querySelector('[data-role=close]').addEventListener('click', () => setDockVisible(false));
  dock.querySelector('[data-role=bg-toggle]').addEventListener('click', () => {
    pickerOpen = !pickerOpen;
    renderDock();
  });
  dock.querySelector('[data-role=bg-prev]').addEventListener('click', () => stepBackground(-1));
  dock.querySelector('[data-role=bg-next]').addEventListener('click', () => stepBackground(1));
  for (const chip of dock.querySelectorAll('[data-preset]')) chip.addEventListener('click', () => setPreset(chip.dataset.preset));
  dock.querySelector('[data-role=hover]').addEventListener('click', () => setAutoHoverEnabled(true));
  dock.querySelector('[data-role=manual]').addEventListener('click', () => setAutoHoverEnabled(false));
  dock.querySelector('[data-role=follow]').addEventListener('click', () => setFollowPointer(true));
  dock.querySelector('[data-role=angle-lock]').addEventListener('click', () => setHoverAngleLocked(!settings.hoverAngleLocked));
  dock.querySelector('[data-role=hover-speed]').addEventListener('input', (e) => {
    settings.hoverSpeed = Math.round(Number(e.target.value) * 10) / 10;
    saveSettings();
    renderDock();
  });
  dock.querySelector('[data-role=brightness]').addEventListener('input', (e) => {
    settings.backgroundBrightness = clamp(Number(e.target.value), 0.35, 1.8);
    invalidateSceneCaches();
    saveSettings();
    renderDock();
  });
  dock.querySelector('[data-role=hud]').addEventListener('click', () => setHudVisible(!settings.hudVisible));
  for (const chip of dock.querySelectorAll('[data-holes]')) chip.addEventListener('click', () => setHoleCount(Number(chip.dataset.holes)));
  dock.querySelector('[data-role=view-sky]').addEventListener('click', () => setView('sky'));
  dock.querySelector('[data-role=view-fixed]').addEventListener('click', () => setView('fixed'));
  dock.querySelector('[data-role=photo-info]').addEventListener('click', () => setPhotoInfoVisible(!settings.photoInfoVisible));
  dock.querySelector('[data-role=sound]').addEventListener('click', () => setSound(!settings.sound));
  dock.querySelector('[data-role=gas]').addEventListener('click', () => setGas(!settings.gas));
  for (const chip of dock.querySelectorAll('[data-language]')) chip.addEventListener('click', () => setUILanguage(chip.dataset.language));
  document.getElementById('dock-scrim').addEventListener('click', () => setDockVisible(false));
  wirePointer();
}

// ---------------------------------------------------------------------------------------------------
// Mouse / trackpad (InteractiveMTKView mouseDown/mouseDragged/mouseUp, scrollWheel, magnify)

const CLICK_DRAG_TOLERANCE = 5;

// BlackHoleMetalRenderer.dragCamera. `dx`/`dy` are in CSS pixels with +y up, like AppKit view points.
function dragCamera(dx, dy) {
  state.cameraYaw -= dx * 0.0072;
  state.cameraPitch = clamp(state.cameraPitch - dy * 0.0058, -dragPitchLimit(), dragPitchLimit());
  invalidateSceneCaches();
}

// SettingsStore.adjustCameraZoom, with the per-event step clamp from NativeMetalView's zoomChanged.
function adjustCameraZoom(delta) {
  const step = clamp(delta, -0.16, 0.16);
  const next = clamp(settings.cameraZoom + step, 0.32, 3.0);
  if (next === settings.cameraZoom) return;
  settings.cameraZoom = next;
  invalidateSceneCaches();
  saveSettingsSoon();
}

let saveTimer = 0;
function saveSettingsSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveSettings, 300);
}

function wirePointer() {
  let gesture = null; // { id, start: [x, y], last: [x, y], dragged }
  // Touch pinch: every finger on the canvas, and the finger spread when the pinch last moved.
  const touches = new Map();
  let pinchSpread = 0;
  // After a pinch, lifting the remaining finger must not count as a tap (which opens the menu).
  let touchSequenceHadPinch = false;
  const spread = () => {
    const [a, b] = [...touches.values()];
    return Math.hypot(a[0] - b[0], a[1] - b[1]);
  };

  canvas.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse') return;
    touches.set(e.pointerId, [e.clientX, e.clientY]);
    if (touches.size === 2) {
      // Second finger: the one-finger drag (or tap) becomes a pinch.
      touchSequenceHadPinch = true;
      pinchSpread = spread();
      if (gesture) {
        if (canvas.hasPointerCapture(gesture.id)) canvas.releasePointerCapture(gesture.id);
        canvas.classList.remove('dragging');
        gesture = null;
      }
    }
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!touches.has(e.pointerId)) return;
    touches.set(e.pointerId, [e.clientX, e.clientY]);
    if (touches.size !== 2 || pinchSpread <= 0) return;
    const next = spread();
    if (next <= 0) return;
    // Fingers together (pinch in) zooms out, so the black hole gets smaller; apart zooms in.
    adjustCameraZoom(-Math.log(next / pinchSpread) * 0.9);
    pinchSpread = next;
  });
  const liftTouch = (e) => {
    if (!touches.delete(e.pointerId)) return;
    if (touches.size < 2) pinchSpread = 0;
    if (touches.size === 0) setTimeout(() => (touchSequenceHadPinch = false), 0);
  };
  canvas.addEventListener('pointerup', liftTouch);
  canvas.addEventListener('pointercancel', liftTouch);

  // Follow mode: a mouse steers by hovering; touch and pen steer while the finger is down.
  window.addEventListener('pointermove', (e) => {
    if (!settings.followPointer) return;
    if (e.pointerType === 'mouse' || (gesture && e.pointerId === gesture.id)) setPointerTarget(e.clientX, e.clientY);
  });

  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || gesture || touches.size > 1) return;
    canvas.setPointerCapture(e.pointerId);
    gesture = { id: e.pointerId, start: [e.clientX, e.clientY], last: [e.clientX, e.clientY], dragged: false };
    // Three-body, fixed view: pressing on a hole grabs it; it follows the pointer and keeps its speed when
    // let go. In the 360-degree view a drag always turns the view.
    if (multiHole() && settings.view === 'fixed') {
      const hole = threeBodyHoleAt(e.clientX, e.clientY);
      if (hole >= 0) {
        gesture.hole = hole;
        threeBody.grab(hole, threeBodyPointerTarget(hole, e.clientX, e.clientY));
        canvas.classList.add('grabbing');
        return;
      }
    }
    if (settings.followPointer && e.pointerType !== 'mouse') setPointerTarget(e.clientX, e.clientY);
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!gesture && multiHole() && e.pointerType === 'mouse') {
      canvas.classList.toggle('grabbable', settings.view === 'fixed' && threeBodyHoleAt(e.clientX, e.clientY) >= 0);
    }
    if (!gesture || e.pointerId !== gesture.id) return;
    if (gesture.hole !== undefined) {
      threeBody.grab(gesture.hole, threeBodyPointerTarget(gesture.hole, e.clientX, e.clientY));
      return;
    }
    const dx = e.clientX - gesture.last[0];
    const dy = e.clientY - gesture.last[1];
    gesture.last = [e.clientX, e.clientY];
    if (!gesture.dragged) {
      if (Math.hypot(e.clientX - gesture.start[0], e.clientY - gesture.start[1]) <= CLICK_DRAG_TOLERANCE) return;
      gesture.dragged = true;
      // Follow mode: dragging only moves the hole (the window listener above), it does not rotate the view.
      if (settings.followPointer) return;
      canvas.classList.add('dragging');
      // The native app only rotates in manual control; a drag here switches to it, as the arrow keys do.
      if (settings.autoHoverEnabled) setAutoHoverEnabled(false);
      // Apply the movement that crossed the tolerance so the view doesn't jump behind the pointer.
      dragCamera(e.clientX - gesture.start[0], -(e.clientY - gesture.start[1]));
      return;
    }
    if (settings.followPointer) return;
    dragCamera(dx, -dy);
  });

  const endGesture = (e, cancelled) => {
    if (!gesture || e.pointerId !== gesture.id) return;
    const wasClick = !cancelled && !gesture.dragged && !touchSequenceHadPinch && gesture.hole === undefined;
    if (gesture.hole !== undefined) {
      threeBody.release();
      canvas.classList.remove('grabbing');
    }
    if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
    canvas.classList.remove('dragging');
    gesture = null;
    // A click without a drag opens the Quick Menu (surfaceClicked).
    if (wasClick) setDockVisible(true);
  };
  canvas.addEventListener('pointerup', (e) => endGesture(e, false));
  canvas.addEventListener('pointercancel', (e) => endGesture(e, true));
  canvas.addEventListener('lostpointercapture', (e) => endGesture(e, true));

  // Scroll zooms; a trackpad pinch arrives in Chrome as a wheel event with ctrlKey set.
  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? canvas.clientHeight : 1;
      const deltaY = e.deltaY * unit;
      if (e.ctrlKey) {
        // Chrome reports pinch as deltaY ≈ -100 x magnification; native uses -magnification * 0.42.
        adjustCameraZoom(deltaY * 0.0042);
      } else {
        // Browser deltaY is the negated NSEvent.scrollingDeltaY; native uses scrollingDeltaY * 0.0028.
        adjustCameraZoom(-deltaY * 0.0028);
      }
    },
    { passive: false }
  );
  // Safari sends pinch as gesture events instead.
  let lastGestureScale = 1;
  // iOS Safari ignores user-scalable=no; without this a pinch on the menu zooms the whole page.
  document.addEventListener('gesturestart', (e) => e.preventDefault());
  // iOS Safari sends these for touch pinches too, which the pointer handler above already zooms.
  canvas.addEventListener('gesturestart', (e) => {
    e.preventDefault();
    lastGestureScale = 1;
  });
  canvas.addEventListener('gesturechange', (e) => {
    e.preventDefault();
    if (touches.size > 0) return;
    adjustCameraZoom(-(e.scale - lastGestureScale) * 0.42);
    lastGestureScale = e.scale;
  });
}

// ---------------------------------------------------------------------------------------------------
// Keyboard (NativeMetalView.keyDown)

const shortcutKeys = {
  Escape: 'Escape',
  Tab: 'Tab',
  ArrowLeft: 'ArrowLeft',
  ArrowRight: 'ArrowRight',
  ArrowUp: 'ArrowUp',
  ArrowDown: 'ArrowDown',
  ']': 'BracketRight',
  '[': 'BracketLeft',
  ' ': 'Space',
  a: 'KeyA',
  f: 'KeyF',
  c: 'KeyC',
  i: 'KeyI',
  t: 'KeyT',
  s: 'KeyS',
};

window.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  // Typing in a text field keeps its keys; a slider or checkbox left focused does not swallow the shortcuts.
  const typing = e.target instanceof HTMLInputElement && !['range', 'checkbox', 'radio', 'button'].includes(e.target.type);
  if (typing && e.key !== 'Escape') return;
  if (e.target instanceof HTMLInputElement && e.target.type === 'range' && e.key.startsWith('Arrow')) e.target.blur();
  // The typed character first, then the physical key (e.code), so the shortcuts also work while a Korean
  // (or any other) input source turns A into ㅁ.
  const key = shortcutKeys[e.key] || shortcutKeys[e.key.toLowerCase()] || e.code;
  switch (key) {
    case 'Escape':
      setDockVisible(dock.hidden);
      break;
    case 'BracketRight':
      stepBackground(1);
      break;
    case 'BracketLeft':
      stepBackground(-1);
      break;
    case 'ArrowLeft':
      nudgeManualFrame(-1, 0);
      break;
    case 'ArrowRight':
      nudgeManualFrame(1, 0);
      break;
    case 'ArrowDown':
      nudgeManualFrame(0, -1);
      break;
    case 'ArrowUp':
      nudgeManualFrame(0, 1);
      break;
    case 'Space':
      setPaused(!state.paused);
      break;
    case 'KeyA':
      // From follow mode, A goes to hover (not manual), like the Hover chip.
      setAutoHoverEnabled(settings.followPointer || !settings.autoHoverEnabled);
      break;
    case 'KeyF':
      setFollowPointer(!settings.followPointer);
      break;
    case 'KeyC':
      state.manualFrameTarget = [0, 0];
      invalidateSceneCaches();
      break;
    case 'Tab':
      setHudVisible(!settings.hudVisible);
      break;
    case 'KeyI':
      setPhotoInfoVisible(!settings.photoInfoVisible);
      break;
    case 'KeyT':
      setHoleCount((settings.holeCount % 3) + 1);
      break;
    case 'KeyV':
      setView(settings.view === 'sky' ? 'fixed' : 'sky');
      break;
    case 'KeyS':
      setSound(!settings.sound);
      break;
    case 'KeyG':
      setGas(!settings.gas);
      break;
    default:
      return;
  }
  e.preventDefault();
});

// ---------------------------------------------------------------------------------------------------

async function main() {
  translatePage();
  try {
    await initGPU();
  } catch (error) {
    console.error(error);
    showError(String(error.message || error));
    return;
  }
  if (params.has('hud')) settings.hudVisible = params.get('hud') !== '0';
  wireDock();
  startSoundOnFirstGesture();
  setDockVisible(false);
  resizeCanvas();
  requestSky();
  requestAnimationFrame(frame);
  if (params.get('bench') === '1') runBench();
}

async function runBench() {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  while (!firstSkyLoaded) await wait(100);
  const seconds = Number(params.get('seconds') || 6);
  const results = [];
  const median = (a) => {
    const s = [...a].sort((x, y) => x - y);
    return s.length ? s[Math.floor(s.length / 2)] : 0;
  };
  for (const presetId of ['light', 'medium']) {
    for (const scale of [null, 1.0, 0.9, 0.75, 0.6, 0.5]) {
      setPreset(presetId);
      bench.fixedScale = scale;
      await wait(1500);
      bench.gpuSamples = [];
      bench.frames = 0;
      bench.sceneFrames = 0;
      bench.collecting = true;
      const t0 = performance.now();
      await wait(seconds * 1000);
      bench.collecting = false;
      const elapsed = (performance.now() - t0) / 1000;
      results.push({
        preset: presetId,
        mode: scale === null ? 'adaptive (app default)' : `fixed scale ${scale}`,
        renderScale: +(state.dynamicSceneRenderScale * preset().renderScale).toFixed(3),
        sceneSize: stats.sceneSize.join('x'),
        displayFps: +(bench.frames / elapsed).toFixed(1),
        sceneFps: +(bench.sceneFrames / elapsed).toFixed(1),
        sceneGpuMsMedian: +median(bench.gpuSamples).toFixed(2),
        sceneGpuMsP90: +([...bench.gpuSamples].sort((a, b) => a - b)[Math.floor(bench.gpuSamples.length * 0.9)] || 0).toFixed(2),
      });
    }
  }
  const report = {
    userAgent: navigator.userAgent,
    adapter: stats.adapterInfo,
    drawable: `${drawableWidth}x${drawableHeight}`,
    devicePixelRatio: window.devicePixelRatio,
    gpuTiming: stats.gpuTimingSource,
    sky: stats.lastSkyTimings,
    results,
  };
  window.__bhBench = report;
  await fetch('/bench-result', { method: 'POST', body: JSON.stringify(report) }).catch(() => {});
}

main();
