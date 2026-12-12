// Three black holes pulling on each other (ThreeBodySimulation.swift in the macOS app, same numbers).
//
// Plain Newtonian three-body motion soon pairs two bodies up tight and flings the third away. Here:
// - gravity is softened at short range, so a passing pair is not captured into a tight binary;
// - a stiff repulsive core keeps every pair apart, so the holes never touch or merge;
// - soft walls just outside the visible frame push a body back once it nears an edge (a force growing
//   with the square of how far it went in), so it can reach the corners but bounces back into the photo.
// - a speed limit (MAX_SPEED) eases off close-pass slingshots and flings.
// Checked over 2000 time units (16:10 frame, as seen on screen, default zoom): screen speed peaks at about
// 1.2 scene units a second (half what it was without the limit), the centres spend about 11% of the time
// in the outer 40% of the frame and never pass an edge; closest approach 0.71.
// Starting from a slightly tilted, unequal-mass figure-eight, the motion stays bounded but never repeats.
//
// Each hole carries an accretion disk; another hole passing close raises tidal spiral arms on it and
// turns the disk's spin axis (see PRECESSION_GAIN). A hole can also be grabbed and flung. gravitySignal() is what a listener at the middle of the frame would pick
// up as they move (turned into sound by gravity-sound.js).

const MASSES = [1.5, 0.9, 0.5];
// Lensing mass of each hole in the shader (its Schwarzschild radius in scene units): in proportion to its
// mass, so the heavy hole looks three times the size of the light one (shadow, ring and disk alike).
export const LENSING_MASSES = MASSES.map((m) => 0.43 * m);
// Scene units per simulation unit.
export const SCENE_SCALE = 4.2;

const SOFTENING = 1.2;
const CORE_RADIUS = 0.8;
const CORE_STIFFNESS = 150;
const WALL_MARGIN = 0.9;
const WALL_STRENGTH = 40;
const MAX_STEP = 0.004;

// Each disk's outer radius, in its hole's own radii.
export const DISK_OUTER_RADII = 6.5;
// Tidal spiral arms on a disk: strength = TIDE_GAIN * (other mass / own mass) * (disk radius / distance)^3
// for the hole with the strongest tide, up to MAX_TIDE.
const TIDE_GAIN = 10;
const MAX_TIDE = 0.85;
// Grabbing a hole: a spring toward the pointer, damped, with a speed limit so a fling stays on screen.
// Stiff, because the simulation runs slower than real time (0.3 time units a second in the web app):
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
const MAX_SPEED = 1.0;
const SPEED_RELAX = 0.12;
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

function quatAxisAngle(axis, angle) {
  const s = Math.sin(angle / 2);
  return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(angle / 2)];
}

function quatRotate(q, v) {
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

export function createThreeBody() {
  const p = [[0.97000436, -0.24308753, 0.1], [-0.97000436, 0.24308753, -0.1], [0, 0, 0]];
  const third = [-0.93240737, -0.86473146, 0];
  // A third faster than the figure-eight orbit, so the holes range out toward the edges of the frame.
  const v = [[-third[0] / 2, -third[1] / 2, 0.15], [-third[0] / 2, -third[1] / 2, -0.15], [...third]].map((q) => q.map((x) => x * 1.3));
  const total = MASSES[0] + MASSES[1] + MASSES[2];
  for (const vectors of [p, v]) {
    for (let axis = 0; axis < 3; axis++) {
      const center = (MASSES[0] * vectors[0][axis] + MASSES[1] * vectors[1][axis] + MASSES[2] * vectors[2][axis]) / total;
      for (const vector of vectors) vector[axis] -= center;
    }
  }
  // Wall box half-size (x across the screen, y up, z toward the camera), fitted to the frame below.
  const wall = [3.4, 2.1, 2.4];
  // The hole being dragged, if any: { index, target } with the target in simulation units.
  let grab = null;
  const orientations = startOrientations();

  // Turns each disk's axis round the holes pulling on it (PRECESSION_GAIN), over dt time units.
  const precess = (dt) => {
    for (let i = 0; i < 3; i++) {
      const axis = quatRotate(orientations[i], [0, 1, 0]);
      for (let j = 0; j < 3; j++) {
        if (j === i) continue;
        const d = [p[j][0] - p[i][0], p[j][1] - p[i][1], p[j][2] - p[i][2]];
        const distance = Math.hypot(...d);
        const unit = d.map((x) => x / Math.max(distance, 1e-6));
        const along = axis[0] * unit[0] + axis[1] * unit[1] + axis[2] * unit[2];
        const rate = (PRECESSION_GAIN * MASSES[j] * along) / (distance * distance + PRECESSION_SOFTENING ** 2) ** 1.5;
        orientations[i] = quatMultiply(quatAxisAngle(unit, rate * dt), orientations[i]);
      }
      const length = Math.hypot(...orientations[i]);
      orientations[i] = orientations[i].map((x) => x / length);
    }
  };

  const accelerations = () => {
    const a = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (let i = 0; i < 3; i++) {
      for (let j = i + 1; j < 3; j++) {
        const d = [p[j][0] - p[i][0], p[j][1] - p[i][1], p[j][2] - p[i][2]];
        const r2 = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
        const r = Math.sqrt(r2);
        let strength = 1 / Math.pow(r2 + SOFTENING * SOFTENING, 1.5);
        if (r < CORE_RADIUS) strength -= (CORE_STIFFNESS * (CORE_RADIUS - r)) / Math.max(r, 1e-3);
        for (let k = 0; k < 3; k++) {
          a[i][k] += MASSES[j] * strength * d[k];
          a[j][k] -= MASSES[i] * strength * d[k];
        }
      }
    }
    for (let i = 0; i < 3; i++) {
      for (let k = 0; k < 3; k++) {
        const over = Math.abs(p[i][k]) - (wall[k] - WALL_MARGIN);
        if (over > 0) a[i][k] -= Math.sign(p[i][k]) * WALL_STRENGTH * over * over;
      }
    }
    for (let i = 0; i < 3; i++) {
      if (grab && grab.index === i) continue;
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

  // Each disk's tidal arms: the hole with the strongest tide on it, how strong, and its direction in the
  // disk's own plane.
  const tides = () => {
    const diskTide = [0, 0, 0];
    const diskTideAngle = [0, 0, 0];
    for (let i = 0; i < 3; i++) {
      let strongest = 0;
      for (let j = 0; j < 3; j++) {
        if (j === i) continue;
        const d = [p[j][0] - p[i][0], p[j][1] - p[i][1], p[j][2] - p[i][2]];
        const radius = (DISK_OUTER_RADII * LENSING_MASSES[i]) / SCENE_SCALE;
        const tide = TIDE_GAIN * (MASSES[j] / MASSES[i]) * (radius / Math.hypot(...d)) ** 3;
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
    fitFrame(aspect, cameraDistance, fovScale) {
      const halfHeight = (0.5 * fovScale * cameraDistance) / SCENE_SCALE;
      wall[0] = halfHeight * Math.max(aspect, 0.3) - 0.2;
      wall[1] = halfHeight - 0.2;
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
        precess(dt);
        if (grab) {
          const speed = Math.hypot(...v[grab.index]);
          if (speed > MAX_FLING_SPEED) v[grab.index] = v[grab.index].map((x) => (x * MAX_FLING_SPEED) / speed);
        }
      }
    },
    // Each hole as [x, y, z, lensing mass] in scene units, for the shader.
    sceneBodies() {
      return p.map((q, i) => [q[0] * SCENE_SCALE, q[1] * SCENE_SCALE, q[2] * SCENE_SCALE, LENSING_MASSES[i]]);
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
    // For the shader: each disk's tidal arms (strength, and the raising hole's direction in the disk) and
    // its orientation (a quaternion turning the disk's frame into the world).
    disks() {
      return { ...tides(), diskOrientations: orientations.map((q) => [...q]) };
    },
    // Each disk's spin axis in the world.
    diskAxes() {
      return orientations.map((q) => quatRotate(q, [0, 1, 0]));
    },
    // What the listening point picks up, in simulation units:
    // - strainPlus, strainCross: the two polarisations of the gravitational wave reaching a listener on
    //   the camera's line of sight (+z), from the quadrupole formula: the second time derivative of the
    //   mass quadrupole, h+ = (Q''xx - Q''yy) / 2 and hx = Q''xy (the trace part drops out). Q'' is
    //   exact from positions, speeds and accelerations, so drags and wall bounces show up too;
    // - gwFrequency: twice the orbital frequency of the closest pair (cycles per time unit), the pitch of
    //   the wave as a binary's chirp has it;
    // - pull: the size of the Newtonian pull at the listening point;
    // - separation: the closest pair's distance.
    gravitySignal() {
      let qxx = 0;
      let qyy = 0;
      let qxy = 0;
      const pull = [0, 0, 0];
      for (let i = 0; i < 3; i++) {
        const [x, y] = p[i];
        const [vx, vy] = v[i];
        const [ax, ay] = a[i];
        qxx += MASSES[i] * 2 * (ax * x + vx * vx);
        qyy += MASSES[i] * 2 * (ay * y + vy * vy);
        qxy += MASSES[i] * (ax * y + x * ay + 2 * vx * vy);
        const r2 = p[i][0] ** 2 + p[i][1] ** 2 + p[i][2] ** 2 + LISTEN_SOFTENING ** 2;
        for (let k = 0; k < 3; k++) pull[k] += (MASSES[i] * p[i][k]) / r2 ** 1.5;
      }
      let separation = Infinity;
      let gwFrequency = 0;
      for (let i = 0; i < 3; i++) {
        for (let j = i + 1; j < 3; j++) {
          const r = [p[j][0] - p[i][0], p[j][1] - p[i][1], p[j][2] - p[i][2]];
          const w = [v[j][0] - v[i][0], v[j][1] - v[i][1], v[j][2] - v[i][2]];
          const r2 = r[0] * r[0] + r[1] * r[1] + r[2] * r[2];
          if (Math.sqrt(r2) >= separation) continue;
          separation = Math.sqrt(r2);
          const spin = Math.hypot(r[1] * w[2] - r[2] * w[1], r[2] * w[0] - r[0] * w[2], r[0] * w[1] - r[1] * w[0]);
          // Angular speed spin / r^2; the wave runs at twice the orbit: 2 * omega / (2 pi).
          gwFrequency = spin / Math.max(r2, 1e-6) / Math.PI;
        }
      }
      return { strainPlus: (qxx - qyy) / 2, strainCross: qxy, gwFrequency, pull: Math.hypot(...pull), separation };
    },
  };
}
