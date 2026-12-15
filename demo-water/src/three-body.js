// Three black holes pulling on each other (ThreeBodySimulation.swift in the macOS app, same numbers).
//
// Newtonian three-body motion, made to fit a screen and kept close to the real thing:
// - gravity is softened only at short range (SOFTENING, a few shadow widths), so close passes sling and
//   capture as point masses do;
// - the walls of a box just inside the visible frame (in by each hole's disk) are mirrors: a hole that
//   reaches one bounces straight back, its speed along the wall unchanged and none lost, so the whole disk
//   stays on screen. The box has some depth (Z_BACK, Z_FRONT) and its sides follow the view's perspective;
//   in the 360-degree view it is a cube (fitFrame). Gas is not held in: it passes through and is gone
//   (gas.js);
// - a speed limit (MAX_SPEED, about half the speed of light at this scale) eases off the wildest flings;
// - a close pair loses orbital energy to gravitational waves at the quadrupole formula's rate
//   (INSPIRAL_GAIN), so a near pass can capture it into a binary that spirals in and merges when their
//   shadows touch (see merge()): the remnant keeps the momentum, loses a few percent of the mass to the
//   waves, gets a recoil kick, and its disk lines up with the pair's orbit. A new hole of a different mass
//   then falls in from the edge of the frame on a narrow orbit, as a hole drawn into a group does.
// Why mergers take a while even so: a pair's inspiral time grows as the fourth power of its size (Peters
// 1964), so a wide pair circles for minutes; narrow, eccentric orbits and close three-body passes are
// what bring holes together. Checked over 1500 time units (16:10 frame, default zoom, 0.2 time units a
// second): with three holes a merger about every 27 s (median), with two about every 40 s; no hole's
// centre left the frame.
//
// Each hole carries an accretion disk; another hole passing close raises tidal spiral arms on it and
// turns the disk's spin axis (see PRECESSION_GAIN). A hole can also be grabbed and flung. gravitySignal()
// is how the pull at a listening point changes as they move (turned into sound by gravity-sound.js).

// Starting masses (simulation units, G = 1).
const START_MASSES = [1.2, 0.8, 0.45];
// Each hole's lensing mass in the shader (its Schwarzschild radius in scene units) per unit of mass: in
// proportion, so a hole twice as heavy looks twice the size (shadow, ring and disk alike).
const LENSING_PER_MASS = 0.43;
// Scene units per simulation unit.
export const SCENE_SCALE = 4.2;

// Gravity is softened inside about this distance (a quarter of a unit: a heavy hole's shadow is 0.15
// across). Little enough that close passes are near the point-mass ones (slingshots, captures into tight
// pairs), enough that the steps stay accurate through them.
export const SOFTENING = 0.25;
// The box's depth in simulation units: how far behind the middle and toward the camera the walls stand.
const Z_BACK = 5;
const Z_FRONT = 2.5;
// The 360-degree view's cube, as a share of the frame's half height at the middle (main.js puts the camera
// far enough back that its nearest face still fits on screen).
const CUBE_FILL = 1.0;
// A new hole comes in this far inside the walls.
const WALL_MARGIN = 0.9;
// The mirrors stand WALL_INSET inside the frame's box, and in by WALL_DISK of each hole's disk radius (a
// hole's centre bounces there), so the disk, not just the shadow, stays in frame.
const WALL_INSET = 0.45;
const WALL_DISK = 0.8;
const MAX_STEP = 0.004;

// Each disk's outer radius, in its hole's own radii (Schwarzschild radii). A real disk reaches hundreds to
// thousands of them, but its light comes mostly from the inner few tens (the brightness falls as r^-3 from
// the innermost stable orbit at 3); 10 shows that bright part.
export const DISK_OUTER_RADII = 15;
// Tidal spiral arms on a disk: strength = TIDE_GAIN * (other mass / own mass) * (disk radius / distance)^3
// for the hole with the strongest tide, up to MAX_TIDE.
const TIDE_GAIN = 4;
const MAX_TIDE = 0.85;
// Grabbing a hole: a spring toward the pointer, damped, with a speed limit so a fling stays on screen.
// Stiff, because the simulation runs slower than real time (0.2 time units a second in the web app):
// the hole settles under the pointer in about 0.15 time units, half a second.
const GRAB_STIFFNESS = 1500;
const GRAB_DAMPING = 55;
// 12 units per time unit is about 15 scene units a real second: a hole crosses the screen in 3 s, and a
// fling at that speed carries it about 1.7 units past where the wall force starts before it turns.
const MAX_FLING_SPEED = 6;
// Speed limit for every hole not being dragged, in simulation units per time unit: about half the top speed
// the holes reached on their own (close passes whipped them across the screen). Faster than this, a drag
// brings the speed back down over SPEED_RELAX time units, so flings and slingshots ease off instead of
// stopping dead. Gentle orbits stay well under it (a close pair circles at about 0.4).
const MAX_SPEED = 1.75;
const SPEED_RELAX = 0.05;
// Gravitational-wave inspiral: a pair at distance r loses orbital energy at a rate that grows steeply as
// they close (the quadrupole formula gives mu^2 M^3 / r^5). Taken as a drag on the pair's relative
// velocity at rate INSPIRAL_GAIN * mu * M^2 / (r^2 + INSPIRAL_SOFTENING^2)^2 per time unit (mu the
// reduced mass, M the total), which removes energy at that rate for an orbit (v^2 ~ M / r), and keeps
// the pair's momentum. Far apart it is nothing; a pair that comes close is soon captured and spirals in.
// The quadrupole formula's own coefficient, 32/5 / c^5, with the speed of light that makes a hole's drawn
// size its Schwarzschild radius (rs = 2 m / c^2 at full size: c = 4.4 simulation units per time unit).
const INSPIRAL_GAIN = 0.004;
const INSPIRAL_SOFTENING = 0.35;
// Two holes merge when their centres are within MERGE_SHADOWS * (sum of their Schwarzschild radii): about
// where their shadows (2.6 radii across each) touch.
const MERGE_SHADOWS = 1.5;
// Energy carried off by the merger's waves, as a fraction of the pair's mass: RADIATED_EQUAL * (4 eta)^2
// for symmetric mass ratio eta = m1 m2 / M^2 (fits numerical relativity for non-spinning holes; equal
// masses give 4.8%; GW150914 lost 3 of 65 solar masses, 4.6%).
const RADIATED_EQUAL = 0.048;
// The waves leave unevenly when the masses differ, so the remnant recoils: González et al. (2007) give
// 12000 km/s * eta^2 sqrt(1 - 4 eta) (1 - 0.93 eta), at most about 175 km/s (mass ratio about 1:3), along
// the orbit. KICK_GAIN turns that into simulation speed (the largest kick is 0.25, a slow drift).
const KICK_GAIN = 17;
// The heaviest a hole can get. Holes have no strict upper mass, but past about 5e10 solar masses a disk
// can no longer shine around one (King 2016: the disk breaks up under its own gravity before reaching the
// innermost stable orbit), so growth by gas stops there. Here a merger that would pass MAX_MASS stops at it
// (the rest counted as radiated), which also keeps the biggest disk within the frame.
const MAX_MASS = 1.4;
// A new hole after each merger: a mass in [SPAWN_MASS_MIN, SPAWN_MASS_MAX] at least SPAWN_MASS_GAP away
// from both others, coming in from near the edge of the frame. It fades in over SPAWN_FADE time units.
const SPAWN_MASS_MIN = 0.35;
const SPAWN_MASS_MAX = 1.0;
const SPAWN_MASS_GAP = 0.15;
const SPAWN_FADE = 0.6;
// A merger is drawn over MERGE_EASE time units: the remnant slides from the heavier hole's place to the
// pair's centre of mass, grows to its new size and its disk turns to the new axis, while the swallowed hole
// shrinks into it; the new hole comes in after. Done at once, each was a jump on screen.
const MERGE_EASE = 0.3;
// Its speed: across, and toward the others, as fractions of the circular-orbit speed there. A hole falling
// into a group comes in on a narrow orbit; a pair on one passes close each time round, and loses energy to
// gravitational waves there (Peters 1964: the inspiral is (1 - e^2)^3.5 times as long for eccentricity e
// as for a circle), so it merges in tens of seconds where a circle of the same size takes many minutes.
const SPAWN_TANGENTIAL = 0.35;
const SPAWN_INFALL = 0.3;
// After a merger the remnant's disk feels the sudden mass loss (its gas is suddenly less bound, orbits
// turn eccentric and cross): a bright shock ring runs outward through it (Rossi et al. 2010; Corrales,
// Haiman & MacFadyen 2010). FLARE_SPEED in hole radii per time unit, fading over FLARE_DECAY time units,
// as bright as the fraction of mass lost (FLARE_PER_RADIATED per unit fraction).
const FLARE_SPEED = 6;
const FLARE_DECAY = 1.2;
const FLARE_PER_RADIATED = 18;
// Each hole's disk tilt at the start: radians around x, then around z (world to disk).
const DISK_TILTS = [[0.30, 0.10], [-0.24, -0.16], [0.12, 0.26]];
// A spinning disk is a gyroscope. Another hole's tide pulls on the disk's near and far sides unequally,
// a torque (m / d^3) (n.d) (d x n) for disk axis n and unit direction d to a hole of mass m at distance d,
// so the axis swings round d instead of tipping over (precession, as the Moon and Sun turn Earth's axis).
// The axis turns at PRECESSION_GAIN * (m / d^3) (n.d) radians per time unit around d (d softened by
// PRECESSION_SOFTENING). Strong enough that a close pass visibly turns a disk; the turns add up as the
// holes move round, so each disk keeps wandering.
const PRECESSION_GAIN = 0.6;
const PRECESSION_SOFTENING = 0.5;

// The listening point is the middle of the frame (the origin, where the centre of mass starts); a hole
// right on it would make its pull blow up, so the pull is softened over this distance.
const LISTEN_SOFTENING = 0.5;

// Quaternions [x, y, z, w]. Each disk's orientation turns its own frame (disk plane x-z, spin axis +y)
// into the world.
function quatMultiply(a, b) {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
}

export function quatAxisAngle(axis, angle) {
  const s = Math.sin(angle / 2);
  return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(angle / 2)];
}

export function quatRotate(q, v) {
  // v + 2 q.xyz x (q.xyz x v + w v)
  const [x, y, z, w] = q;
  const t = [y * v[2] - z * v[1] + w * v[0], z * v[0] - x * v[2] + w * v[1], x * v[1] - y * v[0] + w * v[2]];
  return [v[0] + 2 * (y * t[2] - z * t[1]), v[1] + 2 * (z * t[0] - x * t[2]), v[2] + 2 * (x * t[1] - y * t[0])];
}

// A world direction in a disk's own frame (as the shader's threeBodyLocal has it).
function worldToDisk(v, orientation) {
  return quatRotate([-orientation[0], -orientation[1], -orientation[2], orientation[3]], v);
}

// The starting orientations: world to disk was a turn around x, then around z, so disk to world undoes
// the z turn, then the x turn.
const startOrientations = () =>
  DISK_TILTS.map(([tx, tz]) => quatMultiply(quatAxisAngle([1, 0, 0], -tx), quatAxisAngle([0, 0, 1], -tz)));

// From quaternion a to b by t (0 to 1), the short way round.
function quatSlerp(a, b, t) {
  let cosine = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  const to = cosine < 0 ? b.map((x) => -x) : b;
  cosine = Math.abs(cosine);
  if (cosine > 0.9995) {
    const q = a.map((x, k) => x + (to[k] - x) * t);
    const length = Math.hypot(...q);
    return q.map((x) => x / length);
  }
  const angle = Math.acos(cosine);
  const wa = Math.sin((1 - t) * angle) / Math.sin(angle);
  const wb = Math.sin(t * angle) / Math.sin(angle);
  return a.map((x, k) => wa * x + wb * to[k]);
}

// The axis-to-axis turn from +y to unit vector n, as a quaternion.
function quatFromUp(n) {
  const cosine = Math.max(-1, Math.min(1, n[1]));
  const axis = [n[2], 0, -n[0]];
  const length = Math.hypot(...axis);
  if (length < 1e-6) return cosine > 0 ? [0, 0, 0, 1] : [1, 0, 0, 0];
  return quatAxisAngle(axis.map((x) => x / length), Math.acos(cosine));
}

const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const normalize = (a) => {
  const length = Math.hypot(...a);
  return length > 1e-9 ? a.map((x) => x / length) : [0, 0, 0];
};

// `count` holes (2 or 3; a slot without a hole has mass 0 and takes no part).
export function createThreeBody(random = Math.random, count = 3) {
  const m = [...START_MASSES];
  const p = [[0.97000436, -0.24308753, 0.1], [-0.97000436, 0.24308753, -0.1], [0, 0, 0]];
  const third = [-0.93240737, -0.86473146, 0];
  // A third faster than the figure-eight orbit, so the holes range out toward the edges of the frame.
  let v = [[-third[0] / 2, -third[1] / 2, 0.15], [-third[0] / 2, -third[1] / 2, -0.15], [...third]].map((q) => q.map((x) => x * 1.3));
  if (count === 2) {
    // A loose, slightly eccentric, slightly tilted orbit (the circular speed at this distance, softened
    // gravity included, is about 0.8).
    m[2] = 0;
    p[0] = [0.9, 0.1, 0.15];
    p[1] = [-0.9, -0.1, -0.15];
    const relative = 0.68;
    v = [[0, (relative * m[1]) / (m[0] + m[1]), 0.05], [0, (-relative * m[0]) / (m[0] + m[1]), -0.05], [0, 0, 0]];
  }
  const total = m[0] + m[1] + m[2];
  for (const vectors of [p, v]) {
    for (let axis = 0; axis < 3; axis++) {
      const center = (m[0] * vectors[0][axis] + m[1] * vectors[1][axis] + m[2] * vectors[2][axis]) / total;
      for (const vector of vectors) vector[axis] -= center;
    }
  }
  // Wall box half-size across the screen and up at the middle's depth (fitted to the frame below), and the
  // camera's distance from the middle (the sides close in toward it).
  const wall = [3.4, 2.1];
  let cameraDepth = 30 / SCENE_SCALE;
  // The box's depth behind and in front of the middle; in the 360-degree view (fitFrame's cube) a cube
  // seen from any side, its walls not leaning with the view (perspective 0).
  let zBack = Z_BACK;
  let zFront = Z_FRONT;
  let perspectiveGain = 1;
  const lean = (z) => Math.max(0.2, 1 - (perspectiveGain * z) / cameraDepth);
  // The hole being dragged, if any: { index, target } with the target in simulation units.
  let grab = null;
  const orientations = startOrientations();
  // Simulation time, each hole's birth time (for the fade-in) and its disk's last merger (for the flare,
  // with the flare's strength).
  let time = 0;
  // When each slot's hole appeared (the starting ones in slot order, so the last is the youngest).
  const born = [-1e3, -1e3 + 1, -1e3 + 2];
  const flares = [{ at: -1e3, strength: 0 }, { at: -1e3, strength: 0 }, { at: -1e3, strength: 0 }];
  // Mergers so far, and the latest: { at (time), position (sim units), mass, radiated (mass) }.
  let mergers = 0;
  let lastMerger = null;

  // Turns each disk's axis round the holes pulling on it (PRECESSION_GAIN), over dt time units.
  const precess = (dt) => {
    for (let i = 0; i < 3; i++) {
      const axis = quatRotate(orientations[i], [0, 1, 0]);
      for (let j = 0; j < 3; j++) {
        if (j === i) continue;
        const d = [p[j][0] - p[i][0], p[j][1] - p[i][1], p[j][2] - p[i][2]];
        const distance = Math.hypot(...d);
        const unit = d.map((x) => x / Math.max(distance, 1e-6));
        const rate = (PRECESSION_GAIN * m[j] * dot(axis, unit)) / (distance * distance + PRECESSION_SOFTENING ** 2) ** 1.5;
        orientations[i] = quatMultiply(quatAxisAngle(unit, rate * dt), orientations[i]);
      }
      const length = Math.hypot(...orientations[i]);
      orientations[i] = orientations[i].map((x) => x / length);
    }
  };

  // The holes' drawn size, as a share of their full size (the fixed view shows them at half: setSizeScale).
  let sizeScale = 1;
  const schwarzschild = (i) => (LENSING_PER_MASS * m[i] * sizeScale) / SCENE_SCALE;
  // The pair merges at its full size whatever the drawn size: at half size (the fixed view) mergers came
  // three times as seldom.
  const fullSchwarzschild = (i) => (LENSING_PER_MASS * m[i]) / SCENE_SCALE;
  const accelerations = () => {
    const a = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (let i = 0; i < 3; i++) {
      for (let j = i + 1; j < 3; j++) {
        if (!m[i] || !m[j]) continue;
        const d = [p[j][0] - p[i][0], p[j][1] - p[i][1], p[j][2] - p[i][2]];
        const r2 = dot(d, d);
        const strength = 1 / Math.pow(r2 + SOFTENING * SOFTENING, 1.5);
        const mass = m[i] + m[j];
        const reduced = (m[i] * m[j]) / mass;
        const drag = (INSPIRAL_GAIN * reduced * mass * mass) / (r2 + INSPIRAL_SOFTENING ** 2) ** 2;
        for (let k = 0; k < 3; k++) {
          a[i][k] += m[j] * strength * d[k];
          a[j][k] -= m[i] * strength * d[k];
          // Relative velocity drag, split so the pair's momentum stays.
          const relative = v[j][k] - v[i][k];
          a[i][k] += (drag * relative * m[j]) / mass;
          a[j][k] -= (drag * relative * m[i]) / mass;
        }
      }
    }
    for (let i = 0; i < 3; i++) {
      if (!m[i]) continue;

      if ((grab && grab.index === i) || !m[i]) continue;
      const speed = Math.hypot(...v[i]);
      if (speed > MAX_SPEED) {
        const drag = (speed - MAX_SPEED) / SPEED_RELAX / speed;
        for (let k = 0; k < 3; k++) a[i][k] -= drag * v[i][k];
      }
    }
    if (grab) {
      for (let k = 0; k < 3; k++) a[grab.index][k] += GRAB_STIFFNESS * (grab.target[k] - p[grab.index][k]) - GRAB_DAMPING * v[grab.index][k];
    }
    return a;
  };
  let a = accelerations();

  // Each hole's total change of velocity from bouncing off the walls so far (gas.js carries its disk's gas
  // along with it).
  const bounced = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  // The mirrors: a hole past one, heading out, turns back (its velocity across the wall reversed) and is put
  // back inside by as much as it overshot. One far outside (the frame just shrank) only turns, and comes back.
  const bounce = (i, k, low, high) => {
    for (const [limit, outward] of [[high, 1], [low, -1]]) {
      const over = outward * (p[i][k] - limit);
      if (over <= 0) continue;
      if (outward * v[i][k] > 0) {
        bounced[i][k] -= 2 * v[i][k];
        v[i][k] = -v[i][k];
      }
      if (over < 0.05) p[i][k] = limit - outward * over;
    }
  };
  const reflect = () => {
    for (let i = 0; i < 3; i++) {
      if (!m[i] || (grab && grab.index === i)) continue;
      // The sides follow the view: at depth z they stand (camera distance - z) / camera distance as far out.
      const perspective = lean(p[i][2]);
      const reach = WALL_DISK * DISK_OUTER_RADII * schwarzschild(i);
      for (let k = 0; k < 2; k++) {
        const limit = Math.max((wall[k] - WALL_INSET) * perspective - reach, 0.3);
        bounce(i, k, -limit, limit);
      }
      // The cube is seen from any side, so its front and back stand in by the disk too.
      const depthReach = perspectiveGain ? 0 : reach;
      bounce(i, 2, -Math.max(zBack - WALL_INSET - depthReach, 0.3), Math.max(zFront - WALL_INSET - depthReach, 0.3));
    }
  };
  // How far a point (simulation units) is inside the frame's box (negative: outside).
  const wallGap = (x, y, z) => {
    const perspective = lean(z);
    return Math.min(wall[0] * perspective - Math.abs(x), wall[1] * perspective - Math.abs(y), zFront - z, z + zBack);
  };

  // The merger being drawn (MERGE_EASE): slots i (the remnant) and j (swallowed, empty until the new hole
  // comes), when, where each hole was from the remnant, their masses, and the remnant disk's turn.
  let ease = null;
  // Holes wanted (setCount).
  let wanted = count;
  const smooth = (x) => {
    const t = Math.min(1, Math.max(0, x));
    return t * t * (3 - 2 * t);
  };
  const easeAmount = () => (ease ? smooth((time - ease.at) / MERGE_EASE) : 1);
  const finishEase = () => {
    if (!ease) return;
    orientations[ease.i] = ease.to;
    const j = ease.j;
    ease = null;
    if (!(m[j] > 0) && [0, 1, 2].filter((k) => m[k] > 0).length < wanted) spawn(j);
  };


  // Holes i and j become one (in slot i); slot j gets a new hole.
  const merge = (i, j) => {
    finishEase();
    const mass = m[i] + m[j];
    const eta = (m[i] * m[j]) / (mass * mass);
    const radiated = mass * RADIATED_EQUAL * (4 * eta) ** 2;
    const remnant = Math.min(mass - radiated, MAX_MASS);
    const r = [p[j][0] - p[i][0], p[j][1] - p[i][1], p[j][2] - p[i][2]];
    const relative = [v[j][0] - v[i][0], v[j][1] - v[i][1], v[j][2] - v[i][2]];
    const orbit = normalize(cross(r, relative));
    const position = [0, 1, 2].map((k) => (m[i] * p[i][k] + m[j] * p[j][k]) / mass);
    const velocity = [0, 1, 2].map((k) => (m[i] * v[i][k] + m[j] * v[j][k]) / mass);
    // Recoil along the orbit (perpendicular to the line between them), either way.
    const kickSpeed = KICK_GAIN * eta * eta * Math.sqrt(Math.max(0, 1 - 4 * eta)) * (1 - 0.93 * eta);
    const along = normalize(cross(orbit, r));
    const sign = random() < 0.5 ? -1 : 1;
    // The remnant spins mostly with the pair's orbit (an equal pair leaves spin about 0.69 from the orbit
    // alone); the disks' own axes add a little.
    const axes = [quatRotate(orientations[i], [0, 1, 0]), quatRotate(orientations[j], [0, 1, 0])];
    let axis = [0, 1, 2].map((k) => 2 * orbit[k] + (m[i] * axes[0][k] + m[j] * axes[1][k]) / mass);
    if (Math.hypot(...axis) < 1e-3) axis = axes[0];
    ease = {
      i,
      j,
      at: time,
      offsetI: [0, 1, 2].map((k) => p[i][k] - position[k]),
      offsetJ: [0, 1, 2].map((k) => p[j][k] - position[k]),
      massI: m[i],
      massJ: m[j],
      from: orientations[i],
      to: quatFromUp(normalize(axis)),
    };
    m[i] = remnant;
    p[i] = position;
    v[i] = velocity.map((x, k) => x + sign * kickSpeed * along[k]);
    flares[i] = { at: time, strength: Math.min(1.5, (FLARE_PER_RADIATED * radiated) / mass) };
    mergers += 1;
    lastMerger = { at: time, position, mass: remnant, radiated, capped: mass - radiated - remnant };
    if (grab && (grab.index === i || grab.index === j)) grab = null;
    // Slot j is empty while the merger is drawn; the new hole comes in after (finishEase).
    m[j] = 0;
    p[j] = [0, 0, 5000];
    v[j] = [0, 0, 0];
  };

  // A new hole in slot j: a mass unlike the others', near the edge of the frame where it is farthest from
  // both, drifting round the middle.
  const spawn = (j) => {
    const others = [0, 1, 2].filter((k) => k !== j && m[k] > 0);
    let mass = SPAWN_MASS_MIN;
    for (let tries = 0; tries < 20; tries++) {
      mass = SPAWN_MASS_MIN + random() * (SPAWN_MASS_MAX - SPAWN_MASS_MIN);
      if (others.every((k) => Math.abs(m[k] - mass) >= SPAWN_MASS_GAP)) break;
    }
    // As far from the others as it can be on screen (their projected distance), near the middle's depth,
    // just inside the walls.
    const candidates = [];
    const reach = WALL_DISK * DISK_OUTER_RADII * ((LENSING_PER_MASS * mass * sizeScale) / SCENE_SCALE);
    // Measured against the two holes' sizes together (their disks grow with mass), and in 3D in the 360°
    // view's cube, which is seen from every side: by centres on screen alone, a big hole's disk could
    // still reach the newborn.
    const cubeView = perspectiveGain === 0;
    for (let tries = 0; tries < 80; tries++) {
      const angle = random() * 2 * Math.PI;
      const depth = (random() - 0.5) * 2 * Math.min(zBack, zFront);
      const perspective = lean(depth);
      const candidate = [
        Math.cos(angle) * Math.max((wall[0] - WALL_MARGIN) * perspective - reach, 0.3) * 0.95,
        Math.sin(angle) * Math.max((wall[1] - WALL_MARGIN) * perspective - reach, 0.3) * 0.95,
        depth,
      ];
      const onScreen = (q) => [q[0] / lean(q[2]), q[1] / lean(q[2])];
      const here = onScreen(candidate);
      const apart = (k) => {
        if (cubeView) return Math.hypot(candidate[0] - p[k][0], candidate[1] - p[k][1], candidate[2] - p[k][2]);
        const there = onScreen(p[k]);
        return Math.hypot(here[0] - there[0], here[1] - there[1]);
      };
      const gap = others.length ? Math.min(...others.map((k) => apart(k) / (mass + m[k]))) : 0;
      candidates.push([gap, candidate]);
    }
    // Any spot nearly as roomy as the roomiest, at random: taking the roomiest every time put each newborn
    // in the same place.
    const bestGap = Math.max(...candidates.map((c) => c[0]));
    const roomy = candidates.filter((c) => c[0] >= bestGap * 0.75);
    const best = roomy[Math.floor(random() * roomy.length) % roomy.length][1];
    m[j] = mass;
    p[j] = best;
    // Falling in toward the others' centre of mass on a long, narrow orbit (SPAWN_TANGENTIAL, SPAWN_INFALL),
    // as a hole drawn into a group arrives: not circling it far out.
    const pull = others.reduce((sum, k) => sum + m[k], 0) || 1;
    const center = [0, 1, 2].map((a) => others.reduce((sum, k) => sum + m[k] * p[k][a], 0) / pull);
    const drift = [0, 1, 2].map((a) => others.reduce((sum, k) => sum + m[k] * v[k][a], 0) / pull);
    const rel = [0, 1, 2].map((a) => best[a] - center[a]);
    const radius = Math.max(Math.hypot(...rel), 1e-3);
    const inward = rel.map((x) => -x / radius);
    // Mostly across the screen, so the orbit is seen face-on rather than edge-on.
    const turn = random() < 0.5 ? -1 : 1;
    const axis = [(random() - 0.5) * 0.6, (random() - 0.5) * 0.6, turn];
    let side = [axis[1] * rel[2] - axis[2] * rel[1], axis[2] * rel[0] - axis[0] * rel[2], axis[0] * rel[1] - axis[1] * rel[0]];
    const sideLength = Math.hypot(...side) || 1;
    side = side.map((x) => x / sideLength);
    const circular = Math.sqrt(pull / Math.max(radius, 0.5));
    v[j] = [0, 1, 2].map((a) => drift[a] + circular * (SPAWN_TANGENTIAL * side[a] + SPAWN_INFALL * inward[a]));
    const speed = Math.hypot(...v[j]);
    if (speed > MAX_SPEED * 0.8) v[j] = v[j].map((x) => (x * MAX_SPEED * 0.8) / speed);
    orientations[j] = quatMultiply(quatAxisAngle([1, 0, 0], (random() - 0.5) * 1.2), quatAxisAngle([0, 0, 1], (random() - 0.5) * 1.2));
    born[j] = time;
    flares[j] = { at: -1e3, strength: 0 };
  };

  // Merges a pair whose shadows touch.
  const mergeTouching = () => {
    for (let i = 0; i < 3; i++) {
      for (let j = i + 1; j < 3; j++) {
        if (!m[i] || !m[j]) continue;
        const distance = Math.hypot(p[j][0] - p[i][0], p[j][1] - p[i][1], p[j][2] - p[i][2]);
        if (distance < MERGE_SHADOWS * (fullSchwarzschild(i) + fullSchwarzschild(j))) {
          // The heavier hole's slot keeps the remnant.
          if (m[i] >= m[j]) merge(i, j);
          else merge(j, i);
          return true;
        }
      }
    }
    return false;
  };

  // Each disk's tidal arms: the hole with the strongest tide on it, how strong, and its direction in the
  // disk's own plane.
  const tides = () => {
    const diskTide = [0, 0, 0];
    const diskTideAngle = [0, 0, 0];
    for (let i = 0; i < 3; i++) {
      let strongest = 0;
      for (let j = 0; j < 3; j++) {
        if (j === i || !m[i] || !m[j]) continue;
        const d = [p[j][0] - p[i][0], p[j][1] - p[i][1], p[j][2] - p[i][2]];
        const radius = DISK_OUTER_RADII * schwarzschild(i);
        const tide = TIDE_GAIN * (m[j] / m[i]) * (radius / Math.hypot(...d)) ** 3;
        if (tide > strongest) {
          strongest = tide;
          const local = worldToDisk(d, orientations[i]);
          diskTideAngle[i] = Math.atan2(local[2], local[0]);
        }
      }
      diskTide[i] = Math.min(strongest, MAX_TIDE);
    }
    return { diskTide, diskTideAngle };
  };

  return {
    // Walls at the frame's edge as seen at the centre's depth (0.2 inside it): the wall force starts
    // WALL_MARGIN further in, so a hole reaches the corners, and one nearer the camera, which looks
    // bigger and farther out, now and then pokes a little past the edge before it turns.
    // Distance in scene units.
    // cube: the 360-degree view, where the camera circles the middle: a cube CUBE_FILL of the frame's
    // height across, which stays in view from any side.
    fitFrame(aspect, cameraDistance, fovScale, cube = false) {
      const halfHeight = (0.5 * fovScale * cameraDistance) / SCENE_SCALE;
      cameraDepth = cameraDistance / SCENE_SCALE;
      if (cube) {
        const half = halfHeight * CUBE_FILL;
        wall[0] = half;
        wall[1] = half;
        zBack = half;
        zFront = half;
        perspectiveGain = 0;
        return;
      }
      wall[0] = halfHeight * Math.max(aspect, 0.3) - 0.2;
      wall[1] = halfHeight - 0.2;
      zBack = Z_BACK;
      zFront = Z_FRONT;
      perspectiveGain = 1;
    },
    // Advances by `duration` simulation time units (velocity Verlet in small steps).
    advance(duration) {
      if (!(duration > 0)) return;
      const span = Math.min(duration, 2);
      const steps = Math.max(1, Math.ceil(span / MAX_STEP));
      const dt = span / steps;
      for (let s = 0; s < steps; s++) {
        for (let i = 0; i < 3; i++) {
          for (let k = 0; k < 3; k++) {
            v[i][k] += 0.5 * dt * a[i][k];
            p[i][k] += dt * v[i][k];
          }
        }
        a = accelerations();
        for (let i = 0; i < 3; i++) for (let k = 0; k < 3; k++) v[i][k] += 0.5 * dt * a[i][k];
        reflect();
        precess(dt);
        time += dt;
        if (ease) {
          // The remnant's disk turns to its new axis as the merger is drawn (precession waits).
          const e = easeAmount();
          orientations[ease.i] = quatSlerp(ease.from, ease.to, e);
          if (e >= 1) {
            finishEase();
            a = accelerations();
          }
        }
        if (mergeTouching()) a = accelerations();
        if (grab) {
          const speed = Math.hypot(...v[grab.index]);
          if (speed > MAX_FLING_SPEED) v[grab.index] = v[grab.index].map((x) => (x * MAX_FLING_SPEED) / speed);
        }
      }
    },
    // Each hole as [x, y, z, lensing mass] in scene units, for the shader. A new hole grows in. An empty
    // slot is put far behind the camera with no mass, where it bends no ray the camera sees.
    sceneBodies() {
      const e = easeAmount();
      return p.map((q, i) => {
        if (ease && (i === ease.i || i === ease.j)) {
          // The merger being drawn: both slide into the remnant's place, the remnant growing to its new
          // mass and the swallowed hole shrinking away.
          const offset = i === ease.i ? ease.offsetI : ease.offsetJ;
          const mass = i === ease.i ? ease.massI + (m[i] - ease.massI) * e : ease.massJ * (1 - e);
          const at = p[ease.i].map((x, k) => (x + offset[k] * (1 - e)) * SCENE_SCALE);
          return [...at, mass > 1e-4 ? LENSING_PER_MASS * mass * sizeScale : 0];
        }
        if (!m[i]) return [0, 0, 5000, 0];
        const grow = smooth((time - born[i]) / SPAWN_FADE);
        return [q[0] * SCENE_SCALE, q[1] * SCENE_SCALE, q[2] * SCENE_SCALE, LENSING_PER_MASS * m[i] * sizeScale * Math.max(grow, 0.02)];
      });
    },
    // Each hole's mass.
    // What the gas around the holes needs (gas.js): each hole's position and velocity (simulation units),
    // mass, disk orientation, and when it was born (a new time is a new hole in that slot).
    gasSources() {
      return [0, 1, 2].map((i) => ({ position: p[i], velocity: v[i], mass: m[i], orientation: orientations[i], born: born[i], size: sizeScale, bounced: bounced[i] }));
    },
    // How far a point (simulation units) is inside the frame's box; gas outside it is gone (gas.js).
    wallGap(x, y, z) {
      return wallGap(x, y, z);
    },
    // Draws the holes (shadow, disk, and where they merge) at `scale` of their full size; their masses and
    // pulls are unchanged.
    // Keeps the holes there are and their motion: adding one brings a new hole in from as far from the
    // others as it can be; removing one takes the oldest away.
    setCount(count) {
      finishEase();
      wanted = count;
      const live = () => [0, 1, 2].filter((i) => m[i] > 0);
      while (live().length > count) {
        const oldest = live().reduce((x, y) => (born[y] < born[x] ? y : x));
        m[oldest] = 0;
        p[oldest] = [0, 0, 5000];
        v[oldest] = [0, 0, 0];
        born[oldest] = time;
        if (grab && grab.index === oldest) grab = null;
      }
      while (live().length < count) {
        const free = [0, 1, 2].find((i) => !(m[i] > 0));
        spawn(free);
      }
      a = accelerations();
    },
    setSizeScale(scale) {
      sizeScale = scale;
    },
    get sizeScale() {
      return sizeScale;
    },
    masses() {
      return [...m];
    },
    // Dragging: hold hole `index` near `target` (scene units) until released; it keeps its speed after.
    grab(index, target) {
      grab = { index, target: target.map((x) => x / SCENE_SCALE) };
    },
    release() {
      grab = null;
    },
    get grabbedIndex() {
      return grab ? grab.index : -1;
    },
    // For the shader: each disk's tidal arms (strength, and the raising hole's direction in the disk), its
    // orientation (a quaternion turning the disk's frame into the world), and the merger shock ring
    // running through it (brightness, and radius in the hole's radii).
    disks() {
      const diskFlare = flares.map((f) => f.strength * Math.exp(-(time - f.at) / FLARE_DECAY));
      const diskFlareRadius = flares.map((f) => 1.5 + FLARE_SPEED * (time - f.at));
      return { ...tides(), diskOrientations: orientations.map((q) => [...q]), diskFlare, diskFlareRadius };
    },
    // Each disk's spin axis in the world.
    diskAxes() {
      return orientations.map((q) => quatRotate(q, [0, 1, 0]));
    },
    // The latest merger: where (scene units), how long ago (time units), the remnant's mass, the mass the
    // waves carried off and the mass lost to MAX_MASS; null before the first.
    latestMerger() {
      if (!lastMerger) return null;
      return {
        position: lastMerger.position.map((x) => x * SCENE_SCALE),
        age: time - lastMerger.at,
        mass: lastMerger.mass,
        radiated: lastMerger.radiated,
        capped: lastMerger.capped,
        count: mergers,
      };
    },
    // What a listener at `listen` (scene units; the middle of the frame by default) feels as the holes
    // move: the Newtonian pull g there (softened over LISTEN_SOFTENING), how fast it changes (|dg/dt|,
    // exact from the holes' velocities: for d = hole - listener and s = |d|^2 + softening^2,
    // dg/dt = sum m (v / s^1.5 - 3 d (d.v) / s^2.5)), and the rate of that change as a frequency,
    // |dg/dt| / |g| / 2 pi (cycles per time unit). A pull that does not change gives no change and no
    // frequency: silence.
    gravitySignal(listen = [0, 0, 0]) {
      const q = listen.map((x) => x / SCENE_SCALE);
      const pull = [0, 0, 0];
      const change = [0, 0, 0];
      const soft2 = LISTEN_SOFTENING ** 2;
      for (let i = 0; i < 3; i++) {
        const d = [p[i][0] - q[0], p[i][1] - q[1], p[i][2] - q[2]];
        const s = dot(d, d) + soft2;
        const dv = dot(d, v[i]);
        for (let k = 0; k < 3; k++) {
          pull[k] += (m[i] * d[k]) / s ** 1.5;
          change[k] += m[i] * (v[i][k] / s ** 1.5 - (3 * d[k] * dv) / s ** 2.5);
        }
      }
      const pullSize = Math.hypot(...pull);
      const changeSize = Math.hypot(...change);
      return {
        pull: pullSize,
        change: changeSize,
        // dg/dt itself, for the sound's swing (gravity-sound.js createSwing).
        changeVector: change,
        rate: changeSize / Math.max(pullSize, 0.05) / (2 * Math.PI),
        merger: this.latestMerger(),
      };
    },
  };
}
