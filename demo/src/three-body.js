// Three black holes pulling on each other (ThreeBodySimulation.swift in the macOS app, same numbers).
//
// Plain Newtonian three-body motion soon pairs two bodies up tight and flings the third away. Here:
// - gravity is softened at short range, so a passing pair is not captured into a tight binary;
// - a stiff repulsive core keeps every pair apart, so the holes never touch or merge;
// - soft walls just outside the visible frame push a body back once it nears an edge (a force growing
//   with the square of how far it went in), so it can reach the corners but bounces back into the photo.
// Checked over 2000 time units (16:10 frame, as seen on screen): centres reach the edges, spend about 40%
// of the time in the outer 40% of the frame and about 1% just past an edge; closest approach 0.68.
// Starting from a slightly tilted, unequal-mass figure-eight, the motion stays bounded but never repeats.
//
// Each hole carries an accretion disk; another hole passing close raises tidal spiral arms on it. A hole
// can also be grabbed and flung. gravitySignal() is what a listener at the middle of the frame would pick
// up as they move (turned into sound by gravity-sound.js).

const MASSES = [1.0, 0.9, 0.8];
// Lensing mass of each hole in the shader (its Schwarzschild radius in scene units).
export const LENSING_MASSES = [0.46, 0.41, 0.37];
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
const MAX_FLING_SPEED = 12;
// Each hole's disk tilt, as in the shader's threeBodyLocal: radians around x, then around z.
const DISK_TILTS = [[0.30, 0.10], [-0.24, -0.16], [0.12, 0.26]];

// The listening point is the middle of the frame (the origin, where the centre of mass starts); a hole
// right on it would make its pull blow up, so the pull is softened over this distance.
const LISTEN_SOFTENING = 0.5;

// A world direction in a disk's own frame (as the shader's threeBodyLocal has it).
function worldToDisk(v, index) {
  const [tx, tz] = DISK_TILTS[index];
  const cz = Math.cos(tz), sz = Math.sin(tz), cx = Math.cos(tx), sx = Math.sin(tx);
  const a = [v[0], v[1] * cx - v[2] * sx, v[1] * sx + v[2] * cx];
  return [a[0] * cz - a[1] * sz, a[0] * sz + a[1] * cz, a[2]];
}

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
          const local = worldToDisk(d, i);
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
    // For the shader: each disk's tidal arms (strength, and the raising hole's direction in the disk).
    disks() {
      return tides();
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
