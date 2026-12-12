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
// Each hole carries an accretion disk, and the disks' gas is simulated (see the gas section below): a
// close pass tears gas off a disk's edge as particles that fly through the three holes' gravity, to be
// swallowed by a disk or to thin out and fade in empty space. A hole can also be grabbed and flung.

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

// Disk gas. A disk's size, in its hole's own radii, for one unit of gas (1 = the usual disk), the
// smallest and largest disk drawn, and rates per simulation time unit.
export const DISK_OUTER_RADII = 6.5;
const MIN_DISK_RADII = 4.3;
const MAX_DISK_RADII = 10;
// Gas beyond the Roche lobe leaves at this rate (times the fraction of the disk beyond it).
const STRIP_RATE = 1.6;
const REFILL_RATE = 0.05;
const DISK_FOLLOW_RATE = 5;
// Torn-off gas: each particle carries this much gas, at most this many at once. A particle fades over
// GAS_LIFETIME (faster once it leaves the volume the shader sees); gravity on it is softened only a little.
const GAS_PER_PARTICLE = 0.0005;
export const MAX_GAS_PARTICLES = 5000;
const GAS_LIFETIME = 6;
const GAS_SOFTENING = 0.06;
// Torn-off gas leaves where a real overflowing disk loses it: mostly through the inner Lagrange point (L1,
// on the line to the other hole, at the edge of the Roche lobe), the rest out of the far side (L2), as a
// narrow nozzle (SPAWN_SPREAD across, in simulation units), and cannot fall back into its own disk for
// OWN_DISK_GRACE. Speeds are fractions of the disk's orbital speed there: along the disk's turn, and along
// the line to the other hole. At L1 the gas has lost much of its orbit and falls toward the other hole, a
// stream bridging the two; at L2 it is flung outward faster than the orbit, a tidal tail.
const L1_SHARE = 0.65;
const SPAWN_SPREAD = 0.025;
const L1_TURN = 0.6;
const L1_FALL = 0.5;
const L2_TURN = 1.1;
const L2_FLING = 0.5;
const OWN_DISK_GRACE = 0.5;
// The gas is a fluid, roughly as in smoothed-particle hydrodynamics: each particle feels the particles
// within SPH_RADIUS (simulation units). Pressure (isothermal, sound speed SOUND_SPEED, far below the orbital
// speeds of 1 to 4) spreads a stream only slowly, and viscosity pulls each particle's velocity toward its
// neighbours' at VISCOSITY per time unit, which damps crossing flows: gas gathers into thin coherent
// streams and arcs instead of a spray.
const SPH_RADIUS = 0.1;
const SOUND_SPEED = 0.1;
const VISCOSITY = 4;
const HASH_SIZE = 8192;
// Tidal spiral arms on a disk: strength = TIDE_GAIN * (other mass / own mass) * (disk radius / distance)^3
// for the hole with the strongest tide, up to MAX_TIDE (about 0.8 when the disk is cut to its Roche lobe).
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
// The gas density grid handed to the shader: cells across x, y, z, and a coarse grid (one cell per
// COARSE_FACTOR^3 fine cells) marking where any gas is, so rays can skip empty space.
export const GAS_GRID = [144, 96, 64];
export const COARSE_FACTOR = 4;
const GAS_GRID_GAIN = 1500;
const GAS_GRID_RANGE = 8;
// Each particle is drawn as a streak along the path it just travelled: this far back (time units), and at
// most this long (simulation units). Torn gas is stretched along its orbit into threads and sheets.
const GAS_TRAIL_TIME = 0.12;
const MAX_GAS_TRAIL = 0.4;

// Each hole's disk tilt, as in the shader's threeBodyLocal: radians around x, then around z.
const DISK_TILTS = [[0.30, 0.10], [-0.24, -0.16], [0.12, 0.26]];

// A local disk direction (y up from the disk) in world axes: the inverse of threeBodyLocal's rotation.
function diskToWorld(w, index) {
  const [tx, tz] = DISK_TILTS[index];
  const cz = Math.cos(tz), sz = Math.sin(tz), cx = Math.cos(tx), sx = Math.sin(tx);
  const a = [w[0] * cz + w[1] * sz, -w[0] * sz + w[1] * cz, w[2]];
  return [a[0], a[1] * cx + a[2] * sx, -a[1] * sx + a[2] * cx];
}
function worldToDisk(v, index) {
  const [tx, tz] = DISK_TILTS[index];
  const cz = Math.cos(tz), sz = Math.sin(tz), cx = Math.cos(tx), sx = Math.sin(tx);
  const a = [v[0], v[1] * cx - v[2] * sx, v[1] * sx + v[2] * cx];
  return [a[0] * cz - a[1] * sz, a[0] * sz + a[1] * cz, a[2]];
}

// Eggleton's fit for the Roche lobe radius of a body of mass ratio q = own / other, as a fraction of the
// separation: inside it, gas stays bound to its own hole.
function rocheLobeFraction(q) {
  const q3 = Math.cbrt(q);
  return (0.49 * q3 * q3) / (0.6 * q3 * q3 + Math.log(1 + q3));
}

// A small seeded random generator (mulberry32), the same in the macOS app, and normal deviates from it.
function createRandom(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const gaussian = () => Math.sqrt(-2 * Math.log(1 - next())) * Math.cos(2 * Math.PI * next());
  return { next, gaussian };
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

  // ---- Disk gas ----
  // Each disk holds some gas and would spread to DISK_OUTER_RADII times the square root of it. Another
  // hole coming close cuts the disk down to its Roche lobe, and the gas beyond leaves through its L1 and
  // L2 nozzles as particles (see spawn), moved by gravity and by each other (see fluid: pressure and
  // viscosity). A particle that falls within another (or its own) disk joins it; one that does not thins
  // out and fades. Disks slowly refill toward 1. Disks near another hole also show tidal spiral arms.
  const gas = [1, 1, 1];
  const diskOuter = [DISK_OUTER_RADII, DISK_OUTER_RADII, DISK_OUTER_RADII];
  const inflow = [0, 0, 0];
  const pending = [0, 0, 0];
  const random = createRandom(20261212);
  const particles = {
    count: 0,
    position: new Float64Array(MAX_GAS_PARTICLES * 3),
    velocity: new Float64Array(MAX_GAS_PARTICLES * 3),
    life: new Float64Array(MAX_GAS_PARTICLES),
    origin: new Uint8Array(MAX_GAS_PARTICLES),
  };
  // Half-size of the volume the shader sees gas in, in simulation units (set by fitFrame).
  const gridHalf = [4, 3, 3];
  const stats = { torn: 0, swallowed: 0, swallowedBack: 0, faded: 0 };

  const spawn = (i, j, lobeRadii) => {
    if (particles.count >= MAX_GAS_PARTICLES) return;
    const d = [p[j][0] - p[i][0], p[j][1] - p[i][1], p[j][2] - p[i][2]];
    const length = Math.hypot(...d);
    const toward = d.map((x) => x / length);
    const l1 = random.next() < L1_SHARE;
    // The lobe's edge on the line to the other hole (L1), or opposite it (L2), and the nozzle around it.
    const radius = (lobeRadii * LENSING_MASSES[i]) / SCENE_SCALE;
    const side = l1 ? 1 : -1;
    const n = particles.count++;
    for (let k = 0; k < 3; k++) {
      particles.position[n * 3 + k] = p[i][k] + toward[k] * radius * side * (l1 ? 1 : 1.1) + random.gaussian() * SPAWN_SPREAD;
    }
    // The disk's orbital motion at that point (the disk turns along (-sin, 0, cos) in its own frame).
    const local = worldToDisk(toward.map((x) => x * side), i);
    const azimuth = Math.atan2(local[2], local[0]);
    const tangent = diskToWorld([-Math.sin(azimuth), 0, Math.cos(azimuth)], i);
    const speed = Math.sqrt(MASSES[i] / radius);
    for (let k = 0; k < 3; k++) {
      particles.velocity[n * 3 + k] = v[i][k] + tangent[k] * speed * (l1 ? L1_TURN : L2_TURN) + toward[k] * side * speed * (l1 ? L1_FALL : L2_FLING);
    }
    particles.life[n] = 1;
    particles.origin[n] = i;
    density[n] = 1;
    stats.torn++;
  };

  // Pressure and viscosity between nearby particles (see SPH_RADIUS), found through a hashed grid of
  // cells SPH_RADIUS across: weights w = (1 - r^2/h^2)^3, density = the sum of w (self included).
  const cellHead = new Int32Array(HASH_SIZE);
  const cellNext = new Int32Array(MAX_GAS_PARTICLES);
  const density = new Float64Array(MAX_GAS_PARTICLES).fill(1);
  // Neighbour pairs found this step: for particle n, pairs pairStart[n] .. pairStart[n + 1] - 1, each the
  // other particle and its weight.
  const pairStart = new Int32Array(MAX_GAS_PARTICLES + 1);
  let pairOther = new Int32Array(MAX_GAS_PARTICLES * 32);
  let pairWeight = new Float64Array(MAX_GAS_PARTICLES * 32);
  const cellOf = (x, y, z) => ((Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) >>> 0) % HASH_SIZE;
  const fluid = (dt) => {
    const count = particles.count;
    const pos = particles.position, vel = particles.velocity;
    const h = SPH_RADIUS, h2 = h * h;
    cellHead.fill(-1);
    for (let n = 0; n < count; n++) {
      const c = cellOf(Math.floor(pos[n * 3] / h), Math.floor(pos[n * 3 + 1] / h), Math.floor(pos[n * 3 + 2] / h));
      cellNext[n] = cellHead[c];
      cellHead[c] = n;
    }
    let pairs = 0;
    for (let n = 0; n < count; n++) {
      pairStart[n] = pairs;
      const x = pos[n * 3], y = pos[n * 3 + 1], z = pos[n * 3 + 2];
      const cx = Math.floor(x / h), cy = Math.floor(y / h), cz = Math.floor(z / h);
      let rho = 1;
      for (let dz = -1; dz <= 1; dz++) {
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            for (let m = cellHead[cellOf(cx + dx, cy + dy, cz + dz)]; m >= 0; m = cellNext[m]) {
              if (m === n) continue;
              const ex = x - pos[m * 3], ey = y - pos[m * 3 + 1], ez = z - pos[m * 3 + 2];
              const r2 = ex * ex + ey * ey + ez * ez;
              if (r2 >= h2) continue;
              const q = 1 - r2 / h2;
              rho += q * q * q;
              if (pairs >= pairOther.length) {
                const grownOther = new Int32Array(pairOther.length * 2);
                grownOther.set(pairOther);
                pairOther = grownOther;
                const grownWeight = new Float64Array(pairWeight.length * 2);
                grownWeight.set(pairWeight);
                pairWeight = grownWeight;
              }
              pairOther[pairs] = m;
              pairWeight[pairs] = q;
              pairs++;
            }
          }
        }
      }
      density[n] = rho;
    }
    pairStart[count] = pairs;
    const c2 = SOUND_SPEED * SOUND_SPEED;
    const relax = Math.min(VISCOSITY * dt, 1);
    for (let n = 0; n < count; n++) {
      const x = pos[n * 3], y = pos[n * 3 + 1], z = pos[n * 3 + 2];
      const rn = density[n];
      let ax = 0, ay = 0, az = 0, wsum = 0, mx = 0, my = 0, mz = 0;
      for (let k = pairStart[n]; k < pairStart[n + 1]; k++) {
        const m = pairOther[k], q = pairWeight[k];
        // Pressure: -c^2 (1/rho_n + 1/rho_m) grad w, pushing apart along the line between them.
        const push = (c2 * (1 / rn + 1 / density[m]) * 6 * q * q) / h2;
        ax += (x - pos[m * 3]) * push;
        ay += (y - pos[m * 3 + 1]) * push;
        az += (z - pos[m * 3 + 2]) * push;
        const w = q * q * q;
        wsum += w;
        mx += w * vel[m * 3];
        my += w * vel[m * 3 + 1];
        mz += w * vel[m * 3 + 2];
      }
      // Viscosity: toward the neighbours' mean velocity, more strongly the more neighbours there are.
      const pull = wsum > 0 ? (relax * wsum) / rn : 0;
      vel[n * 3] += ax * dt + (wsum > 0 ? (mx / wsum - vel[n * 3]) * pull : 0);
      vel[n * 3 + 1] += ay * dt + (wsum > 0 ? (my / wsum - vel[n * 3 + 1]) * pull : 0);
      vel[n * 3 + 2] += az * dt + (wsum > 0 ? (mz / wsum - vel[n * 3 + 2]) * pull : 0);
    }
  };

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
    const follow = Math.min(DISK_FOLLOW_RATE * dt, 1);
    const swallowed = [0, 0, 0];
    fluid(dt);
    // Particles: gravity from the holes, then swallowed, faded or kept.
    // Gas is swallowed inside 70% of a disk's radius; by its own disk, only inside 45%.
    const capture = [0, 1, 2].map((k) => (Math.max(diskOuter[k] * 0.7, 3) * LENSING_MASSES[k]) / SCENE_SCALE);
    const captureOwn = [0, 1, 2].map((k) => (diskOuter[k] * 0.45 * LENSING_MASSES[k]) / SCENE_SCALE);
    let n = 0;
    while (n < particles.count) {
      const o = n * 3;
      let inside = -1;
      for (let k = 0; k < 3; k++) {
        const dx = p[k][0] - particles.position[o];
        const dy = p[k][1] - particles.position[o + 1];
        const dz = p[k][2] - particles.position[o + 2];
        const r2 = dx * dx + dy * dy + dz * dz;
        const age = (1 - particles.life[n]) * GAS_LIFETIME;
        const own = k === particles.origin[n];
        const reach = own ? captureOwn[k] : capture[k];
        if (r2 < reach * reach && (!own || age > OWN_DISK_GRACE)) inside = k;
        const pull = (MASSES[k] * dt) / Math.pow(r2 + GAS_SOFTENING * GAS_SOFTENING, 1.5);
        particles.velocity[o] += dx * pull;
        particles.velocity[o + 1] += dy * pull;
        particles.velocity[o + 2] += dz * pull;
      }
      for (let k = 0; k < 3; k++) particles.position[o + k] += particles.velocity[o + k] * dt;
      const outside = [0, 1, 2].some((k) => Math.abs(particles.position[o + k]) > gridHalf[k]);
      particles.life[n] -= (dt / GAS_LIFETIME) * (outside ? 6 : 1);
      const gone = inside >= 0 || particles.life[n] <= 0;
      if (inside >= 0) {
        swallowed[inside] += GAS_PER_PARTICLE;
        stats.swallowed++;
        if (inside === particles.origin[n]) stats.swallowedBack++;
      } else if (gone) {
        stats.faded++;
      }
      if (gone) {
        // Remove by moving the last particle here.
        const last = --particles.count;
        for (let k = 0; k < 3; k++) {
          particles.position[o + k] = particles.position[last * 3 + k];
          particles.velocity[o + k] = particles.velocity[last * 3 + k];
        }
        particles.life[n] = particles.life[last];
        particles.origin[n] = particles.origin[last];
        density[n] = density[last];
      } else {
        n++;
      }
    }
    for (let i = 0; i < 3; i++) {
      const wanted = DISK_OUTER_RADII * Math.sqrt(gas[i]);
      const overflow = Math.max(wanted - lobe[i], 0) / wanted;
      const torn = STRIP_RATE * overflow * gas[i] * dt;
      gas[i] = Math.min(Math.max(gas[i] - torn + swallowed[i] + REFILL_RATE * (1 - gas[i]) * dt, 0.05), 3);
      pending[i] += torn / GAS_PER_PARTICLE;
      while (pending[i] >= 1) {
        pending[i] -= 1;
        spawn(i, neighbour[i], lobe[i]);
      }
      const target = Math.max(Math.min(wanted, lobe[i], MAX_DISK_RADII), MIN_DISK_RADII);
      diskOuter[i] += (target - diskOuter[i]) * follow;
      inflow[i] += (swallowed[i] / Math.max(dt, 1e-6) - inflow[i]) * follow;
    }
  };

  // Each disk's tidal arms: the hole with the strongest tide on it, how strong, and its direction in the
  // disk's own plane (as the shader's threeBodyLocal frame has it).
  const tides = () => {
    const diskTide = [0, 0, 0];
    const diskTideAngle = [0, 0, 0];
    for (let i = 0; i < 3; i++) {
      let strongest = 0;
      for (let j = 0; j < 3; j++) {
        if (j === i) continue;
        const d = [p[j][0] - p[i][0], p[j][1] - p[i][1], p[j][2] - p[i][2]];
        const distance = Math.hypot(...d);
        const radius = (diskOuter[i] * LENSING_MASSES[i]) / SCENE_SCALE;
        const tide = TIDE_GAIN * (MASSES[j] / MASSES[i]) * (radius / distance) ** 3;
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

  // The gas as density grids for the shader (reused between frames).
  const fine = new Float32Array(GAS_GRID[0] * GAS_GRID[1] * GAS_GRID[2]);
  const fineBytes = new Uint8Array(fine.length);
  let lastBox = [Infinity, Infinity, Infinity, -1, -1, -1];
  const coarseDims = GAS_GRID.map((x) => x / COARSE_FACTOR);
  const coarseBytes = new Uint8Array(coarseDims[0] * coarseDims[1] * coarseDims[2]);
  const coarseScratch = new Uint8Array(coarseDims[0] * coarseDims[1] * coarseDims[2]);

  return {
    // Walls at the frame's edge as seen at the centre's depth (0.2 inside it): the wall force starts
    // WALL_MARGIN further in, so a hole reaches the corners, and one nearer the camera, which looks
    // bigger and farther out, now and then pokes a little past the edge before it turns.
    // Distance in scene units.
    fitFrame(aspect, cameraDistance, fovScale) {
      const halfHeight = (0.5 * fovScale * cameraDistance) / SCENE_SCALE;
      wall[0] = halfHeight * Math.max(aspect, 0.3) - 0.2;
      wall[1] = halfHeight - 0.2;
      // Gas is seen a little beyond the walls (it is not held in by them).
      gridHalf[0] = wall[0] + 1.2;
      gridHalf[1] = wall[1] + 1.2;
      gridHalf[2] = wall[2] + 1.2;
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
        updateGas(dt);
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
    // For the shader. Disks: outer radius in each hole's radii, and brightness (more gas, and gas
    // arriving, make a disk brighter), and tidal arms. Gas: density grids over the box [-half, half]
    // (scene units), each particle drawn as a short streak weighted by its local density, and the coarse
    // grid marking cells with gas nearby.
    gasState() {
      // Only the box of cells touched this frame or the last is cleared and converted.
      const box = [Infinity, Infinity, Infinity, -1, -1, -1];
      coarseBytes.fill(0);
      const [nx, ny, nz] = GAS_GRID;
      const [cx, cy, cz] = coarseDims;
      const cellSize = Math.min(...gridHalf.map((h, k) => (h * 2) / GAS_GRID[k]));
      // One point of a streak, shared among the 8 cells around it (the shader reads it back the same way);
      // the coarse cell and its neighbours are marked, so a ray slows down before it reaches the gas.
      const splat = (px, py, pz, w) => {
        const fx = ((px / gridHalf[0]) * 0.5 + 0.5) * nx - 0.5;
        const fy = ((py / gridHalf[1]) * 0.5 + 0.5) * ny - 0.5;
        const fz = ((pz / gridHalf[2]) * 0.5 + 0.5) * nz - 0.5;
        if (fx < 0 || fy < 0 || fz < 0 || fx > nx - 2 || fy > ny - 2 || fz > nz - 2) return;
        const x0 = Math.floor(fx), y0 = Math.floor(fy), z0 = Math.floor(fz);
        if (x0 < box[0]) box[0] = x0;
        if (y0 < box[1]) box[1] = y0;
        if (z0 < box[2]) box[2] = z0;
        if (x0 + 1 > box[3]) box[3] = x0 + 1;
        if (y0 + 1 > box[4]) box[4] = y0 + 1;
        if (z0 + 1 > box[5]) box[5] = z0 + 1;
        const tx = fx - x0, ty = fy - y0, tz = fz - z0;
        for (let dz = 0; dz <= 1; dz++) {
          const wz = dz ? tz : 1 - tz;
          for (let dy = 0; dy <= 1; dy++) {
            const ww = w * wz * (dy ? ty : 1 - ty);
            const row = ((z0 + dz) * ny + y0 + dy) * nx + x0;
            fine[row] += ww * (1 - tx);
            fine[row + 1] += ww * tx;
          }
        }
        const qx = Math.floor(Math.round(fx) / COARSE_FACTOR), qy = Math.floor(Math.round(fy) / COARSE_FACTOR), qz = Math.floor(Math.round(fz) / COARSE_FACTOR);
        coarseBytes[(qz * cy + qy) * cx + qx] = 255;
      };
      for (let n = 0; n < particles.count; n++) {
        const o = n * 3;
        let tx = particles.velocity[o] * GAS_TRAIL_TIME, ty = particles.velocity[o + 1] * GAS_TRAIL_TIME, tz = particles.velocity[o + 2] * GAS_TRAIL_TIME;
        const length = Math.hypot(tx, ty, tz);
        if (length > MAX_GAS_TRAIL) {
          const k = MAX_GAS_TRAIL / length;
          tx *= k; ty *= k; tz *= k;
        }
        const points = Math.min(Math.max(Math.ceil(Math.min(length, MAX_GAS_TRAIL) / cellSize) + 1, 1), 16);
        // Gas glows roughly as density squared: thin streams stand out, scattered gas is faint.
        const glow = Math.min(Math.max((density[n] - 1) / 4, 0.1), 1.5);
        const weight = (particles.life[n] * particles.life[n] * glow) / points;
        for (let k = 0; k < points; k++) {
          const along = points === 1 ? 0 : k / (points - 1);
          // Thinner toward the tail, so the streak tapers.
          splat(particles.position[o] - tx * along, particles.position[o + 1] - ty * along, particles.position[o + 2] - tz * along, weight * (1.5 - along));
        }
      }
      // Stored as the square root of density / GAS_GRID_RANGE (the shader squares it back), so dense
      // streams do not clip to flat, blocky cells.
      const gain = (GAS_GRID_GAIN * GAS_PER_PARTICLE) / GAS_GRID_RANGE;
      const x0 = Math.min(box[0], lastBox[0]), y0 = Math.min(box[1], lastBox[1]), z0 = Math.min(box[2], lastBox[2]);
      const x1 = Math.max(box[3], lastBox[3]), y1 = Math.max(box[4], lastBox[4]), z1 = Math.max(box[5], lastBox[5]);
      for (let z = z0; z <= z1; z++) {
        for (let y = y0; y <= y1; y++) {
          const row = (z * ny + y) * nx;
          for (let k = row + x0; k <= row + x1; k++) {
            fineBytes[k] = Math.round(Math.sqrt(Math.min(fine[k] * gain, 1)) * 255);
            fine[k] = 0;
          }
        }
      }
      lastBox = box;
      // Grow the marked coarse cells by one in every direction (one axis at a time).
      for (const [step, size] of [[1, cx], [cx, cy], [cx * cy, cz]]) {
        coarseScratch.set(coarseBytes);
        for (let k = 0; k < coarseBytes.length; k++) {
          if (coarseScratch[k] === 0) continue;
          const at = Math.floor(k / step) % size;
          if (at > 0) coarseBytes[k - step] = 255;
          if (at < size - 1) coarseBytes[k + step] = 255;
        }
      }
      return {
        diskOuter: [...diskOuter],
        diskGain: [0, 1, 2].map((i) => Math.min(Math.max(Math.sqrt(gas[i]) * (1 + 1.5 * Math.min(inflow[i], 1)), 0.25), 2.2)),
        ...tides(),
        gridHalf: gridHalf.map((x) => x * SCENE_SCALE),
        fine: fineBytes,
        coarse: coarseBytes,
        particleCount: particles.count,
        gas: [...gas],
        stats: { ...stats },
      };
    },
  };
}
