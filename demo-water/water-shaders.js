// Shaders for the water prototype (water.html): black holes over a lake that mirrors the photo sky.
//
// The lake's surface rises under each hole. The surface of still water follows its gravity's
// equipotential, and a hole of mass m at height h above it adds a potential m / sqrt(r^2 + h^2) at
// horizontal distance r. So the water stands higher by about lift * m / sqrt(r^2 + h^2): a low hole
// raises a tall, narrow mound and a high one a low, broad swell. The surface does not jump to that shape.
// It follows it as shallow-water waves do,
//   d2 eta / dt2 = c^2 laplacian(eta - eta_eq) - damping * d eta / dt,
// so a hole moving faster than the waves leaves a V-shaped wake, and one rising or dropping sends out rings.
//
// The ray tracing and disk shading are the web app's three-body path (src/shaders.js threeBodyColor and
// webAdiskColor). Here a ray that meets the water is reflected about the surface normal (Fresnel weighted)
// and traced on, so the mirrored sky and the holes' mirror images are lensed as well.

export const waterShader = /* wgsl */ `
struct W {
  // Grid's min corner (world x, z), its size L (world units), and cells along a side.
  grid: vec4f,
  // Step (s), wave speed c, damping, lift.
  params: vec4f,
  // Each hole: world position, and its mass (0: none).
  holes: array<vec4f, 3>,
  // The pull's mean height over the lake (subtracted: see eqAt), viscosity, and 1 to start the lake at
  // rest at its equilibrium (the first step).
  extra: vec4f,
};
@group(0) @binding(0) var<uniform> w: W;
@group(0) @binding(1) var src: texture_2d<f32>;
@group(0) @binding(2) var dst: texture_storage_2d<rgba16float, write>;

// Where the water would stand at rest under the holes now (the equilibrium tide): along the potential,
// lift * m / distance for each hole, less its mean over the lake. The lake neither gains nor loses water, so a
// pull that grows everywhere at once cannot raise it all; only the potential's shape (higher under a hole,
// lower away from it) moves water. (Without the mean taken off, the part that rose everywhere had no way
// to settle: a flat offset feels no slope, so the water inside drifted away from the level at the edge and
// a square step stood round the grid.)
fn eqAt(xz: vec2f) -> f32 {
  var h = -w.extra.x;
  for (var b = 0; b < 3; b++) {
    let hole = w.holes[b];
    if (hole.w <= 0.0) { continue; }
    let d = xz - hole.xz;
    h += w.params.w * hole.w * inverseSqrt(dot(d, d) + max(hole.y, 1.0) * max(hole.y, 1.0));
  }
  return h;
}

fn cellXZ(c: vec2i) -> vec2f {
  return w.grid.xy + (vec2f(c) + 0.5) * (w.grid.z / w.grid.w);
}

fn neighbour(c: vec2i, n: i32) -> f32 {
  let k = clamp(c, vec2i(0), vec2i(n - 1));
  return textureLoad(src, k, 0).r - eqAt(cellXZ(k));
}

fn neighbourSpeed(c: vec2i, n: i32) -> f32 {
  return textureLoad(src, clamp(c, vec2i(0), vec2i(n - 1)), 0).g;
}

@compute @workgroup_size(8, 8)
fn stepWater(@builtin(global_invocation_id) id: vec3u) {
  let n = i32(w.grid.w);
  let c = vec2i(id.xy);
  if (c.x >= n || c.y >= n) { return; }
  let dx = w.grid.z / w.grid.w;
  let dt = w.params.x;
  let here = textureLoad(src, c, 0);
  let e0 = eqAt(cellXZ(c));
  let lap = (neighbour(c + vec2i(1, 0), n) + neighbour(c - vec2i(1, 0), n) + neighbour(c + vec2i(0, 1), n) +
    neighbour(c - vec2i(0, 1), n) - 4.0 * (here.r - e0)) / (dx * dx);
  // Viscosity: damps a wave as its wavenumber squared, so ripples a few cells long die within a fraction of
  // a second (they were left ringing and crossed into sharp, broken crests) while the long tidal swells
  // keep going.
  let lapSpeed = (neighbourSpeed(c + vec2i(1, 0), n) + neighbourSpeed(c - vec2i(1, 0), n) +
    neighbourSpeed(c + vec2i(0, 1), n) + neighbourSpeed(c - vec2i(0, 1), n) - 4.0 * here.g) / (dx * dx);
  var vel = here.g + dt * (w.params.y * w.params.y * lap - w.params.z * here.g + w.extra.y * lapSpeed);
  var eta = here.r + dt * vel;
  if (w.extra.z > 0.5) {
    vel = 0.0;
    eta = e0;
  }
  // A sponge round the edge soaks up the waves (no reflections back in) and holds the water at rest there.
  let edge = f32(min(min(c.x, n - 1 - c.x), min(c.y, n - 1 - c.y)));
  let keep = smoothstep(0.0, 32.0, edge);
  vel *= mix(0.9, 1.0, keep);
  eta = mix(e0, eta, mix(0.92, 1.0, keep));
  textureStore(dst, c, vec4f(eta, vel, e0, 1.0));
}
`;

export const renderShader = /* wgsl */ `
struct U {
  resolution: vec2f,
  time: f32,
  fov: f32,
  camPos: vec3f,
  aspect: f32,
  forward: vec3f,
  lift: f32,
  right: vec3f,
  ambient: f32,
  up: vec3f,
  photoAspect: f32,
  // Each hole: world position, lensing mass (its Schwarzschild radius in world units; 0: none).
  bodies: array<vec4f, 3>,
  // Each disk's orientation (quaternion turning its frame, plane x-z and spin axis +y, into the world).
  frames: array<vec4f, 3>,
  tides: vec4f,
  tideAngles: vec4f,
  flares: vec4f,
  flareRadii: vec4f,
  // Height grid's min corner (x, z), size, and the highest the water stands anywhere (for the ray test).
  grid: vec4f,
  // Photo sky: azimuth span, elevation span (radians), base mip level, water roughness blur.
  sky: vec4f,
  // Water: reflectance straight on (F0; 0.02 for real water), disk light on the water, reflection
  // brightness (1: physical), unused.
  look: vec4f,
  // Each hole's mass as the water feels it (0: none).
  masses: vec4f,
};

@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var photoTex: texture_2d<f32>;
@group(0) @binding(2) var colorMap: texture_2d<f32>;
@group(0) @binding(3) var clampSampler: sampler;
@group(0) @binding(4) var mirrorSampler: sampler;
@group(0) @binding(5) var heightTex: texture_2d<f32>;

const kPi = 3.141592653589793;
const kEventHorizonRadius = 1.0;
const kMaxTraceSteps = 420;
const kThreeBodyTailRadii = 60.0;
const kPhotonCapture = 1.45;
const kThreeBodyDiskOuter = 6.5;
const kKeplerRate = 2.63;
const kKeplerFlowPeriod = 3.0;
const kTidePitch = 2.5;
// The app's disk look (main.js DISK).
const kDiskHeight = 0.83;
const kDiskInnerRadius = 3.3;
const kDiskOuterRadius = 10.5;
const kDiskLit = 0.39;
const kDiskDensityV = 4.6;
const kDiskDensityH = 4.1;
const kDiskNoiseScale = 1.85;
const kDiskNoiseLod = 4;

struct VOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
};

@vertex
fn fullscreenVertex(@builtin(vertex_index) vid: u32) -> VOut {
  var p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  var out: VOut;
  out.pos = vec4f(p[vid], 0.0, 1.0);
  out.uv = p[vid] * 0.5 + 0.5;
  return out;
}

fn permute(x: vec4f) -> vec4f {
  return (((x * 34.0) + 1.0) * x) % vec4f(289.0);
}

fn taylorInvSqrt(r: vec4f) -> vec4f {
  return 1.79284291400159 - 0.85373472095314 * r;
}

fn snoise(v: vec3f) -> f32 {
  let c = vec2f(1.0 / 6.0, 1.0 / 3.0);
  let d = vec4f(0.0, 0.5, 1.0, 2.0);
  var i = floor(v + dot(v, c.yyy));
  let x0 = v - i + dot(i, c.xxx);
  let g = step(x0.yzx, x0.xyz);
  let l = 1.0 - g;
  let i1 = min(g.xyz, l.zxy);
  let i2 = max(g.xyz, l.zxy);
  let x1 = x0 - i1 + c.xxx;
  let x2 = x0 - i2 + 2.0 * c.xxx;
  let x3 = x0 - 1.0 + 3.0 * c.xxx;
  i = i % vec3f(289.0);
  let p = permute(permute(permute(i.z + vec4f(0.0, i1.z, i2.z, 1.0)) + i.y +
                          vec4f(0.0, i1.y, i2.y, 1.0)) +
                  i.x + vec4f(0.0, i1.x, i2.x, 1.0));
  let n_ = 1.0 / 7.0;
  let ns = n_ * d.wyz - d.xzx;
  let j = p - 49.0 * floor(p * ns.z * ns.z);
  let x_ = floor(j * ns.z);
  let y_ = floor(j - 7.0 * x_);
  let x = x_ * ns.x + ns.yyyy;
  let y = y_ * ns.x + ns.yyyy;
  let h = 1.0 - abs(x) - abs(y);
  let b0 = vec4f(x.xy, y.xy);
  let b1 = vec4f(x.zw, y.zw);
  let s0 = floor(b0) * 2.0 + 1.0;
  let s1 = floor(b1) * 2.0 + 1.0;
  let sh = -step(h, vec4f(0.0));
  let a0 = b0.xzyw + s0.xzyw * sh.xxyy;
  let a1 = b1.xzyw + s1.xzyw * sh.zzww;
  var p0 = vec3f(a0.xy, h.x);
  var p1 = vec3f(a0.zw, h.y);
  var p2 = vec3f(a1.xy, h.z);
  var p3 = vec3f(a1.zw, h.w);
  let norm = taylorInvSqrt(vec4f(dot(p0, p0), dot(p1, p1), dot(p2, p2), dot(p3, p3)));
  p0 *= norm.x;
  p1 *= norm.y;
  p2 *= norm.z;
  p3 *= norm.w;
  var m = max(0.6 - vec4f(dot(x0, x0), dot(x1, x1), dot(x2, x2), dot(x3, x3)), vec4f(0.0));
  m *= m;
  return 42.0 * dot(m * m, vec4f(dot(p0, x0), dot(p1, x1), dot(p2, x2), dot(p3, x3)));
}

fn safeNormalize(v: vec3f, fallbackValue: vec3f) -> vec3f {
  let len2 = dot(v, v);
  if (len2 < 1e-8) {
    return fallbackValue;
  }
  return v * inverseSqrt(len2);
}

fn toSpherical(p: vec3f) -> vec3f {
  let rho = length(p);
  return vec3f(rho, atan2(p.z, p.x), asin(p.y / max(rho, 0.0001)));
}

struct DiskState {
  color: vec3f,
  alpha: f32,
};

fn diskNoise(coord: vec3f) -> f32 {
  var noiseValue = 1.0;
  for (var i = 0; i < kDiskNoiseLod; i++) {
    let fi = f32(i) + 1.0;
    noiseValue *= 0.5 * snoise(coord * fi * fi * kDiskNoiseScale) + 0.5;
  }
  return noiseValue;
}

// src/shaders.js webAdiskColor, with the app's disk settings folded in.
fn diskColor(pos: vec3f, viewDir: vec3f, stateIn: DiskState, outerLimit: f32, gain: f32, height: f32, tide: f32, tideAngle: f32, kepler: f32) -> DiskState {
  var state = stateIn;
  let innerRadius = max(kDiskInnerRadius, kEventHorizonRadius * 1.08);
  let outerRadius = max(outerLimit, innerRadius + 0.8);
  var density = max(0.0, 1.0 - length(pos / vec3f(outerRadius, height, outerRadius)));
  if (density < 0.001) {
    return state;
  }
  density *= pow(max(1.0 - abs(pos.y) / height, 0.0), kDiskDensityV);
  density *= smoothstep(innerRadius, innerRadius * 1.1, length(pos));
  if (density < 0.001) {
    return state;
  }
  var sphericalCoord = toSpherical(pos);
  sphericalCoord.y *= 2.0;
  sphericalCoord.z *= 4.0;
  density *= 1.0 / pow(max(sphericalCoord.x, 1.0), kDiskDensityH);
  density *= 16000.0;
  if (tide > 0.001) {
    let r = length(pos.xz);
    let arms = cos(2.0 * (atan2(pos.z, pos.x) - tideAngle + kTidePitch * log(r / outerRadius)));
    density *= max(0.0, 1.0 + tide * smoothstep(innerRadius * 1.2, outerRadius, r) * arms);
  }
  let rho = max(sphericalCoord.x, 1.1);
  let omega = kepler / (sqrt(rho) * (rho - 1.0));
  let cycle = u.time / kKeplerFlowPeriod;
  let phaseA = fract(cycle);
  let phaseB = fract(cycle + 0.5);
  var coordA = sphericalCoord;
  var coordB = sphericalCoord;
  coordA.y -= 2.0 * omega * phaseA * kKeplerFlowPeriod;
  coordB.y -= 2.0 * omega * phaseB * kKeplerFlowPeriod;
  let noiseValue = mix(diskNoise(coordB), diskNoise(coordA), 1.0 - abs(2.0 * phaseA - 1.0));

  let dustColor = textureSampleLevel(colorMap, clampSampler, vec2f(clamp(sphericalCoord.x / outerRadius, 0.0, 1.0), 0.5), 0.0).rgb;
  let azimuth = atan2(pos.z, pos.x);
  let orbitDirection = vec3f(-sin(azimuth), 0.0, cos(azimuth));
  let viewDirection = safeNormalize(viewDir, vec3f(0.0, 0.0, 1.0));
  let orbitalSpeed = clamp(sqrt(innerRadius / max(sphericalCoord.x, innerRadius * 1.02)) * 0.58, 0.05, 0.78);
  let cosineToObserver = dot(orbitDirection, viewDirection);
  let gamma = inverseSqrt(max(1.0 - orbitalSpeed * orbitalSpeed, 0.22));
  let dopplerFactor = 1.0 / max(gamma * (1.0 - orbitalSpeed * cosineToObserver), 0.32);
  let approachMask = smoothstep(0.02, 0.92, cosineToObserver);
  let recedeMask = smoothstep(0.02, 0.92, -cosineToObserver);
  var tint = dustColor;
  tint = mix(tint, clamp(tint * vec3f(0.96, 1.02, 1.10) + vec3f(0.06, 0.07, 0.10), vec3f(0.0), vec3f(1.7)), approachMask * 0.42);
  tint = mix(tint, clamp(tint * vec3f(1.14, 0.88, 0.70), vec3f(0.0), vec3f(1.7)), recedeMask * 0.38);
  let gravity = sqrt(clamp(1.0 - 1.0 / max(sphericalCoord.x, 1.0), 0.0, 1.0));
  tint = mix(tint, tint * vec3f(1.22, 0.78, 0.5), clamp((1.0 - gravity) * 1.8, 0.0, 1.0));
  let beaming = pow(clamp(dopplerFactor, 0.52, 2.25), 2.8) * gravity * gravity * gravity;
  let emissive = density * kDiskLit * abs(noiseValue) * beaming * gain;
  state.color += tint * emissive * state.alpha;
  state.alpha *= 1.0 - clamp(emissive * 0.000018, 0.0, 0.16);
  return state;
}

struct SegmentSample {
  inside: bool,
  pos: vec3f,
};

fn closestDiskSegmentSampleLocal(startPos: vec3f, endPos: vec3f, outerRadius: f32, diskHeight: f32, stepSize: f32) -> SegmentSample {
  let delta = endPos - startPos;
  let startAbsY = abs(startPos.y);
  let endAbsY = abs(endPos.y);
  var t = 0.0;
  if (abs(delta.y) > 1e-6) {
    t = clamp(-startPos.y / delta.y, 0.0, 1.0);
  } else {
    t = select(1.0, 0.0, startAbsY <= endAbsY);
  }
  let planeSample = mix(startPos, endPos, t);
  let quarterSample = mix(startPos, endPos, 0.25);
  let midpointSample = mix(startPos, endPos, 0.5);
  let threeQuarterSample = mix(startPos, endPos, 0.75);
  var bestSample = planeSample;
  var bestAbsY = abs(planeSample.y);
  if (startAbsY < bestAbsY) { bestSample = startPos; bestAbsY = startAbsY; }
  if (endAbsY < bestAbsY) { bestSample = endPos; bestAbsY = endAbsY; }
  if (abs(midpointSample.y) < bestAbsY) { bestSample = midpointSample; bestAbsY = abs(midpointSample.y); }
  if (abs(quarterSample.y) < bestAbsY) { bestSample = quarterSample; bestAbsY = abs(quarterSample.y); }
  if (abs(threeQuarterSample.y) < bestAbsY) { bestSample = threeQuarterSample; bestAbsY = abs(threeQuarterSample.y); }
  let heightLimit = max(0.13, diskHeight * (1.78 + clamp(stepSize * 1.8, 0.0, 0.46)));
  let segmentReach = max(length(delta) * 0.5, stepSize * 0.52);
  let radialMargin = segmentReach * 0.74;
  let radial = length(bestSample.xz);
  let radialMin = max(kEventHorizonRadius * 0.84 - radialMargin * 0.38, kEventHorizonRadius * 0.54);
  let radialMax = outerRadius + radialMargin * 0.72;
  var result: SegmentSample;
  result.inside = bestAbsY <= heightLimit + segmentReach && radial <= radialMax && radial >= radialMin;
  result.pos = bestSample;
  return result;
}

fn accelAroundMass(pos: vec3f, ray: vec3f, center: vec4f) -> vec3f {
  let relative = pos - center.xyz;
  let h = cross(relative, ray);
  let r2 = max(dot(relative, relative), 0.0001);
  let invR = inverseSqrt(r2);
  return -1.5 * max(center.w, 0.05) * dot(h, h) * relative * (invR / max(r2 * r2, 1e-5));
}

fn threeBodyLocal(world: vec3f, body: vec4f, index: i32) -> vec3f {
  let frame = u.frames[index];
  let v = (world - body.xyz) / max(body.w, 0.05);
  let q = -frame.xyz;
  return v + 2.0 * cross(q, cross(q, v) + frame.w * v);
}

// ---- The lake ----

// Where still water would stand under the holes (see the top of this file).
// The equilibrium tide, as the water step's eqAt (less the mean over the lake, look.w).
fn eqHeight(xz: vec2f) -> f32 {
  var h = -u.look.w;
  for (var b = 0; b < 3; b++) {
    let m = u.masses[b];
    if (m <= 0.0) { continue; }
    let d = xz - u.bodies[b].xz;
    let height = max(u.bodies[b].y, 1.0);
    h += u.lift * m * inverseSqrt(dot(d, d) + height * height);
  }
  return h;
}

// Small wind waves on top: a few deep-water trains (speed sqrt(g / k), g = 9.8 world units / s^2). A
// train finer than the pixel's footprint on the water (world units) is faded out, not left to alias into
// glitter.
fn ripple(xz: vec2f, k: vec2f, amplitude: f32, footprint: f32) -> f32 {
  let wavenumber = length(k);
  let keep = exp(-pow(wavenumber * footprint * 0.6, 2.0));
  return amplitude * keep * sin(dot(xz, k) + u.time * sqrt(9.8 * wavenumber));
}

fn ripples(xz: vec2f, footprint: f32) -> f32 {
  var h = 0.0;
  h += ripple(xz, vec2f(0.62, 0.38), 0.50, footprint);
  h += ripple(xz, vec2f(-0.55, 1.15), 0.30, footprint);
  h += ripple(xz, vec2f(2.1, -1.3), 0.16, footprint);
  h += ripple(xz, vec2f(-3.6, -2.9), 0.08, footprint);
  h += ripple(xz, vec2f(6.3, 4.1), 0.035, footprint);
  return h * u.ambient;
}

fn waterHeightAt(xz: vec2f, footprint: f32) -> f32 {
  let uv = (xz - u.grid.xy) / u.grid.z;
  var h = eqHeight(xz);
  if (all(uv > vec2f(0.0)) && all(uv < vec2f(1.0))) {
    let edge = min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y));
    h = mix(h, textureSampleLevel(heightTex, clampSampler, uv, 0.0).r, smoothstep(0.0, 0.05, edge));
  }
  return h + ripples(xz, footprint);
}

// Rays meet the smooth surface (the mounds and their waves); the wind ripples only tilt its normal. A
// long, grazing ray sampled against the ripples would catch a different crest in each column of pixels and
// come out in stripes.
fn surfaceGap(p: vec3f, footprint: f32) -> f32 {
  return p.y - waterHeightAt(p.xz, 1e4);
}

fn waterNormal(xz: vec2f, footprint: f32) -> vec3f {
  let e = max(0.05, footprint * 0.5);
  let hx = waterHeightAt(xz + vec2f(e, 0.0), footprint) - waterHeightAt(xz - vec2f(e, 0.0), footprint);
  let hz = waterHeightAt(xz + vec2f(0.0, e), footprint) - waterHeightAt(xz - vec2f(0.0, e), footprint);
  return normalize(vec3f(-hx, 2.0 * e, -hz));
}

// Where the water cuts a straight piece of ray from above (a) to b: (point, 1), or (b, 0) for none.
fn findSurface(a: vec3f, b: vec3f, samples: i32, footprint: f32) -> vec4f {
  if (surfaceGap(a, footprint) <= 0.0) {
    return vec4f(a, 1.0);
  }
  var previous = a;
  for (var i = 1; i <= samples; i++) {
    let p = mix(a, b, f32(i) / f32(samples));
    if (surfaceGap(p, footprint) <= 0.0) {
      var lo = previous;
      var hi = p;
      for (var k = 0; k < 7; k++) {
        let mid = 0.5 * (lo + hi);
        if (surfaceGap(mid, footprint) > 0.0) { lo = mid; } else { hi = mid; }
      }
      return vec4f(0.5 * (lo + hi), 1.0);
    }
    previous = p;
  }
  return vec4f(b, 0.0);
}

// A straight ray from pos on to the water, if it heads down to it.
fn straightToWater(pos: vec3f, dir: vec3f, footprint: f32) -> vec4f {
  if (dir.y > -1e-4) {
    return vec4f(pos, 0.0);
  }
  let top = u.grid.w;
  let bottom = -u.look.w * 1.6 - u.ambient * 1.2 - 0.1;
  var a = pos;
  if (pos.y > top) {
    a = pos + dir * ((pos.y - top) / -dir.y);
  }
  let b = pos + dir * ((pos.y - bottom) / -dir.y);
  return findSurface(a, b, 24, footprint);
}

struct Trace {
  // Disk light gathered (linear), and the photon-ring glow (display).
  disk: vec3f,
  glow: vec3f,
  transmit: f32,
  direction: vec3f,
  pos: vec3f,
  captured: bool,
  hitWater: bool,
  closest: f32,
};

// src/shaders.js threeBodyColor, stopping where the ray meets the water.
fn trace(startPos: vec3f, startDir: vec3f, footprint: f32) -> Trace {
  var pos = startPos;
  var direction = normalize(startDir);
  var captured = false;
  var hitWater = false;
  var disk: DiskState;
  disk.color = vec3f(0.0);
  disk.alpha = 1.0;
  var closest = 1000.0;
  let diskHalfHeight = kDiskHeight * clamp(kThreeBodyDiskOuter / kDiskOuterRadius, 0.4, 1.0);
  let slabHalfHeight = kDiskHeight * 1.8;
  var straight = true;
  for (var i = 0; i < kMaxTraceSteps; i++) {
    var nearest = 1e6;
    var nearestRadii = 1e6;
    var leaving = true;
    var stepLimit = 6.0;
    var sampleDisk = array<bool, 3>(false, false, false);
    for (var b = 0; b < 3; b++) {
      let body = u.bodies[b];
      if (body.w <= 0.0) { continue; }
      let relative = pos - body.xyz;
      let distance = length(relative);
      let mass = max(body.w, 0.05);
      nearest = min(nearest, distance);
      nearestRadii = min(nearestRadii, distance / mass);
      closest = min(closest, distance / mass);
      if (distance < kPhotonCapture * mass) {
        captured = true;
      }
      if (distance < kThreeBodyDiskOuter * 1.25 * mass) {
        let localPos = threeBodyLocal(pos, body, b);
        let toDisk = max(abs(localPos.y) - slabHalfHeight, length(localPos.xz) - kThreeBodyDiskOuter * 1.1);
        stepLimit = min(stepLimit, max(0.3, toDisk * 0.8) * mass);
        sampleDisk[b] = toDisk < 0.5;
      }
      leaving = leaving && dot(relative, direction) > 0.0;
    }
    if (captured || disk.alpha < 0.02) {
      straight = false;
      break;
    }
    if (leaving && nearestRadii > kThreeBodyTailRadii) {
      var tail = vec3f(0.0);
      for (var b = 0; b < 3; b++) {
        let body = u.bodies[b];
        if (body.w <= 0.0) { continue; }
        let relative = pos - body.xyz;
        let along = dot(relative, direction);
        let offset = relative - along * direction;
        let impact = max(length(offset), 1e-4);
        let c = along / max(length(relative), 1e-4);
        tail -= offset / impact * ((max(body.w, 0.05) / impact) * (1.0 - 1.5 * c + 0.5 * c * c * c));
      }
      direction = normalize(direction + tail);
      break;
    }
    let stepLength = clamp(nearest * clamp(0.015 * nearestRadii, 0.09, 0.3), 0.02, stepLimit);
    var ray = direction * stepLength;
    let midpoint = pos + ray * 0.5;
    var bend = vec3f(0.0);
    for (var b = 0; b < 3; b++) {
      if (u.bodies[b].w <= 0.0) { continue; }
      bend += accelAroundMass(midpoint, ray, u.bodies[b]);
    }
    ray += bend;
    let previousPos = pos;
    pos += ray;
    direction = normalize(ray);

    if (pos.y < u.grid.w && surfaceGap(pos, footprint) <= 0.0) {
      let hit = findSurface(previousPos, pos, 1, footprint);
      pos = hit.xyz;
      hitWater = true;
      straight = false;
      break;
    }

    for (var b = 0; b < 3; b++) {
      if (!sampleDisk[b]) {
        continue;
      }
      let body = u.bodies[b];
      let mass = max(body.w, 0.05);
      let localStart = threeBodyLocal(previousPos, body, b);
      let localEnd = threeBodyLocal(pos, body, b);
      let localView = normalize(threeBodyLocal(body.xyz - direction, body, b));
      let seg = closestDiskSegmentSampleLocal(localStart, localEnd, kThreeBodyDiskOuter, diskHalfHeight, stepLength / mass);
      if (seg.inside) {
        let ring = (length(seg.pos.xz) - u.flareRadii[b]) / 0.9;
        let gain = 1.0 + u.flares[b] * (0.35 + 2.5 * exp(-ring * ring));
        disk = diskColor(seg.pos, localView, disk, kThreeBodyDiskOuter, gain, diskHalfHeight, u.tides[b], u.tideAngles[b], kKeplerRate / mass);
      }
    }
  }
  if (straight) {
    let hit = straightToWater(pos, direction, footprint);
    if (hit.w > 0.5) {
      pos = hit.xyz;
      hitWater = true;
    }
  }
  let ring = exp(-pow((closest - 1.58) / 0.13, 2.0)) * 0.22 + exp(-pow((closest - 1.9) / 0.2, 2.0)) * 0.12 +
    exp(-pow((closest - 2.3) / 0.28, 2.0)) * 0.05;
  var glow = vec3f(1.0, 0.95, 0.86) * ring * (0.54 + kDiskLit * 0.18);
  if (captured) {
    glow *= smoothstep(1.08, 1.48, closest);
  }
  var result: Trace;
  result.disk = disk.color;
  result.glow = glow;
  result.transmit = disk.alpha;
  result.direction = direction;
  result.pos = pos;
  result.captured = captured;
  result.hitWater = hitWater;
  result.closest = closest;
  return result;
}

// The photo as the sky: its bottom edge on the horizon, spanning u.sky.x radians round and u.sky.y up,
// mirrored beyond (the sampler mirror-repeats).
fn skyColor(dir: vec3f, blur: f32) -> vec3f {
  let azimuth = atan2(dir.x, -dir.z);
  let elevation = asin(clamp(abs(dir.y), 0.0, 1.0));
  let uv = vec2f(0.5 + azimuth / u.sky.x, 1.0 - elevation / u.sky.y);
  return textureSampleLevel(photoTex, mirrorSampler, uv, u.sky.z + blur).rgb;
}

fn toneMap(colorIn: vec3f) -> vec3f {
  var color = max(colorIn, vec3f(0.0));
  color = 1.0 - exp(-color * 1.15);
  return pow(color, vec3f(1.0 / 2.2));
}

// Light from each hole's disk falling on the water (a warm pool under it, by inverse square).
fn diskSpill(p: vec3f, n: vec3f) -> vec3f {
  var light = vec3f(0.0);
  for (var b = 0; b < 3; b++) {
    let body = u.bodies[b];
    if (body.w <= 0.0) { continue; }
    let d = body.xyz - p;
    let r2 = dot(d, d);
    let reach = body.w * kThreeBodyDiskOuter;
    light += vec3f(1.0, 0.58, 0.26) * 0.9 * reach * reach / (r2 + reach * reach) * max(dot(n, d * inverseSqrt(r2)), 0.0);
  }
  return light;
}

@fragment
fn waterFragment(in: VOut) -> @location(0) vec4f {
  let offset = in.uv - 0.5;
  var dir = normalize(u.forward + u.right * (offset.x * u.fov * u.aspect) + u.up * (offset.y * u.fov));
  var pos = u.camPos;
  var diskLight = vec3f(0.0);
  var display = vec3f(0.0);
  var throughput = 1.0;
  var blur = 0.0;
  var travelled = 0.0;
  var rayFootprint = 0.0;
  let pixelAngle = u.fov / u.resolution.y;
  for (var bounce = 0; bounce < 3; bounce++) {
    let t = trace(pos, dir, rayFootprint);
    diskLight += t.disk * throughput;
    display += t.glow * throughput;
    let carried = throughput * t.transmit;
    if (t.captured) {
      break;
    }
    // Near a shadow the rays fan out over the whole photo from pixel to pixel: read it blurred there.
    blur += (1.0 - smoothstep(1.6, 3.0, t.closest)) * 4.0;
    if (!t.hitWater || bounce == 2) {
      display += skyColor(t.direction, blur) * carried;
      break;
    }
    travelled += length(t.pos - pos);
    // The pixel's footprint on the water: stretched along the view the more it grazes the surface.
    let footprint = travelled * pixelAngle / max(abs(t.direction.y), 0.12);
    let n = waterNormal(t.pos.xz, footprint);
    let cosine = clamp(dot(-t.direction, n), 0.0, 1.0);
    let f0 = u.look.x;
    let fresnel = f0 + (1.0 - f0) * pow(1.0 - cosine, 5.0);
    let body = vec3f(0.004, 0.016, 0.026) + diskSpill(t.pos, n) * u.look.y;
    display += body * (1.0 - fresnel) * carried;
    throughput = carried * fresnel * u.look.z;
    // A rippled surface mirrors a little blurred, more the steeper it is.
    blur += u.sky.w * (1.0 - n.y) * 60.0 + 0.6;
    dir = reflect(t.direction, n);
    if (u.masses.w > 0.5 && bounce == 0) {
      let mode = i32(u.masses.w);
      if (mode == 1) { return vec4f(n * 0.5 + 0.5, 1.0); }
      if (mode == 2) { return vec4f(max(dir.y, 0.0) * 10.0, max(-dir.y, 0.0) * 10.0, 0.0, 1.0); }
      if (mode == 3) {
        let again = trace(t.pos + n * (0.02 + footprint * 0.05), normalize(vec3f(dir.x, max(dir.y, 0.002), dir.z)), footprint);
        return vec4f(select(0.0, 1.0, again.hitWater), select(0.0, 1.0, again.captured), fract(t.pos.y * 4.0), 1.0);
      }
      if (mode == 4) { return vec4f(fract(t.pos.y * 2.0), footprint, 0.0, 1.0); }
    }
    dir.y = max(dir.y, 0.002);
    dir = normalize(dir);
    pos = t.pos + n * (0.02 + footprint * 0.05);
    rayFootprint = footprint;
  }
  return vec4f(toneMap(diskLight) + display, 1.0);
}
`;
