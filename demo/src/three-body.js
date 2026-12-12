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

// Disk gas (see updateGas): disk size in the hole's own radii for one unit of gas, the smallest disk the
// shader draws, and the rates (per simulation time unit).
export const DISK_OUTER_RADII = 6.5;
const MIN_DISK_RADII = 4.3;
export const MAX_DISK_RADII = 10;
const TRANSFER_RATE = 1.6;
const TRANSFER_KEPT = 0.8;
const REFILL_RATE = 0.05;
const DISK_FOLLOW_RATE = 5;
const STREAM_FOLLOW_RATE = 3;

// Eggleton's fit for the Roche lobe radius of a body of mass ratio q = own / other, as a fraction of the
// separation: inside it, gas stays bound to its own hole.
function rocheLobeFraction(q) {
  const q3 = Math.cbrt(q);
  return (0.49 * q3 * q3) / (0.6 * q3 * q3 + Math.log(1 + q3));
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
    return a;
  };
  let a = accelerations();

  // Disk gas. Each hole's disk holds some gas (1 = the usual disk) and would spread to DISK_OUTER_RADII
  // times the square root of it. When another hole comes close, the disk is cut down to its Roche lobe.
  // If that hole is the heavier one, the gas beyond the lobe flows over to it (most of it; the rest is
  // lost), through a stream from the donor's side of the gap that curves onto the accretor's disk; the
  // heavier hole's own disk is only cut back, and grows again as it leaves. Disks slowly refill toward 1.
  const gas = [1, 1, 1];
  const diskOuter = [DISK_OUTER_RADII, DISK_OUTER_RADII, DISK_OUTER_RADII];
  const inflow = [0, 0, 0];
  const stream = { donor: 0, accretor: 1, intensity: 0 };
  const scenePos = (i) => p[i].map((x) => x * SCENE_SCALE);
  const updateGas = (dt) => {
    const lobe = [Infinity, Infinity, Infinity];
    const neighbour = [0, 0, 0];
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) {
        if (i === j) continue;
        const separation = Math.hypot(p[j][0] - p[i][0], p[j][1] - p[i][1], p[j][2] - p[i][2]) * SCENE_SCALE;
        const radii = (rocheLobeFraction(MASSES[i] / MASSES[j]) * separation) / LENSING_MASSES[i];
        if (radii < lobe[i]) {
          lobe[i] = radii;
          neighbour[i] = j;
        }
      }
    }
    const rates = [0, 0, 0];
    const gained = [0, 0, 0];
    for (let i = 0; i < 3; i++) {
      // The heavier hole of a pair takes the gas; the lighter one only loses it.
      if (MASSES[neighbour[i]] <= MASSES[i]) continue;
      const wanted = DISK_OUTER_RADII * Math.sqrt(gas[i]);
      const overflow = Math.max(wanted - lobe[i], 0) / wanted;
      rates[i] = TRANSFER_RATE * overflow * gas[i];
      gained[neighbour[i]] += rates[i] * TRANSFER_KEPT;
    }
    for (let i = 0; i < 3; i++) {
      gas[i] = Math.min(Math.max(gas[i] + (gained[i] - rates[i] + REFILL_RATE * (1 - gas[i])) * dt, 0.05), 3);
      const target = Math.max(Math.min(DISK_OUTER_RADII * Math.sqrt(gas[i]), lobe[i], MAX_DISK_RADII), MIN_DISK_RADII);
      diskOuter[i] += (target - diskOuter[i]) * Math.min(DISK_FOLLOW_RATE * dt, 1);
      inflow[i] += (gained[i] - inflow[i]) * Math.min(DISK_FOLLOW_RATE * dt, 1);
    }
    // One stream at a time: the strongest flow, switching only once the current one has faded.
    let strongest = 0;
    for (let i = 1; i < 3; i++) if (rates[i] > rates[strongest]) strongest = i;
    if (stream.intensity < 0.03 && rates[strongest] > 0) {
      stream.donor = strongest;
      stream.accretor = neighbour[strongest];
    }
    const target = Math.min(rates[stream.donor] / 0.25, 1) * (neighbour[stream.donor] === stream.accretor ? 1 : 0);
    stream.intensity += (target - stream.intensity) * Math.min(STREAM_FOLLOW_RATE * dt, 1);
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
        updateGas(dt);
      }
    },
    // For the shader. Disks: outer radius in each hole's radii, and brightness (more gas, and gas
    // arriving, make a disk brighter). Stream: three control points of a curve (scene units) from the
    // donor's side of the gap to the accretor's disk edge, its width and intensity.
    gasState() {
      const { donor, accretor } = stream;
      const from = scenePos(donor);
      const to = scenePos(accretor);
      const axis = [to[0] - from[0], to[1] - from[1], to[2] - from[2]];
      const separation = Math.hypot(...axis) || 1;
      const n = axis.map((x) => x / separation);
      // Sideways: the donor's motion relative to the accretor, across the line between them. The gas
      // keeps that motion, so it swings round and lands on the leading edge of the accretor's disk.
      const relative = [0, 1, 2].map((k) => v[donor][k] - v[accretor][k]);
      const along = relative[0] * n[0] + relative[1] * n[1] + relative[2] * n[2];
      let side = relative.map((x, k) => x - along * n[k]);
      const sideLength = Math.hypot(...side);
      side = sideLength > 1e-6 ? side.map((x) => x / sideLength) : [-n[1], n[0], 0];
      const donorEdge = Math.min(diskOuter[donor] * LENSING_MASSES[donor], separation * 0.45);
      const accretorEdge = Math.min(diskOuter[accretor] * LENSING_MASSES[accretor] * 0.85, separation * 0.45);
      const p0 = from.map((x, k) => x + n[k] * donorEdge);
      const p2 = to.map((x, k) => x + side[k] * accretorEdge - n[k] * accretorEdge * 0.3);
      const p1 = p0.map((x, k) => (x + p2[k]) * 0.5 + side[k] * separation * 0.22);
      return {
        diskOuter: [...diskOuter],
        diskGain: [0, 1, 2].map((i) => Math.min(Math.max(Math.sqrt(gas[i]) * (1 + 1.5 * Math.min(inflow[i], 1)), 0.25), 2.2)),
        stream: { p0, p1, p2, width: LENSING_MASSES[accretor] * 0.55, intensity: stream.intensity },
        gas: [...gas],
      };
    },
    // Each hole as [x, y, z, lensing mass] in scene units, for the shader.
    sceneBodies() {
      return p.map((q, i) => [q[0] * SCENE_SCALE, q[1] * SCENE_SCALE, q[2] * SCENE_SCALE, LENSING_MASSES[i]]);
    },
  };
}
