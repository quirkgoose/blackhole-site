// WGSL port of the native single-black-hole path in swiftui-macos/Sources/BlackHoleShaders.metal.
//
// The native fragment shader carries every mode behind uniform switches (binary system, neutron star,
// observation bands, adaptive integration, radiative transfer, high quality, composite sky). With the
// settings the macOS app actually runs for a single black hole, those switches are fixed:
//   binaryEnabled 0, compactObjectKind 0 (black hole), observationBand 0 (visible),
//   adaptiveIntegrationEnabled 0, radiativeTransferEnabled 0, highQualityMode 0,
//   backgroundSingleMode 1, backgroundOpacity 1, backgroundPhotoMode 0, diskVisible 1.
// This port keeps only that path, so each branch below maps line for line onto
// blackHoleFragment -> webTraceColor -> webAdiskColor -> composeSingleBackgroundResult.

export const sceneShader = /* wgsl */ `
struct Uniforms {
  resolution: vec2f,
  time: f32,
  fovScale: f32,
  cameraPos: vec3f,
  traceSteps: f32,
  forward: vec3f,
  stepSize: f32,
  right: vec3f,
  diskNoiseLod: f32,
  up: vec3f,
  diskHeight: f32,
  frameOffset: vec2f,
  diskInnerRadius: f32,
  diskOuterRadius: f32,
  diskLit: f32,
  diskDensityV: f32,
  diskDensityH: f32,
  diskNoiseScale: f32,
  diskSpeed: f32,
  diskPhaseOffset: f32,
  backgroundExposure: f32,
  backgroundLongitudeOffset: f32,
  // Follow mode: envTex holds the photo itself, pinned flat to the screen behind the hole.
  photoMode: f32,
  photoAspect: f32,
  photoContain: f32,
  // Three-body mode: three small holes (centre xyz, lensing mass w) in front of the flat photo.
  threeBody: f32,
  bodyA: vec4f,
  bodyB: vec4f,
  bodyC: vec4f,
  // Three-body disk gas (three-body.js gasState): disk outer radius (in each hole's radii) and brightness
  // per hole, and the gas stream: curve control points p0, p1, p2 with width (p0.w) and intensity (p1.w).
  diskOuters: vec4f,
  diskGains: vec4f,
  streamP0: vec4f,
  streamP1: vec4f,
  streamP2: vec4f,
};

@group(0) @binding(0) var<uniform> u: Uniforms;
@group(0) @binding(1) var envTex: texture_2d<f32>;
@group(0) @binding(2) var colorMap: texture_2d<f32>;
@group(0) @binding(3) var clampSampler: sampler;

const kPi = 3.141592653589793;
const kEventHorizonRadius = 1.0;
const kTraceEscapeRadius = 80.0;
const kFarStepMaxLength = 3.0;
const kFarStepFraction = 0.1;
const kMaxTraceSteps = 420;

struct VOut {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
};

@vertex
fn fullscreenVertex(@builtin(vertex_index) vid: u32) -> VOut {
  var positions = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  let p = positions[vid];
  var out: VOut;
  out.position = vec4f(p, 0.0, 1.0);
  out.uv = p * 0.5 + 0.5;
  return out;
}

// Metal fmod truncates toward zero; WGSL's float % does the same.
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

fn projectSingleBackgroundUV(dir: vec3f) -> vec2f {
  let ray = normalize(dir);
  let azimuth = 0.5 - atan2(ray.z, ray.x) / kPi * 0.5;
  let vertical = 0.5 - clamp(ray.y, -1.0, 1.0) * 0.5;
  return vec2f(fract(azimuth + u.backgroundLongitudeOffset), clamp(vertical, 0.0, 1.0));
}

// Single-photo skies are display-encoded sRGB values uploaded to a non-sRGB texture on purpose
// (no second gamma step), exactly as the native renderer does.
fn singleBackgroundDisplay(dir: vec3f) -> vec3f {
  let uv = clamp(projectSingleBackgroundUV(dir), vec2f(0.0), vec2f(1.0));
  let sky = max(textureSampleLevel(envTex, clampSampler, uv, 0.0).rgb, vec3f(0.0));
  return clamp(max(sky * u.backgroundExposure, vec3f(0.0)), vec3f(0.0), vec3f(1.0));
}

fn mirrorUnit(x: f32) -> f32 {
  let t = fract(x * 0.5) * 2.0;
  return 1.0 - abs(t - 1.0);
}

// Photo mode: where on the screen the escaping ray points, by inverting the primary-ray formula in
// blackHoleFragment. An undeflected ray lands back on its own pixel, so the photo stays still and only
// the hole's lensing moves across it. Rays bent past ~77 degrees keep moving outward linearly instead of
// running off to infinity, and the photo is mirrored at its edges so strongly bent light still finds sky.
fn photoBackgroundDisplay(dir: vec3f) -> vec3f {
  let ray = normalize(dir);
  let side = vec2f(-dot(ray, u.right), dot(ray, u.up));
  let sideLength = length(side);
  let theta = atan2(sideLength, dot(ray, u.forward));
  let thetaLimit = 1.35;
  let limitTan = tan(thetaLimit);
  var radius = tan(min(theta, thetaLimit));
  if (theta > thetaLimit) {
    radius = limitTan + (theta - thetaLimit) * (1.0 + limitTan * limitTan);
  }
  let direction = select(vec2f(0.0), side / sideLength, sideLength > 1e-6);
  let aspect = u.resolution.x / max(u.resolution.y, 1.0);
  var screen = direction * radius / u.fovScale;
  screen.x /= aspect;
  screen += 0.5 + u.frameOffset;
  // Screen (y up) to photo texture coordinates (y down), aspect-filled ("cover") or letterboxed ("contain").
  let screenUV = vec2f(screen.x, 1.0 - screen.y);
  let wider = u.photoAspect > aspect;
  var scale = vec2f(1.0);
  if (u.photoContain > 0.5) {
    scale = select(vec2f(aspect / u.photoAspect, 1.0), vec2f(1.0, u.photoAspect / aspect), wider);
    scale = scale * 1.06;
  } else {
    scale = select(vec2f(1.0, u.photoAspect / aspect), vec2f(aspect / u.photoAspect, 1.0), wider);
  }
  var uv = 0.5 + (screenUV - 0.5) * scale;
  if (u.photoContain > 0.5) {
    if (any(uv < vec2f(0.0)) || any(uv > vec2f(1.0))) {
      return vec3f(0.0);
    }
  } else {
    uv = vec2f(mirrorUnit(uv.x), mirrorUnit(uv.y));
  }
  let sky = max(textureSampleLevel(envTex, clampSampler, uv, 0.0).rgb, vec3f(0.0));
  return clamp(sky * u.backgroundExposure, vec3f(0.0), vec3f(1.0));
}

fn accel(h2: f32, pos: vec3f) -> vec3f {
  let r2 = max(dot(pos, pos), 0.0001);
  let invR = inverseSqrt(r2);
  let invR5 = invR / max(r2 * r2, 1e-5);
  return -1.5 * h2 * pos * invR5;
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
  let theta = atan2(p.z, p.x);
  let phi = asin(p.y / max(rho, 0.0001));
  return vec3f(rho, theta, phi);
}

struct DiskState {
  color: vec3f,
  alpha: f32,
};

// outerLimit: the disk's outer radius (u.diskOuterRadius, or smaller for the three-body holes).
fn webAdiskColor(pos: vec3f, viewDir: vec3f, stateIn: DiskState, outerLimit: f32, gain: f32) -> DiskState {
  var state = stateIn;
  // Black hole: diskInnerFloor = horizon * 1.08.
  let innerRadius = max(u.diskInnerRadius, kEventHorizonRadius * 1.08);
  let outerRadius = max(outerLimit, innerRadius + 0.8);

  var density = max(0.0, 1.0 - length(pos / vec3f(outerRadius, u.diskHeight, outerRadius)));
  if (density < 0.001) {
    return state;
  }

  density *= pow(max(1.0 - abs(pos.y) / u.diskHeight, 0.0), u.diskDensityV);
  density *= smoothstep(innerRadius, innerRadius * 1.1, length(pos));
  if (density < 0.001) {
    return state;
  }

  var sphericalCoord = toSpherical(pos);
  sphericalCoord.y *= 2.0;
  sphericalCoord.z *= 4.0;
  density *= 1.0 / pow(max(sphericalCoord.x, 1.0), u.diskDensityH);
  density *= 16000.0;

  var noiseValue = 1.0;
  var sampleCoord = sphericalCoord;
  let lod = i32(u.diskNoiseLod);
  for (var i = 0; i < 8; i++) {
    if (i >= lod) {
      break;
    }
    let fi = f32(i) + 1.0;
    noiseValue *= 0.5 * snoise(sampleCoord * fi * fi * u.diskNoiseScale) + 0.5;
    let sgn = select(-1.0, 1.0, i % 2 == 0);
    sampleCoord.y += sgn * (u.time * u.diskSpeed + u.diskPhaseOffset);
  }

  let dustColor = textureSampleLevel(
    colorMap,
    clampSampler,
    vec2f(clamp(sphericalCoord.x / outerRadius, 0.0, 1.0), 0.5),
    0.0
  ).rgb;
  let azimuth = atan2(pos.z, pos.x);
  let orbitDirection = safeNormalize(vec3f(-sin(azimuth), 0.0, cos(azimuth)), vec3f(0.0, 0.0, 1.0));
  let viewDirection = safeNormalize(viewDir, vec3f(0.0, 0.0, 1.0));
  let orbitalSpeed = clamp(sqrt(innerRadius / max(sphericalCoord.x, innerRadius * 1.02)) * 0.58, 0.05, 0.78);
  let cosineToObserver = dot(orbitDirection, viewDirection);
  let gamma = inverseSqrt(max(1.0 - orbitalSpeed * orbitalSpeed, 0.22));
  let dopplerFactor = 1.0 / max(gamma * (1.0 - orbitalSpeed * cosineToObserver), 0.32);
  let approachMask = smoothstep(0.02, 0.92, cosineToObserver);
  let recedeMask = smoothstep(0.02, 0.92, -cosineToObserver);
  var dopplerTint = dustColor;
  dopplerTint = mix(
    dopplerTint,
    clamp(dopplerTint * vec3f(0.96, 1.02, 1.10) + vec3f(0.06, 0.07, 0.10), vec3f(0.0), vec3f(1.7)),
    approachMask * 0.42
  );
  dopplerTint = mix(
    dopplerTint,
    clamp(dopplerTint * vec3f(1.14, 0.88, 0.70), vec3f(0.0), vec3f(1.7)),
    recedeMask * 0.38
  );
  let beaming = pow(clamp(dopplerFactor, 0.52, 2.25), 2.8);
  let emissive = density * u.diskLit * abs(noiseValue) * beaming * gain;
  state.color += dopplerTint * emissive * state.alpha;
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

fn segmentClosestDistance(startPos: vec3f, endPos: vec3f) -> f32 {
  let delta = endPos - startPos;
  let denominator = max(dot(delta, delta), 1e-6);
  let tt = clamp(dot(-startPos, delta) / denominator, 0.0, 1.0);
  return length(startPos + delta * tt);
}

fn webToneMap(colorIn: vec3f) -> vec3f {
  var color = max(colorIn, vec3f(0.0));
  color = 1.0 - exp(-color * 1.15);
  return pow(color, vec3f(1.0 / 2.2));
}

struct TraceResult {
  color: vec3f,
  captured: bool,
  ray: vec3f,
};

fn webTraceColor(startPos: vec3f, dir: vec3f, traceSteps: i32, stepSize: f32) -> TraceResult {
  var pos = startPos;
  var disk: DiskState;
  disk.color = vec3f(0.0);
  disk.alpha = 1.0;
  var ray = normalize(dir) * stepSize;
  let hv = cross(pos, ray);
  var h2 = dot(hv, hv);
  var captured = false;
  let outerRadius = max(u.diskOuterRadius, u.diskInnerRadius + 0.8);
  let outerRadiusSq = outerRadius * outerRadius * 1.04;
  let farStepRadius = sqrt(outerRadius * outerRadius * 1.08 + 4.0) + 0.5;
  let farStepRadiusSq = farStepRadius * farStepRadius;
  var farStepScaled = false;
  let diskBandHeight = max(0.12, u.diskHeight * 1.65);

  for (var i = 0; i < kMaxTraceSteps; i++) {
    if (i >= traceSteps) {
      break;
    }

    let previousPos = pos;
    let diskProbePos = pos;
    ray += accel(h2, pos);
    if (dot(pos, pos) < kEventHorizonRadius) {
      captured = true;
      break;
    }
    pos += ray;

    let segmentNearDisk = dot(previousPos, previousPos) <= farStepRadiusSq || dot(pos, pos) <= farStepRadiusSq;
    if (segmentNearDisk) {
      let viewDir = safeNormalize(-ray, vec3f(0.0, 0.0, 1.0));
      let radial2 = dot(diskProbePos.xz, diskProbePos.xz);
      if (abs(diskProbePos.y) <= diskBandHeight &&
          radial2 <= outerRadiusSq &&
          radial2 >= kEventHorizonRadius * kEventHorizonRadius * 0.82) {
        disk = webAdiskColor(diskProbePos, viewDir, disk, u.diskOuterRadius, 1.0);
      }
      let seg = closestDiskSegmentSampleLocal(previousPos, pos, outerRadius, u.diskHeight, stepSize);
      if (seg.inside) {
        disk = webAdiskColor(seg.pos, viewDir, disk, u.diskOuterRadius, 1.0);
      }
    }

    // adaptFarFieldStep: only paid while out in the far field, plus the one step that returns from it.
    let inFarField = dot(pos, pos) > farStepRadiusSq;
    if (inFarField || farStepScaled) {
      let r2 = dot(pos, pos);
      let currentStep = length(ray);
      var targetStep = stepSize;
      if (r2 > farStepRadiusSq) {
        let r = sqrt(r2);
        if (dot(pos, ray) > 0.0) {
          targetStep = min(currentStep * 1.3, kFarStepMaxLength);
        } else {
          targetStep = clamp(min(kFarStepFraction * r, stepSize + (r - farStepRadius) * 0.6), stepSize, kFarStepMaxLength);
        }
      }
      if (abs(targetStep - currentStep) > stepSize * 0.001) {
        let stepScale = targetStep / max(currentStep, 1e-5);
        ray *= stepScale;
        h2 *= stepScale * stepScale;
      }
      farStepScaled = inFarField;
    }

    if (dot(pos, pos) > kTraceEscapeRadius * kTraceEscapeRadius && dot(pos, ray) > 0.0) {
      break;
    }
  }

  var result: TraceResult;
  result.color = disk.color;
  result.captured = captured;
  result.ray = ray;
  return result;
}

// Bending toward one hole for a ray step (the step's length is the length of ray), as in the native
// accelAroundMass: mass is the hole's Schwarzschild radius.
fn accelAroundMass(pos: vec3f, ray: vec3f, center: vec4f) -> vec3f {
  let relative = pos - center.xyz;
  let h = cross(relative, ray);
  let r2 = max(dot(relative, relative), 0.0001);
  let invR = inverseSqrt(r2);
  return -1.5 * max(center.w, 0.05) * dot(h, h) * relative * (invR / max(r2 * r2, 1e-5));
}

// Each three-body hole's own frame: centred on it, in units of its Schwarzschild radius, and tilted a
// little (a different way for each hole) so the three disks do not all lie in one plane.
fn threeBodyLocal(world: vec3f, body: vec4f, index: i32) -> vec3f {
  var tilts = array<vec2f, 3>(vec2f(0.30, 0.10), vec2f(-0.24, -0.16), vec2f(0.12, 0.26));
  let tilt = tilts[index];
  let v = (world - body.xyz) / max(body.w, 0.05);
  // Around x (toward or away from the camera), then around z (sideways).
  let cx = cos(tilt.x);
  let sx = sin(tilt.x);
  let a = vec3f(v.x, v.y * cx - v.z * sx, v.y * sx + v.z * cx);
  let cz = cos(tilt.y);
  let sz = sin(tilt.y);
  return vec3f(a.x * cz - a.y * sz, a.x * sz + a.y * cz, a.z);
}

// traceThreeBodyColor in the native shader (see there for how the cost is kept down and how it was
// checked): steps grow with the distance to the nearest hole in its own radii, near a hole only the
// distance to its disk slab limits the step, and past 60 radii from every hole (and leaving them) the
// rest of the bending is added in closed form. Each hole carries its own accretion disk.
const kThreeBodyTailRadii = 60.0;

// The gas stream as a polyline through its curve (a quadratic Bezier through streamP0..P2).
const kStreamSegments = 6;
struct StreamHit {
  distance: f32,
  along: f32,
};
fn streamPoint(t: f32) -> vec3f {
  let s = 1.0 - t;
  return u.streamP0.xyz * (s * s) + u.streamP1.xyz * (2.0 * s * t) + u.streamP2.xyz * (t * t);
}
fn nearestOnStream(pos: vec3f) -> StreamHit {
  var hit: StreamHit;
  hit.distance = 1e6;
  hit.along = 0.0;
  var a = streamPoint(0.0);
  // The count comes from a uniform (streamP2.w is always 0) so the compiler cannot unroll the loop:
  // unrolled, it made every three-body frame about 50% slower in the native port, stream or not.
  let segments = kStreamSegments + i32(u.streamP2.w);
  for (var k = 1; k <= segments; k++) {
    let b = streamPoint(f32(k) / f32(segments));
    let ab = b - a;
    let t = clamp(dot(pos - a, ab) / max(dot(ab, ab), 1e-6), 0.0, 1.0);
    let d = length(pos - (a + ab * t));
    if (d < hit.distance) {
      hit.distance = d;
      hit.along = (f32(k - 1) + t) / f32(segments);
    }
    a = b;
  }
  return hit;
}

// Glowing gas in the stream around a point: thin and dense where it leaves the donor, spreading as it
// falls in, with clumps moving along it toward the accretor.
fn streamDensity(hit: StreamHit, width: f32) -> f32 {
  let w = width * (0.6 + 0.8 * hit.along);
  let core = exp(-2.0 * (hit.distance * hit.distance) / (w * w));
  let ends = smoothstep(0.0, 0.08, hit.along) * (1.0 - smoothstep(0.82, 1.0, hit.along));
  let clumps = 0.55 + 0.45 * snoise(vec3f(hit.along * 9.0 - u.time * 1.6, hit.distance / w * 1.5, 0.37));
  return u.streamP1.w * core * ends * clumps;
}

fn threeBodyColor(startPos: vec3f, startDir: vec3f) -> vec3f {
  var bodies = array<vec4f, 3>(u.bodyA, u.bodyB, u.bodyC);
  var pos = startPos;
  var direction = normalize(startDir);
  var captured = false;
  var disk: DiskState;
  disk.color = vec3f(0.0);
  disk.alpha = 1.0;
  // Closest approach in units of the nearest hole's own Schwarzschild radius, for the photon-ring glow.
  var closest = 1000.0;
  var outers = array<f32, 3>(u.diskOuters.x, u.diskOuters.y, u.diskOuters.z);
  var gains = array<f32, 3>(u.diskGains.x, u.diskGains.y, u.diskGains.z);
  let slabHalfHeight = u.diskHeight * 1.8;
  // The stream, if any: rays only look for it inside a sphere around it.
  let streamOn = u.streamP1.w > 0.01;
  let streamWidth = u.streamP0.w;
  let streamCenter = (u.streamP0.xyz + u.streamP1.xyz + u.streamP2.xyz) / 3.0;
  let streamBound = max(max(length(u.streamP0.xyz - streamCenter), length(u.streamP1.xyz - streamCenter)),
    length(u.streamP2.xyz - streamCenter)) + streamWidth * 4.0;
  let streamColor = textureSampleLevel(colorMap, clampSampler, vec2f(0.35, 0.5), 0.0).rgb * vec3f(1.0, 0.9, 0.8);
  for (var i = 0; i < kMaxTraceSteps; i++) {
    var nearest = 1e6;
    var nearestRadii = 1e6;
    var leaving = true;
    var stepLimit = 6.0;
    var sampleDisk = array<bool, 3>(false, false, false);
    for (var b = 0; b < 3; b++) {
      let relative = pos - bodies[b].xyz;
      let distance = length(relative);
      let mass = max(bodies[b].w, 0.05);
      nearest = min(nearest, distance);
      nearestRadii = min(nearestRadii, distance / mass);
      closest = min(closest, distance / mass);
      if (distance < mass) {
        captured = true;
      }
      if (distance < outers[b] * 1.25 * mass) {
        let localPos = threeBodyLocal(pos, bodies[b], b);
        let toDisk = max(abs(localPos.y) - slabHalfHeight, length(localPos.xz) - outers[b] * 1.1);
        stepLimit = min(stepLimit, max(0.3, toDisk * 0.8) * mass);
        sampleDisk[b] = toDisk < 0.5;
      }
      leaving = leaving && dot(relative, direction) > 0.0;
    }
    var nearStream = false;
    if (streamOn && length(pos - streamCenter) < streamBound) {
      // Same as the disks: long steps up to the stream, short ones inside it.
      let hit = nearestOnStream(pos);
      stepLimit = min(stepLimit, max(streamWidth * 0.25, (hit.distance - streamWidth * 2.5) * 0.8));
      nearStream = hit.distance < streamWidth * 2.5;
    }
    if (captured || disk.alpha < 0.02) {
      break;
    }
    if (leaving && nearestRadii > kThreeBodyTailRadii) {
      // Bending still to come along a straight line: (m / p) * (1 - 1.5 c + 0.5 c^3).
      var tail = vec3f(0.0);
      for (var b = 0; b < 3; b++) {
        let relative = pos - bodies[b].xyz;
        let along = dot(relative, direction);
        let offset = relative - along * direction;
        let impact = max(length(offset), 1e-4);
        let c = along / max(length(relative), 1e-4);
        tail -= offset / impact * ((max(bodies[b].w, 0.05) / impact) * (1.0 - 1.5 * c + 0.5 * c * c * c));
      }
      direction = normalize(direction + tail);
      break;
    }
    let stepLength = clamp(nearest * clamp(0.015 * nearestRadii, 0.09, 0.3), 0.02, stepLimit);
    var ray = direction * stepLength;
    // The pull is taken at the middle of the step: accurate enough for the long steps far out.
    let midpoint = pos + ray * 0.5;
    var bend = vec3f(0.0);
    for (var b = 0; b < 3; b++) {
      bend += accelAroundMass(midpoint, ray, bodies[b]);
    }
    ray += bend;
    let previousPos = pos;
    pos += ray;
    direction = normalize(ray);

    for (var b = 0; b < 3; b++) {
      if (!sampleDisk[b]) {
        continue;
      }
      let mass = max(bodies[b].w, 0.05);
      let localStart = threeBodyLocal(previousPos, bodies[b], b);
      let localEnd = threeBodyLocal(pos, bodies[b], b);
      let localView = normalize(threeBodyLocal(bodies[b].xyz - direction, bodies[b], b));
      let seg = closestDiskSegmentSampleLocal(localStart, localEnd, outers[b], u.diskHeight, stepLength / mass);
      if (seg.inside) {
        disk = webAdiskColor(seg.pos, localView, disk, outers[b], gains[b]);
      }
    }
    if (nearStream) {
      let density = streamDensity(nearestOnStream((previousPos + pos) * 0.5), streamWidth);
      let amount = density * length(pos - previousPos) / streamWidth;
      disk.color += streamColor * amount * 8.0 * disk.alpha;
      disk.alpha *= 1.0 - clamp(amount * 0.12, 0.0, 0.3);
    }
  }
  let ring = exp(-pow((closest - 1.58) / 0.13, 2.0)) * 0.22 + exp(-pow((closest - 1.9) / 0.2, 2.0)) * 0.12 +
    exp(-pow((closest - 2.3) / 0.28, 2.0)) * 0.05;
  let glow = vec3f(1.0, 0.95, 0.86) * ring * (0.54 + u.diskLit * 0.18);
  let emissive = webToneMap(disk.color);
  if (captured) {
    return clamp(emissive + glow * smoothstep(1.08, 1.48, closest), vec3f(0.0), vec3f(1.0));
  }
  return clamp(photoBackgroundDisplay(direction) + emissive + glow, vec3f(0.0), vec3f(1.0));
}

@fragment
fn blackHoleFragment(in: VOut) -> @location(0) vec4f {
  let aspect = u.resolution.x / max(u.resolution.y, 1.0);
  var uv = in.uv - 0.5 - u.frameOffset;
  uv.x *= aspect;
  let screenRadius = length(uv);
  let rayDir = normalize(u.forward + u.right * (-uv.x * u.fovScale) + u.up * (uv.y * u.fovScale));
  if (u.threeBody > 0.5) {
    return vec4f(threeBodyColor(u.cameraPos, rayDir), 1.0);
  }
  let traceStepsU = i32(u.traceSteps);

  let singleZoomOutBoost = smoothstep(1.08, 2.12, u.fovScale);
  let singleLowBudgetBoost = 1.0 - smoothstep(236.0, 320.0, u.traceSteps);
  let singleStabilityBoost = max(singleLowBudgetBoost * 0.78, singleZoomOutBoost * 0.84);
  let singleLensingZone = 1.0 - smoothstep(
    mix(0.94, 1.12, singleZoomOutBoost),
    mix(1.46, 1.74, singleZoomOutBoost),
    screenRadius
  );
  let singleLensingWeight = max(
    singleLensingZone * max(singleLowBudgetBoost, singleZoomOutBoost),
    singleLensingZone * 0.62 * singleZoomOutBoost
  );
  let singleCenterQuality = 1.0 - smoothstep(
    mix(0.28, 0.46, singleStabilityBoost),
    mix(1.08, 1.28, singleStabilityBoost),
    screenRadius
  );
  let singleEdgeQualityFloor = mix(0.46, 0.58, singleZoomOutBoost * 0.8);
  let singleLensingQualityFloor = mix(0.0, 0.96, singleLensingWeight);
  let singleTraceQuality = max(mix(singleEdgeQualityFloor, 1.0, singleCenterQuality), singleLensingQualityFloor);
  let singleEdgeMinimumTraceSteps = i32(mix(96.0, 148.0, singleZoomOutBoost));
  let singleLensingMinimumTraceSteps = i32(mix(164.0, 252.0, max(singleLowBudgetBoost, singleZoomOutBoost)));
  let singleMinimumTraceSteps = i32(mix(f32(singleEdgeMinimumTraceSteps), f32(singleLensingMinimumTraceSteps), singleLensingZone));
  let singleTraceBudget = min(traceStepsU, kMaxTraceSteps);
  let singleTraceSteps = min(singleTraceBudget, max(singleMinimumTraceSteps, i32(f32(singleTraceBudget) * singleTraceQuality)));
  var singleStepSize = u.stepSize
    * mix(1.10, 1.0, singleCenterQuality)
    * mix(1.02, 0.96, singleLensingWeight)
    * mix(1.0, 0.99, singleLowBudgetBoost * singleLensingZone);
  let farDiskStepFloor =
    (length(u.cameraPos) + max(u.diskOuterRadius, u.diskInnerRadius + 0.8) * mix(0.92, 1.16, singleZoomOutBoost)) /
    max(f32(singleTraceSteps), 1.0);
  let farDiskStepCeiling = u.stepSize * mix(1.22, 1.66, singleLowBudgetBoost);
  let farDiskStep = min(farDiskStepFloor, farDiskStepCeiling);
  let farDiskReachWeight = singleLensingZone * singleZoomOutBoost * smoothstep(1.18, 1.72, u.fovScale);
  singleStepSize = mix(singleStepSize, max(singleStepSize, farDiskStep), farDiskReachWeight);

  let result = webTraceColor(u.cameraPos, rayDir, min(singleTraceSteps, kMaxTraceSteps), singleStepSize);

  // composeSingleBackgroundResult
  var backgroundDisplay = vec3f(0.0);
  if (!result.captured) {
    if (u.photoMode > 0.5) {
      backgroundDisplay = photoBackgroundDisplay(result.ray);
    } else {
      backgroundDisplay = singleBackgroundDisplay(normalize(result.ray));
    }
  }
  let emissiveDisplay = webToneMap(result.color);
  return vec4f(clamp(backgroundDisplay + emissiveDisplay, vec3f(0.0), vec3f(1.0)), 1.0);
}
`;

// interpolateFrameFragment with the post-processing amounts the native app uses in single-background
// mode (bloom, sharpen, contrast and vignette are all 0 there), so only the frame blend remains.
export const compositeShader = /* wgsl */ `
struct CompositeUniforms {
  blendFactor: f32,
  useInterpolation: f32,
  pad0: f32,
  pad1: f32,
};

@group(0) @binding(0) var<uniform> cu: CompositeUniforms;
@group(0) @binding(1) var previousFrame: texture_2d<f32>;
@group(0) @binding(2) var currentFrame: texture_2d<f32>;
@group(0) @binding(3) var linearSampler: sampler;

struct VOut {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
};

@vertex
fn fullscreenVertex(@builtin(vertex_index) vid: u32) -> VOut {
  var positions = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  let p = positions[vid];
  var out: VOut;
  out.position = vec4f(p, 0.0, 1.0);
  out.uv = p * 0.5 + 0.5;
  return out;
}

@fragment
fn interpolateFrameFragment(in: VOut) -> @location(0) vec4f {
  // Same uv convention as Metal: uv.y = 0 at the bottom of the screen samples texture row 0.
  let uv = clamp(in.uv, vec2f(0.0), vec2f(1.0));
  let currentColor = textureSample(currentFrame, linearSampler, uv);
  let previousColor = textureSample(previousFrame, linearSampler, uv);
  if (cu.useInterpolation < 0.5) {
    return vec4f(currentColor.rgb, 1.0);
  }
  return vec4f(mix(previousColor, currentColor, clamp(cu.blendFactor, 0.0, 1.0)).rgb, 1.0);
}
`;
