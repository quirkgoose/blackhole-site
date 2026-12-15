// Shaders for the water prototype (water/index.html): a lake on a small planet, and above it the sky of a
// universe where black holes roam (src/three-body.js), far off. The lake mirrors that sky.
//
// The planet is tiny next to the holes' distance, so the lake sits at a single point of their field. It
// does not rise under them; what reaches it is the field's change. A planet falls freely with the pull,
// so the water feels only the part that is not the same across it, and over a lake that is a slope:
// still water stands level to the local gravity it feels, and a pull that changes sideways tips that
// level. water.js measures the holes' pull at the planet and turns its sideways change (the change, less
// its slow average: a steady pull tips nothing it has not long settled to) into the slope the lake would
// settle to, eqAt. The lake follows it as shallow water does:
//   d2 eta / dt2 = c^2 laplacian(eta - eta_eq) - damping * d eta / dt,
// with no flow through the shore. A uniform slope moves no water in the open (its laplacian is 0): it
// pushes water against one shore and draws it from the other, and the lake sloshes back and forth (a
// seiche, as wind and pressure set lakes rocking on Earth), with rings of smaller waves from the shore.
//
// Rays from the eye that head down meet the lake (or the dark shore round it) and are reflected about the
// surface's normal, Fresnel weighted; every ray up, from the eye or off the water, goes out into the sky
// from the planet and is traced past the holes as the web app's three-body path (src/shaders.js
// threeBodyColor, webAdiskColor). The lake is too small to be seen from the holes' side: no traced ray
// comes back to it.

export const waterShader = /* wgsl */ `
struct W {
  // Grid's min corner (x, z), its size L, and cells along a side.
  grid: vec4f,
  // Step (s), wave speed c, damping, viscosity.
  params: vec4f,
  // The slope still water would stand at (rise per unit along x and z), and the lake's centre (x, z).
  tilt: vec4f,
  // The lake's radius, 1 to start it at rest at its equilibrium (the first step), unused, unused.
  lake: vec4f,
};
@group(0) @binding(0) var<uniform> w: W;
@group(0) @binding(1) var src: texture_2d<f32>;
@group(0) @binding(2) var dst: texture_storage_2d<rgba16float, write>;

// Where the water would stand at rest now: level to the gravity it feels, tipped by the holes' changing
// pull (see the top of this file). Measured from the lake's middle, so the lake keeps its volume.
fn eqAt(xz: vec2f) -> f32 {
  return dot(w.tilt.xy, xz - w.tilt.zw);
}

fn cellXZ(c: vec2i) -> vec2f {
  return w.grid.xy + (vec2f(c) + 0.5) * (w.grid.z / w.grid.w);
}

fn inLake(c: vec2i) -> bool {
  let n = i32(w.grid.w);
  if (any(c < vec2i(0)) || any(c >= vec2i(n))) { return false; }
  return distance(cellXZ(c), w.tilt.zw) < w.lake.x;
}

// A cell across the shore stands in as the cell itself: no water flows through the shore (it reflects).
fn offset(c: vec2i, here: vec2i) -> f32 {
  let k = select(here, c, inLake(c));
  return textureLoad(src, k, 0).r - eqAt(cellXZ(k));
}

fn speed(c: vec2i, here: vec2i) -> f32 {
  return textureLoad(src, select(here, c, inLake(c)), 0).g;
}

@compute @workgroup_size(8, 8)
fn stepWater(@builtin(global_invocation_id) id: vec3u) {
  let n = i32(w.grid.w);
  let c = vec2i(id.xy);
  if (c.x >= n || c.y >= n) { return; }
  let e0 = eqAt(cellXZ(c));
  if (!inLake(c)) {
    textureStore(dst, c, vec4f(e0, 0.0, e0, 1.0));
    return;
  }
  let dx = w.grid.z / w.grid.w;
  let dt = w.params.x;
  let here = textureLoad(src, c, 0);
  let lap = (offset(c + vec2i(1, 0), c) + offset(c - vec2i(1, 0), c) + offset(c + vec2i(0, 1), c) +
    offset(c - vec2i(0, 1), c) - 4.0 * (here.r - e0)) / (dx * dx);
  // Viscosity: damps a wave as its wavenumber squared, so ripples a few cells long die within a fraction of
  // a second while the long sloshing keeps going.
  let lapSpeed = (speed(c + vec2i(1, 0), c) + speed(c - vec2i(1, 0), c) + speed(c + vec2i(0, 1), c) +
    speed(c - vec2i(0, 1), c) - 4.0 * here.g) / (dx * dx);
  var vel = here.g + dt * (w.params.y * w.params.y * lap - w.params.z * here.g + w.params.w * lapSpeed);
  var eta = here.r + dt * vel;
  if (w.lake.y > 0.5) {
    vel = 0.0;
    eta = e0;
  }
  textureStore(dst, c, vec4f(eta, vel, e0, 1.0));
}
`;

export const renderShader = /* wgsl */ `
struct U {
  resolution: vec2f,
  time: f32,
  fov: f32,
  // The eye, in the lake's frame (the water level at y = 0).
  camPos: vec3f,
  aspect: f32,
  forward: vec3f,
  unused: f32,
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
  // brightness (1: physical), the lake's radius (its middle at x = z = 0).
  look: vec4f,
  // The planet, where every ray into the sky starts (the holes' frame, scene units), and a debug view.
  origin: vec4f,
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
const kThreeBodyDiskOuter = 15.0;
const kKeplerRate = 2.63;
const kKeplerFlowPeriod = 3.0;
const kTidePitch = 2.5;
// The app's disk look (main.js DISK).
const kDiskHeight = 0.83;
const kDiskInnerRadius = 3.3;
const kDiskOuterRadius = 15.0;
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

// The swell: six trains from a spread of directions (mostly one way, as wind sea), lengths and phases, so
// their crests never line up into a lattice (as the Mac app's waterSwell). x: height; yz: its slope.
const kSwell = array<vec4f, 6>(
  vec4f(0.35, 0.21, 0.42, 0.0),
  vec4f(-0.25, 0.29, 0.30, 1.7),
  vec4f(0.95, 0.37, 0.20, 4.1),
  vec4f(-0.80, 0.47, 0.14, 2.6),
  vec4f(0.10, 0.61, 0.10, 5.3),
  vec4f(1.60, 0.83, 0.07, 0.9),
);

fn swell(xz: vec2f, footprint: f32) -> vec3f {
  var sum = vec3f(0.0);
  for (var i = 0; i < 6; i++) {
    let w = kSwell[i];
    let k = w.y * vec2f(sin(w.x), -cos(w.x));
    let keep = exp(-pow(w.y * footprint * 0.6, 2.0));
    let phase = dot(xz, k) + u.time * sqrt(9.8 * w.y) + w.w;
    let a = w.z * keep;
    sum += vec3f(a * sin(phase), a * cos(phase) * k.x, a * cos(phase) * k.y);
  }
  return sum * u.ambient;
}

fn ripples(xz: vec2f, footprint: f32) -> f32 {
  return swell(xz, footprint).x;
}

fn waterHeightAt(xz: vec2f, footprint: f32) -> f32 {
  let uv = clamp((xz - u.grid.xy) / u.grid.z, vec2f(0.0), vec2f(1.0));
  return textureSampleLevel(heightTex, clampSampler, uv, 0.0).r + ripples(xz, footprint);
}

// Rays meet the smooth surface (the mounds and their waves); the wind ripples only tilt its normal. A
// long, grazing ray sampled against the ripples would catch a different crest in each column of pixels and
// come out in stripes.
fn surfaceGap(p: vec3f, footprint: f32) -> f32 {
  return p.y - waterHeightAt(p.xz, 1e4);
}

fn waterNormal(xz: vec2f, footprint: f32) -> vec3f {
  // At least two grid cells apart: closer, the bilinear height is flat within a cell and creased at its
  // edges, and the normals drew a tiled pattern.
  let e = max(u.grid.z / 256.0, footprint * 0.5); // two cells of the 512-cell grid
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
  let bottom = -u.grid.w;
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
  closest: f32,
};

// src/shaders.js threeBodyColor: a ray from the planet out past the holes.
fn trace(startPos: vec3f, startDir: vec3f, footprint: f32) -> Trace {
  var pos = startPos;
  var direction = normalize(startDir);
  var captured = false;
  var disk: DiskState;
  disk.color = vec3f(0.0);
  disk.alpha = 1.0;
  var closest = 1000.0;
  let diskHalfHeight = kDiskHeight * clamp(kThreeBodyDiskOuter / kDiskOuterRadius, 0.4, 1.0);
  let slabHalfHeight = kDiskHeight * 1.8;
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
  // No painted ring glow (src/shaders.js): the photon ring is the disk's own bent light.
  let glow = vec3f(0.0);
  var result: Trace;
  result.disk = disk.color;
  result.glow = glow;
  result.transmit = disk.alpha;
  result.direction = direction;
  result.pos = pos;
  result.captured = captured;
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
    let d = body.xyz - u.origin.xyz;
    let r2 = dot(d, d);
    let reach = body.w * kThreeBodyDiskOuter;
    light += vec3f(1.0, 0.58, 0.26) * 0.9 * reach * reach / (r2 + reach * reach) * max(dot(n, d * inverseSqrt(r2)), 0.0);
  }
  return light;
}

// The sky in direction dir from the planet: disk light (linear, tone-mapped at the end), and the ring's
// glow and the photo (display).
struct Sky {
  disk: vec3f,
  display: vec3f,
};

fn skyFrom(dir: vec3f, blurIn: f32) -> Sky {
  let t = trace(u.origin.xyz, dir, 0.0);
  var sky: Sky;
  sky.disk = t.disk;
  sky.display = t.glow;
  if (!t.captured) {
    // Near a shadow the rays fan out over the whole photo from pixel to pixel: read it blurred there.
    let blur = blurIn + (1.0 - smoothstep(1.6, 3.0, t.closest)) * 4.0;
    sky.display += skyColor(t.direction, blur) * t.transmit;
  }
  return sky;
}

@fragment
fn waterFragment(in: VOut) -> @location(0) vec4f {
  let offset = in.uv - 0.5;
  let dir = normalize(u.forward + u.right * (offset.x * u.fov * u.aspect) + u.up * (offset.y * u.fov));
  let pixelAngle = u.fov / u.resolution.y;
  // The sky's glow low down (the photo's lower part, averaged): far water shows it more than any one part of
  // the sky, and a thin mist lies along the horizon, so sky and water meet softly, not at an edge.
  let haze = textureSampleLevel(photoTex, mirrorSampler, vec2f(0.5, 0.8), u.sky.z + 9.0).rgb;
  let mist = exp(-abs(dir.y) / 0.05) * 0.6;
  if (dir.y >= -1e-4) {
    let sky = skyFrom(dir, 0.0);
    return vec4f(mix(toneMap(sky.disk) + sky.display, haze * 0.85, mist), 1.0);
  }
  // Down: the lake, and past it still water running on to the horizon (no dark shore line across the view).
  // The water is nearly flat beside the ray, so the hit is found by fixed-point iteration from the flat
  // level (a fixed march stepped through grazing rays in bands: a tiled grey pattern toward the far shore).
  let eye = u.camPos;
  let down = max(-dir.y, 1e-4);
  let level = eye + dir * (eye.y / down);
  let open = length(level.xz) > u.look.w * 0.97;
  var t = eye.y / down;
  if (!open) {
    for (var i = 0; i < 6; i++) {
      let p = eye + dir * t;
      t = mix(t, max((eye.y - waterHeightAt(p.xz, 1e4)) / down, 0.0), 0.7);
    }
  }
  let hit = vec4f(eye + dir * t, 1.0);
  // The pixel's footprint on the water: stretched along the view the more it grazes the surface.
  let footprint = length(hit.xyz - eye) * pixelAngle / max(abs(dir.y), 0.12);
  // Past the lake the same swell runs on; the lake's own motion fades into it toward its edge, without a seam.
  let slope = swell(hit.xz, footprint).yz;
  let swellNormal = normalize(vec3f(-slope.x, 1.0, -slope.y));
  var n = swellNormal;
  if (!open) {
    n = waterNormal(hit.xz, footprint);
  }
  let reach = length(hit.xz) / u.look.w;
  n = normalize(mix(n, swellNormal, smoothstep(0.8, 0.97, reach)));
  // Far off, the many small waves in each pixel spread the reflection: it blurs and pales toward the horizon
  // instead of standing there as a sharp mirror.
  let rough = 1.0 - smoothstep(0.0, 0.18, -dir.y);
  let mode = i32(u.origin.w);
  if (mode == 1) { return vec4f(n * 0.5 + 0.5, 1.0); }
  if (mode == 4) { return vec4f(fract(hit.y * 2.0) , footprint, 0.0, 1.0); }
  let cosine = clamp(dot(-dir, n), 0.0, 1.0);
  let f0 = u.look.x;
  let fresnel = f0 + (1.0 - f0) * pow(1.0 - cosine, 5.0);
  var reflected = reflect(dir, n);
  reflected.y = max(reflected.y, 0.002);
  // A rippled surface mirrors a little blurred, more the steeper it is.
  var sky = skyFrom(normalize(reflected), u.sky.w * (1.0 - n.y) * 60.0 + 0.6 + rough * 5.5);
  sky.display = mix(sky.display, haze, rough * 0.5);
  let weight = fresnel * u.look.z * (1.0 - 0.25 * rough);
  let body = vec3f(0.004, 0.016, 0.026) + diskSpill(hit.xyz, n) * u.look.y;
  let color = toneMap(sky.disk * weight) + sky.display * weight + body * (1.0 - fresnel);
  return vec4f(mix(color, haze * 0.85, mist), 1.0);
}
`;
