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
  // Tidal spiral arms on each three-body disk: strength (0 to about 0.85) and the direction of the hole
  // raising them, as an angle in the disk's own plane (atan2(z, x) in threeBodyLocal's frame).
  diskTides: vec4f,
  diskTideAngles: vec4f,
  // Each three-body disk's orientation: a quaternion (xyz, w) turning the disk's frame (plane x-z, spin
  // axis +y) into the world. It turns as the other holes' tides make the disk precess (three-body.js).
  diskFrameA: vec4f,
  diskFrameB: vec4f,
  diskFrameC: vec4f,
  // A merger's shock ring running out through the remnant's disk (three-body.js disks()): brightness, and
  // radius in the hole's radii, per disk.
  diskFlares: vec4f,
  diskFlareRadii: vec4f,
  // A merger's gravitational wave crossing the photo (main.js): centre (photo screen position, as
  // photoScreenUV has it), the wavefront's radius in screen heights, and strength (0: none).
  mergerWave: vec4f,
  // How full each three-body disk is (gas.js fullness, 1 without gas): gas stripped by a tide or blown out
  // by a merger leaves it thinner and smaller (tides strip a disk from the outside in) until it refills.
  diskFill: vec4f,
};

@group(0) @binding(0) var<uniform> u: Uniforms;
@group(0) @binding(1) var envTex: texture_2d<f32>;
@group(0) @binding(2) var colorMap: texture_2d<f32>;
@group(0) @binding(3) var clampSampler: sampler;
// Trilinear, a little anisotropic: photos (photo layout) carry mipmaps, read at a pixel's footprint.
@group(0) @binding(4) var mipSampler: sampler;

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
  let limit = 1.35;
  let limitTan = tan(limit);
  return photoFootprintDisplay(photoScreenUV(dir, limit, 1.0 + limitTan * limitTan), vec2f(0.0), vec2f(0.0));
}

// A merger's gravitational wave as it crosses the photo: a short wave packet running out from the merger,
// stretching the picture one way and squeezing it the other (the + polarisation: x out, y in, then the
// reverse), weaker farther out. Real strain is far too small to see; this is its shape, made visible.
fn mergerRipple(screenUV: vec2f) -> vec2f {
  let wave = u.mergerWave;
  if (wave.w <= 0.0) {
    return screenUV;
  }
  let aspect = u.resolution.x / max(u.resolution.y, 1.0);
  var offset = screenUV - wave.xy;
  offset.x *= aspect;
  let distance = length(offset);
  let wavelength = 0.05;
  let x = (distance - wave.z) / wavelength;
  let packet = exp(-x * x / 5.0) * sin(6.2831853 * x);
  let direction = select(vec2f(0.0), offset / distance, distance > 1e-4);
  var shift = vec2f(direction.x, -direction.y) * packet * wave.w / sqrt(max(distance, 0.08));
  shift.x /= aspect;
  return screenUV + shift;
}

// Three-body mode's layout of the sky beyond the view (BlackHoleShaders.metal threeBodySkyRadius): inside
// the view and a margin rays land at tan(theta), as unbent ones must; past that the sides and back of the
// sky are laid out at a gentle kThreeBodyBackSlope per radian, the slope easing down to it from tan's.
// Light bent round a hole by 90 degrees or more lands there: the whole back sky sits within a few photo
// widths, so the band right outside a shadow shows real stars and moves with the hole. (Continuing at
// tan's steep slope instead put it dozens of photo widths out; read at each pixel's footprint it then
// averaged to one flat colour that never moved.)
const kThreeBodyBackSlope = 2.3; // photo heights per radian past the limit
const kThreeBodyBackEase = 0.3;

fn threeBodySkyLimit() -> f32 {
  let aspect = u.resolution.x / max(u.resolution.y, 1.0);
  let cornerTan = u.fovScale * 0.5 * sqrt(aspect * aspect + 1.0);
  // Scaled to the field of view (as the Metal shader): through the telephoto lens a fixed 63 degrees put a
  // ray bent a few degrees a dozen photo widths out, onto mirrored copy after copy (a kaleidoscope of rings).
  return min(atan(cornerTan * 1.3), 1.45);
}

// Where the ray lands on the photo, before mirroring past its edges (see photoFootprintDisplay). Inside
// angle limit from the view axis at tan(theta); past it the radius grows at farSlope per radian, easing
// down from tan's slope at the limit (farSlope = that slope: straight on).
fn photoScreenUV(dir: vec3f, limit: f32, farSlope: f32) -> vec2f {
  let ray = normalize(dir);
  let side = vec2f(-dot(ray, u.right), dot(ray, u.up));
  let sideLength = length(side);
  let theta = atan2(sideLength, dot(ray, u.forward));
  let limitTan = tan(limit);
  var radius = tan(min(theta, limit));
  if (theta > limit) {
    let x = theta - limit;
    let startSlope = 1.0 + limitTan * limitTan;
    radius = limitTan + farSlope * x + (startSlope - farSlope) * kThreeBodyBackEase * (1.0 - exp(-x / kThreeBodyBackEase));
  }
  let direction = select(vec2f(0.0), side / sideLength, sideLength > 1e-6);
  let aspect = u.resolution.x / max(u.resolution.y, 1.0);
  var screen = direction * radius / u.fovScale;
  screen.x /= aspect;
  screen += 0.5 + u.frameOffset;
  // To photo texture coordinates, aspect-filled ("cover") or letterboxed ("contain"). The composite pass
  // shows this pass's texture flipped vertically (its uv.y = 0 at the bottom samples row 0), so screen.y
  // here grows toward the bottom of the display, as the photo's v does.
  let wider = u.photoAspect > aspect;
  var scale = vec2f(1.0);
  if (u.photoContain > 0.5) {
    scale = select(vec2f(aspect / u.photoAspect, 1.0), vec2f(1.0, u.photoAspect / aspect), wider);
    scale = scale * 1.06;
  } else {
    scale = select(vec2f(1.0, u.photoAspect / aspect), vec2f(aspect / u.photoAspect, 1.0), wider);
  }
  return 0.5 + (screen - 0.5) * scale;
}

// The photo averaged over the patch one screen pixel sees, dx and dy being how far photoScreenUV moves
// to the next pixel across and down (zero: just the point). Near a hole's shadow lensing squeezes a big
// part of the photo into a pixel; one point read from the full-size photo then flickers from pixel to pixel
// (a speckled, crawling band around the shadow), where the average is a smooth colour. Measured before
// mirroring: a ray bent far off screen lands on a mirrored copy, and the mirrored position barely changes
// between pixels that land many copies apart.
fn photoFootprintDisplay(screenUV: vec2f, dx: vec2f, dy: vec2f) -> vec3f {
  var uv = screenUV;
  if (u.photoContain > 0.5) {
    if (any(uv < vec2f(0.0)) || any(uv > vec2f(1.0))) {
      return vec3f(0.0);
    }
  } else {
    uv = vec2f(mirrorUnit(uv.x), mirrorUnit(uv.y));
  }
  let sky = max(textureSampleGrad(envTex, mipSampler, uv, dx, dy).rgb, vec3f(0.0));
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
// How tightly the tidal arms wind (radians of turn per e-fold of radius, per arm).
const kTidePitch = 2.5;

// tide, tideAngle: tidal spiral arms raised by another hole (three-body mode; 0 for none).
// The disk's noise at a sample coordinate (toSpherical, azimuth and height scaled), octaves up to the LOD.
fn diskNoise(coord: vec3f, drift: f32) -> f32 {
  var noiseValue = 1.0;
  var sampleCoord = coord;
  let lod = i32(u.diskNoiseLod);
  for (var i = 0; i < 8; i++) {
    if (i >= lod) {
      break;
    }
    let fi = f32(i) + 1.0;
    noiseValue *= 0.5 * snoise(sampleCoord * fi * fi * u.diskNoiseScale) + 0.5;
    let sgn = select(-1.0, 1.0, i % 2 == 0);
    sampleCoord.y += sgn * drift;
  }
  return noiseValue;
}

// Three-body disks turn as their gas orbits (gas.js has the same law): at rho of the hole's radii the
// angular speed is the Paczynski-Wiita one, omega = sqrt(m / r) / (r - rs), which is Kepler's far out and
// faster close in, as near a real hole. In the hole's radii and seconds that is kepler / (sqrt(rho)
// (rho - 1)), kepler = kKeplerRate / (w sqrt(s)), w the hole's lensing mass and s its drawn size (at s,
// rs = 0.43 m s / SCENE_SCALE simulation units), G = 1, and THREE_BODY_TIME_SCALE simulation units a
// second (three-body.js, main.js).
const kKeplerRate = 2.63;
// The inner disk turns many times faster than the outer, so a pattern carried round with it would be wound
// into ever finer rings. It is carried for kKeplerFlowPeriod seconds at most: two copies half a period
// apart, each starting over in turn, cross-fade (a flow map).
const kKeplerFlowPeriod = 3.0;

fn webAdiskColor(pos: vec3f, viewDir: vec3f, stateIn: DiskState, outerLimit: f32, gain: f32, height: f32, tide: f32, tideAngle: f32, kepler: f32) -> DiskState {
  var state = stateIn;
  // Black hole: diskInnerFloor = horizon * 1.08.
  let innerRadius = max(u.diskInnerRadius, kEventHorizonRadius * 1.08);
  let outerRadius = max(outerLimit, innerRadius + 0.8);

  var density = max(0.0, 1.0 - length(pos / vec3f(outerRadius, height, outerRadius)));
  if (density < 0.001) {
    return state;
  }

  density *= pow(max(1.0 - abs(pos.y) / height, 0.0), u.diskDensityV);
  density *= smoothstep(innerRadius, innerRadius * 1.1, length(pos));
  if (density < 0.001) {
    return state;
  }

  var sphericalCoord = toSpherical(pos);
  sphericalCoord.y *= 2.0;
  sphericalCoord.z *= 4.0;
  density *= 1.0 / pow(max(sphericalCoord.x, 1.0), u.diskDensityH);
  density *= 16000.0;
  if (tide > 0.001) {
    // Another hole's tide raises two trailing spiral arms, strongest in the outer disk: the arms point at
    // the hole (and away from it) at the disk's edge and wind backward, against the disk's turn, inward.
    let r = length(pos.xz);
    let arms = cos(2.0 * (atan2(pos.z, pos.x) - tideAngle + kTidePitch * log(r / outerRadius)));
    density *= max(0.0, 1.0 + tide * smoothstep(innerRadius * 1.2, outerRadius, r) * arms);
  }

  var noiseValue = 1.0;
  if (kepler > 0.0) {
    // Turning toward +azimuth, as the gas and the Doppler shading below: read where the gas was.
    let rho = max(sphericalCoord.x, 1.1);
    let omega = kepler / (sqrt(rho) * (rho - 1.0));
    let cycle = u.time / kKeplerFlowPeriod;
    let phaseA = fract(cycle);
    let phaseB = fract(cycle + 0.5);
    var coordA = sphericalCoord;
    var coordB = sphericalCoord;
    // .y is twice the azimuth (toSpherical above).
    coordA.y -= 2.0 * omega * phaseA * kKeplerFlowPeriod;
    coordB.y -= 2.0 * omega * phaseB * kKeplerFlowPeriod;
    noiseValue = mix(diskNoise(coordB, 0.0), diskNoise(coordA, 0.0), 1.0 - abs(2.0 * phaseA - 1.0));
  } else {
    noiseValue = diskNoise(sphericalCoord, u.time * u.diskSpeed + u.diskPhaseOffset);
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
  // Gravitational redshift: light climbing out from radius r (in the hole's radii) arrives with its
  // frequency scaled by sqrt(1 - rs / r) (the orbital time dilation is gamma above). The inner disk dims
  // as about g^3 (fewer, softer photons, each arriving more slowly) and its colour shifts toward red.
  let gravity = sqrt(clamp(1.0 - 1.0 / max(sphericalCoord.x, 1.0), 0.0, 1.0));
  dopplerTint = mix(
    dopplerTint,
    dopplerTint * vec3f(1.22, 0.78, 0.5),
    clamp((1.0 - gravity) * 1.8, 0.0, 1.0)
  );
  let beaming = pow(clamp(dopplerFactor, 0.52, 2.25), 2.8) * gravity * gravity * gravity;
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
  // Closest approach to the hole, in Schwarzschild radii.
  closest: f32,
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
  var closestSq = dot(pos, pos);
  var escaped = false;
  // How often the ray has crossed the disk's plane. The first crossing is the disk itself, the second the
  // disk lensed half way round the hole; from the third on, the images are rings round the photon sphere
  // thinner than a pixel, which the steps catch only here and there (a dashed circle in the shadow).
  var crossings = 0;

  for (var i = 0; i < kMaxTraceSteps; i++) {
    if (i >= traceSteps) {
      break;
    }

    let previousPos = pos;
    let diskProbePos = pos;
    ray += accel(h2, pos);
    closestSq = min(closestSq, dot(pos, pos));
    // Inside the photon sphere (1.5 radii) light can only fall in: a ray the steps carry back out from
    // there would land anywhere on the photo, a speckled ring just inside the shadow's edge.
    if (closestSq < kPhotonCapture * kPhotonCapture) {
      captured = true;
      break;
    }
    pos += ray;
    if (previousPos.y * pos.y < 0.0) {
      crossings += 1;
    }
    // Light picked up while the ray circles just outside the photon sphere draws a ring far thinner than a
    // pixel; it fades out as the ray nears 1.5 radii.
    let nearSoFar = sqrt(min(closestSq, dot(pos, pos)));
    let ringGain = smoothstep(1.5, 1.65, nearSoFar) * select(1.0, smoothstep(1.7, 2.3, nearSoFar), crossings >= 2);

    let segmentNearDisk = dot(previousPos, previousPos) <= farStepRadiusSq || dot(pos, pos) <= farStepRadiusSq;
    if (segmentNearDisk) {
      let viewDir = safeNormalize(-ray, vec3f(0.0, 0.0, 1.0));
      let radial2 = dot(diskProbePos.xz, diskProbePos.xz);
      if (abs(diskProbePos.y) <= diskBandHeight &&
          radial2 <= outerRadiusSq &&
          radial2 >= kEventHorizonRadius * kEventHorizonRadius * 0.82) {
        disk = webAdiskColor(diskProbePos, viewDir, disk, u.diskOuterRadius, ringGain, u.diskHeight, 0.0, 0.0, 0.0);
      }
      let seg = closestDiskSegmentSampleLocal(previousPos, pos, outerRadius, u.diskHeight, stepSize);
      if (seg.inside) {
        disk = webAdiskColor(seg.pos, viewDir, disk, u.diskOuterRadius, ringGain, u.diskHeight, 0.0, 0.0, 0.0);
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
      escaped = true;
      break;
    }
  }

  var result: TraceResult;
  result.color = disk.color;
  // A ray still circling close in when the steps run out has no direction worth looking up: it is
  // winding round the photon sphere, and the sky it would find is a sliver finer than a pixel.
  result.captured = captured || (!escaped && dot(pos, pos) < 9.0);
  result.ray = ray;
  result.closest = sqrt(closestSq);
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
// A world point in hole index's disk frame, in the hole's own radii: the inverse of its orientation.
fn threeBodyLocal(world: vec3f, body: vec4f, index: i32) -> vec3f {
  var frames = array<vec4f, 3>(u.diskFrameA, u.diskFrameB, u.diskFrameC);
  let frame = frames[index];
  let v = (world - body.xyz) / max(body.w, 0.05);
  // Rotate by the conjugate: v + 2 q x (q x v + w v) with q = -xyz.
  let q = -frame.xyz;
  return v + 2.0 * cross(q, cross(q, v) + frame.w * v);
}

// traceThreeBodyColor in the native shader (see there for how the cost is kept down and how it was
// checked): steps grow with the distance to the nearest hole in its own radii, near a hole only the
// distance to its disk slab limits the step, and past 60 radii from every hole (and leaving them) the
// rest of the bending is added in closed form. Each hole carries its own accretion disk.
const kThreeBodyTailRadii = 60.0;
// Where a three-body ray counts as fallen in, in the hole's radii (a little inside the photon sphere).
const kPhotonCapture = 1.45;

// Each three-body disk's outer radius, in its hole's radii (three-body.js DISK_OUTER_RADII).
const kThreeBodyDiskOuter = 10.0;

// The disks' light and photon-ring glow (already tone mapped), and where the ray finally heads; the photo
// behind is added by the caller, which can measure the ray's spread across pixels.
struct ThreeBodyTrace {
  color: vec3f,
  direction: vec3f,
  captured: bool,
  // Closest approach to any hole, in that hole's own radii.
  closest: f32,
};

fn threeBodyColor(startPos: vec3f, startDir: vec3f) -> ThreeBodyTrace {
  var bodies = array<vec4f, 3>(u.bodyA, u.bodyB, u.bodyC);
  var pos = startPos;
  var direction = normalize(startDir);
  var captured = false;
  var disk: DiskState;
  disk.color = vec3f(0.0);
  disk.alpha = 1.0;
  // Closest approach in units of the nearest hole's own Schwarzschild radius, for the photon-ring glow.
  var closest = 1000.0;
  var tides = array<f32, 3>(u.diskTides.x, u.diskTides.y, u.diskTides.z);
  var flares = array<f32, 3>(u.diskFlares.x, u.diskFlares.y, u.diskFlares.z);
  var flareRadii = array<f32, 3>(u.diskFlareRadii.x, u.diskFlareRadii.y, u.diskFlareRadii.z);
  var tideAngles = array<f32, 3>(u.diskTideAngles.x, u.diskTideAngles.y, u.diskTideAngles.z);
  // The smaller three-body disks keep the single disk's proportions (a small disk at full thickness is a
  // fat, lumpy ring).
  let diskHalfHeight = u.diskHeight * clamp(kThreeBodyDiskOuter / max(u.diskOuterRadius, 1.0), 0.4, 1.0);
  let slabHalfHeight = u.diskHeight * 1.8;
  for (var i = 0; i < kMaxTraceSteps; i++) {
    var nearest = 1e6;
    var nearestRadii = 1e6;
    var leaving = true;
    var stepLimit = 6.0;
    var sampleDisk = array<bool, 3>(false, false, false);
    for (var b = 0; b < 3; b++) {
      if (bodies[b].w <= 0.0) { continue; }
      let relative = pos - bodies[b].xyz;
      let distance = length(relative);
      let mass = max(bodies[b].w, 0.05);
      nearest = min(nearest, distance);
      nearestRadii = min(nearestRadii, distance / mass);
      closest = min(closest, distance / mass);
      // Inside the photon sphere (1.5 radii) light can only fall in; a ray the steps carry back out from
      // there lands anywhere on the photo, a speckled ring round the shadow. So it counts as captured.
      if (distance < kPhotonCapture * mass) {
        captured = true;
      }
      if (distance < kThreeBodyDiskOuter * 1.25 * mass) {
        let localPos = threeBodyLocal(pos, bodies[b], b);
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
      // Bending still to come along a straight line: (m / p) * (1 - 1.5 c + 0.5 c^3).
      var tail = vec3f(0.0);
      for (var b = 0; b < 3; b++) {
        if (bodies[b].w <= 0.0) { continue; }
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
    // Light's smaller step budget (traceSteps 246 against Medium's 300) takes longer steps.
    let stepBudget = clamp(300.0 / max(u.traceSteps, 1.0), 1.0, 1.6);
    let stepLength = clamp(nearest * clamp(0.015 * nearestRadii * stepBudget, 0.09, 0.3 * stepBudget), 0.02, stepLimit);
    var ray = direction * stepLength;
    // The pull is taken at the middle of the step: accurate enough for the long steps far out.
    let midpoint = pos + ray * 0.5;
    var bend = vec3f(0.0);
    for (var b = 0; b < 3; b++) {
      if (bodies[b].w <= 0.0) { continue; }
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
      let seg = closestDiskSegmentSampleLocal(localStart, localEnd, kThreeBodyDiskOuter, diskHalfHeight, stepLength / mass);
      if (seg.inside) {
        // A merger's shock ring: the gas brightens where the ring passes, and a little everywhere.
        let ring = (length(seg.pos.xz) - flareRadii[b]) / 0.9;
        let fill = clamp(u.diskFill[b], 0.0, 1.0);
        let gain = (1.0 + flares[b] * (0.35 + 2.5 * exp(-ring * ring))) * mix(0.4, 1.0, fill);
        disk = webAdiskColor(seg.pos, localView, disk, kThreeBodyDiskOuter * mix(0.6, 1.0, fill), gain, diskHalfHeight, tides[b], tideAngles[b], kKeplerRate / (max(bodies[b].w, 0.05) * sqrt(max(u.diskTideAngles.w, 0.1))));
      }
    }
  }
  // No painted ring glow: the photon ring here is the disk's own light, bent round the photon sphere and
  // picked up above (a colourless glow on top was a grey band between each shadow and its disk).
  let emissive = webToneMap(disk.color);
  return ThreeBodyTrace(emissive, direction, captured, closest);
}

@fragment
fn blackHoleFragment(in: VOut) -> @location(0) vec4f {
  let aspect = u.resolution.x / max(u.resolution.y, 1.0);
  var uv = in.uv - 0.5 - u.frameOffset;
  uv.x *= aspect;
  let screenRadius = length(uv);
  let rayDir = normalize(u.forward + u.right * (-uv.x * u.fovScale) + u.up * (uv.y * u.fovScale));
  if (u.threeBody > 0.5) {
    let trace = threeBodyColor(u.cameraPos, rayDir);
    if (u.photoMode < 0.5) {
      // 360-degree view: the camera circles the holes, and the bent ray finds the sky where it heads.
      let sky = select(singleBackgroundDisplay(trace.direction), vec3f(0.0), trace.captured);
      return vec4f(clamp(sky + trace.color, vec3f(0.0), vec3f(1.0)), 1.0);
    }
    // Every pixel gets here, so the photo position's change to the neighbouring pixels is well defined.
    let screenUV = mergerRipple(photoScreenUV(trace.direction, threeBodySkyLimit(), kThreeBodyBackSlope * u.fovScale));
    // A ray that wound round a hole close to its photon sphere (closest approach under about 2.4 radii)
    // sees the whole sky squeezed into a sliver far finer than a pixel; the steps cannot follow that, and
    // neighbouring pixels land on unrelated parts of the photo (a mottled ring round the shadow). What the
    // pixel really sees is about the photo's average colour, so it fades to that (the coarsest mip level).
    // A ray bent far round (past about 45 degrees) has no place on a flat photo behind the holes: it lands
    // on a mirrored copy far off the screen, and its neighbours on other copies, a mosaic ring round each
    // shadow. It fades to the average too.
    let bend = acos(clamp(dot(normalize(trace.direction), rayDir), -1.0, 1.0));
    // (Only a sliver at the shadow's edge: lensing keeps the sky's brightness and the mip footprint already
    // averages what a pixel sees; a wider fade was a dim grey band between the disk and the shadow.)
    let winding = max(1.0 - smoothstep(1.6, 2.0, trace.closest), smoothstep(0.55, 1.3, bend));
    let dx = dpdx(screenUV);
    let dy = dpdy(screenUV);
    let sharp = photoFootprintDisplay(screenUV, dx, dy);
    let average = photoFootprintDisplay(vec2f(0.5), vec2f(4.0), vec2f(4.0));
    // Rays that skim the photon sphere wind round it before escaping; each such image is
    // squeezed thinner the closer the skim, so the sky fades smoothly to black at the shadow's edge rather
    // than cutting off between one pixel and the next (a jagged, flickering rim).
    // (The nearest escaping rays pass at about 1.9 of the lensing mass here.)
    let skim = smoothstep(1.5, 1.95, trace.closest);
    let background = select(mix(sharp, average, winding) * skim, vec3f(0.0), trace.captured);
    return vec4f(clamp(background + trace.color, vec3f(0.0), vec3f(1.0)), 1.0);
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
      // As the three-body photo: a ray that skimmed the photon sphere or bent far round sees the photo
      // squeezed into a sliver finer than a pixel, so it fades to the photo's average and, at the closest
      // skims, to black, instead of picking unrelated spots of the photo (a mottled ring inside the rim).
      let bend = acos(clamp(dot(normalize(result.ray), rayDir), -1.0, 1.0));
      let winding = max(1.0 - smoothstep(1.75, 2.6, result.closest), smoothstep(0.55, 1.3, bend));
      let average = photoFootprintDisplay(vec2f(0.5), vec2f(4.0), vec2f(4.0));
      // Each image squeezed thinner the closer the skim: the sky dims smoothly into the shadow.
      let skim = smoothstep(1.5, 2.4, result.closest);
      // (Only where it shows: a ray that wound round many times can leave with a direction the photo
      // lookup turns into NaN, and NaN times zero is still NaN.)
      if (skim > 0.0) {
        backgroundDisplay = mix(photoBackgroundDisplay(result.ray), average * 0.8, winding) * skim;
      }
    } else {
      backgroundDisplay = singleBackgroundDisplay(normalize(result.ray));
    }
  }
  // A ray that escaped after circling at the photon sphere draws a ring far thinner than a pixel, caught
  // only by some pixels (a dashed circle inside the shadow); it fades out there.
  let rimFade = select(smoothstep(1.5, 1.65, result.closest), 1.0, result.captured);
  let emissiveDisplay = webToneMap(result.color) * rimFade;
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
