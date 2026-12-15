// Gas torn off the accretion disks in three-body mode, as many small test particles.
//
// Each disk's outer rim holds particles on circular orbits round its hole (in the disk's plane, at
// RIM_INNER..RIM_OUTER of the disk's radius); gas it loses is restocked slowly (RIM_RECOVER), and the disk
// is drawn thinner and smaller meanwhile (fullness). From then on a particle only feels the three holes'
// gravity, so where nothing disturbs it it simply goes round inside the disk (where the shader already
// draws the disk, so it stays hidden). A hole passing close pulls the rim out: tidal tails flung outward on
// the far side and a stream falling toward the other hole through the point between them, as in real
// galaxy and disk encounters. A merger flings gas too: the remnant suddenly loses a few percent of its
// mass and recoils, so its rim's orbits come loose, and the swallowed hole's rim is left behind.
// A particle shows once it is outside every disk (VISIBLE_FROM of the nearest hole's disk radius), is
// swallowed when it falls deep into a disk (SWALLOW_INSIDE), and fades out after LIFETIME. The walls that
// turn the holes back do not hold gas: it passes through them and is gone (fading over WALL_FADE inside).
//
// Unlike the earlier attempt (an SPH fluid splatted into a coarse density grid, whose cells showed as
// blobs), the particles are not fluid and not gridded: each is drawn as a dot a pixel or two across, and
// streams look smooth because there are many of them. Gas is not lensed.

import { quatRotate, SCENE_SCALE, DISK_OUTER_RADII, SOFTENING as HOLE_SOFTENING } from './three-body.js';

export const MAX_GAS_PARTICLES = 16000;
// Particles kept on each disk's rim.
const RIM_PARTICLES = 4500;
// New rim particles per disk per time unit, at most (so a rim stocks up over about a second on screen).
// A new hole arrives with its rim full. Gas a disk loses comes back over RIM_RECOVER time units (about 20 s
// on screen): fed from further out, as a real disk's outer parts are restocked by infall. Meanwhile the
// disk is drawn thinner and smaller (fullness), as one stripped by a tide or blown out by a merger is.
const RIM_RECOVER = 4;
const RIM_INNER = 0.8;
const RIM_OUTER = 0.95;
// A little thickness and random motion, so streams are not perfect sheets.
const RIM_THICKNESS = 0.04;
const RIM_JITTER = 0.006;
const VISIBLE_FROM = 1.08;
// Torn gas brightens from VISIBLE_FROM to FULL_FROM of the disk radius: gas just outside a rim (still on a
// near-circular orbit, really the disk's own outskirts) stays faint, like the disk's dim outer edge, so no
// bright ring stands apart from the disk.
const FULL_FROM = 1.6;
const SWALLOW_INSIDE = 0.55;
// Time units (0.2 a second in the web app): a particle lives about 40 s on screen (longer, and torn gas
// fills the particle budget, so the disks could never restock).
const LIFETIME = 8;
// Gravity is softened a little near a hole (simulation units).
const SOFTENING = 0.02;
// Longest integration step (time units).
const MAX_STEP = 0.005;
// The holes are also pushed by forces that are not gravity (the speed limit, a drag by the pointer). Gas
// near a hole gets the same push, in full within CARRY_RADIUS of the hole's disk radius, fading out beyond.
const CARRY_RADIUS = 1.6;
// A hole bouncing off a wall turns at once; its disk turns with it (a disk is bound to its hole, and the
// wall stands for whatever turns the hole): the same change of velocity, in full out to BOUNCE_FULL of the
// disk radius and fading out by CARRY_RADIUS, so the disk is not torn off at every bounce.
const BOUNCE_FULL = 1.15;
// Gas fades out over this distance (simulation units) before the frame's walls, and is gone past them.
const WALL_FADE = 0.4;
// Gravity between the holes is softened (three-body.js SOFTENING). Gas well away from a hole feels that
// hole's pull softened the same way, so a disk and its hole fall together through the others' field (only
// the real tide, the field's difference across the disk, pulls gas off); within a disk radius of a hole
// its pull is the full, unsoftened one. Without this the gas fell faster than its own hole at a close pass
// and was stripped at every one.
const FIELD_BLEND = 2;
const LENSING_PER_MASS = 0.43;

// Each hole's disk radius in simulation units.
const diskRadius = (mass, size = 1) => (DISK_OUTER_RADII * LENSING_PER_MASS * mass * size) / SCENE_SCALE;
// A hole's Schwarzschild radius (its shadow's scale) in simulation units.
const schwarzschildOf = (mass, size = 1) => (LENSING_PER_MASS * mass * size) / SCENE_SCALE;

export function createGas(random = Math.random) {
  const position = new Float32Array(MAX_GAS_PARTICLES * 3);
  const velocity = new Float32Array(MAX_GAS_PARTICLES * 3);
  const acceleration = new Float32Array(MAX_GAS_PARTICLES * 3);
  const age = new Float32Array(MAX_GAS_PARTICLES);
  // Each hole's velocity last frame (to find its non-gravitational push).
  let lastVelocity = null;
  // Which hole's rim it came from (-1: that hole is gone), and whether it has been out of the disks yet.
  const origin = new Int8Array(MAX_GAS_PARTICLES);
  const seen = new Uint8Array(MAX_GAS_PARTICLES);
  let count = 0;
  const onRim = [0, 0, 0];
  const lastBorn = [null, null, null];
  // Each hole's bounces so far (three-body.js gasSources), to find the new ones.
  const lastBounced = [null, null, null];
  // Each disk's drawn size last time (three-body.js setSizeScale), to scale its gas with it.
  const lastSize = [null, null, null];
  // Rim particles each hole is due (fresh holes get a full rim at once).
  const stocked = [false, false, false];
  // Each disk's orientation last time, to turn its gas with it.
  const lastOrientation = [null, null, null];
  // For drawing: x, y, z in scene units and brightness, per particle.
  const drawData = new Float32Array(MAX_GAS_PARTICLES * 4);

  const remove = (n) => {
    const last = --count;
    if (origin[n] >= 0 && !seen[n]) onRim[origin[n]]--;
    if (n !== last) {
      for (let k = 0; k < 3; k++) {
        position[n * 3 + k] = position[last * 3 + k];
        velocity[n * 3 + k] = velocity[last * 3 + k];
        acceleration[n * 3 + k] = acceleration[last * 3 + k];
      }
      age[n] = age[last];
      origin[n] = origin[last];
      seen[n] = seen[last];
    }
  };

  // Particles seeded this frame, whose acceleration is not known yet.
  const fresh = [];
  const seed = (i, source, howMany) => {
    const radius = diskRadius(source.mass, source.size);
    for (let s = 0; s < howMany && count < MAX_GAS_PARTICLES; s++) {
      const angle = random() * Math.PI * 2;
      const r = radius * (RIM_INNER + (RIM_OUTER - RIM_INNER) * Math.sqrt(random()));
      const height = (random() - 0.5) * 2 * RIM_THICKNESS * radius;
      // Disk frame: plane x-z, spin axis +y; the shader's disk turns one way, so does the gas.
      const local = [Math.cos(angle) * r, height, Math.sin(angle) * r];
      // The Paczynski-Wiita orbital speed sqrt(m r) / (r - rs) (see accelerate), as the shader turns the disk.
      const rs = schwarzschildOf(source.mass, source.size);
      const speed = Math.sqrt(source.mass * r) / (r - rs);
      const localVelocity = [-Math.sin(angle) * speed, 0, Math.cos(angle) * speed];
      const offset = quatRotate(source.orientation, local);
      const orbit = quatRotate(source.orientation, localVelocity);
      const n = count++;
      for (let k = 0; k < 3; k++) {
        position[n * 3 + k] = source.position[k] + offset[k];
        velocity[n * 3 + k] = source.velocity[k] + orbit[k] + (random() - 0.5) * 2 * RIM_JITTER * speed;
        acceleration[n * 3 + k] = 0;
      }
      fresh.push(n);
      age[n] = 0;
      origin[n] = i;
      seen[n] = 0;
      onRim[i]++;
    }
  };

  return {
    get count() {
      return count;
    },
    // Moves the gas on by `duration` time units under the holes in `sources` (three-body.js gasSources);
    // `wallGap(x, y, z)` is how far a point is inside the frame's box (three-body.js wallGap).
    advance(duration, sources, wallGap = () => Infinity) {
      if (!(duration > 0)) return;
      // A new hole in a slot: the old rim's gas is on its own now.
      sources.forEach((source, i) => {
        if (lastBorn[i] !== null && lastBorn[i] !== source.born) {
          for (let n = 0; n < count; n++) if (origin[n] === i) origin[n] = -1;
          onRim[i] = 0;
          lastOrientation[i] = null;
          stocked[i] = false;
          lastBounced[i] = null;
        }
        lastBorn[i] = source.born;
      });
      // Each hole's new bounces: its disk's gas turns with it.
      const bounces = sources.map((source, i) => {
        const total = source.bounced || [0, 0, 0];
        const before = lastBounced[i];
        lastBounced[i] = [...total];
        if (!before || !source.mass) return [0, 0, 0];
        return [0, 1, 2].map((k) => total[k] - before[k]);
      });
      sources.forEach((source, i) => {
        const dv = bounces[i];
        if (!dv[0] && !dv[1] && !dv[2]) return;
        const radius = diskRadius(source.mass, source.size);
        for (let n = 0; n < count; n++) {
          const o = n * 3;
          let weight = 1;
          if (seen[n] || origin[n] !== i) {
            const d = Math.hypot(position[o] - source.position[0], position[o + 1] - source.position[1], position[o + 2] - source.position[2]) / radius;
            const t = Math.min(1, Math.max(0, (d - BOUNCE_FULL) / (CARRY_RADIUS - BOUNCE_FULL)));
            weight = 1 - t * t * (3 - 2 * t);
          }
          if (weight <= 0) continue;
          for (let k = 0; k < 3; k++) velocity[o + k] += dv[k] * weight;
        }
      });
      // The view drew the holes at another size (fixed view: half): the gas round each scales with its disk,
      // its orbits kept circular (speed as 1 / sqrt(size)).
      sources.forEach((source, i) => {
        const before = lastSize[i];
        lastSize[i] = source.size;
        if (before === null || before === source.size || !source.mass) return;
        const ratio = source.size / before;
        const reach2 = (CARRY_RADIUS * diskRadius(source.mass, before)) ** 2;
        const spin = 1 / Math.sqrt(ratio);
        for (let n = 0; n < count; n++) {
          const o = n * 3;
          let d2 = 0;
          for (let k = 0; k < 3; k++) d2 += (position[o + k] - source.position[k]) ** 2;
          if (d2 > reach2 && origin[n] !== i) continue;
          for (let k = 0; k < 3; k++) {
            position[o + k] = source.position[k] + (position[o + k] - source.position[k]) * ratio;
            velocity[o + k] = source.velocity[k] + (velocity[o + k] - source.velocity[k]) * spin;
          }
        }
      });
      const span = Math.min(duration, 0.5);
      // A disk precesses as a whole (pressure and viscosity tie its rings together), and a merged hole's
      // disk lines up with the pair's orbit at once: the gas round it, within the carry radius and fading
      // out there, turns with it about the hole, so torn gas does not keep circling in the old plane.
      sources.forEach((source, i) => {
        const before = lastOrientation[i];
        if (!before || !source.mass) {
          lastOrientation[i] = [...source.orientation];
          return;
        }
        const q = source.orientation;
        // turn = q * conjugate(before)
        const c = [-before[0], -before[1], -before[2], before[3]];
        const turn = [
          q[3] * c[0] + q[0] * c[3] + q[1] * c[2] - q[2] * c[1],
          q[3] * c[1] - q[0] * c[2] + q[1] * c[3] + q[2] * c[0],
          q[3] * c[2] + q[0] * c[1] - q[1] * c[0] + q[2] * c[3],
          q[3] * c[3] - q[0] * c[0] - q[1] * c[1] - q[2] * c[2],
        ];
        const sinHalf = Math.hypot(turn[0], turn[1], turn[2]);
        const angle = 2 * Math.atan2(sinHalf, Math.abs(turn[3])) * Math.sign(turn[3] || 1);
        // Precession turns a disk a little each frame: the gas is turned once that adds up to 0.2 degrees.
        if (Math.abs(angle) < 0.0035) return;
        lastOrientation[i] = [...source.orientation];
        const axis = [turn[0] / sinHalf, turn[1] / sinHalf, turn[2] / sinHalf];
        const reach2 = (CARRY_RADIUS * diskRadius(source.mass, source.size)) ** 2;
        const center = source.position;
        const [kx, ky, kz] = axis;
        const [cx, cy, cz] = center;
        const [ux, uy, uz] = source.velocity;
        // Turns (x, y, z) by theta about the axis (Rodrigues), into turned.
        const turned = [0, 0, 0];
        const rotate = (x, y, z, cos, sin) => {
          const along = (kx * x + ky * y + kz * z) * (1 - cos);
          turned[0] = x * cos + (ky * z - kz * y) * sin + kx * along;
          turned[1] = y * cos + (kz * x - kx * z) * sin + ky * along;
          turned[2] = z * cos + (kx * y - ky * x) * sin + kz * along;
        };
        for (let n = 0; n < count; n++) {
          const o = n * 3;
          const dx = position[o] - cx, dy = position[o + 1] - cy, dz = position[o + 2] - cz;
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 > 4 * reach2) continue;
          const theta = angle * Math.exp(-d2 / reach2);
          const cos = Math.cos(theta), sin = Math.sin(theta);
          rotate(dx, dy, dz, cos, sin);
          position[o] = cx + turned[0]; position[o + 1] = cy + turned[1]; position[o + 2] = cz + turned[2];
          rotate(velocity[o] - ux, velocity[o + 1] - uy, velocity[o + 2] - uz, cos, sin);
          velocity[o] = ux + turned[0]; velocity[o + 1] = uy + turned[1]; velocity[o + 2] = uz + turned[2];
        }
      });
      sources.forEach((source, i) => {
        if (!source.mass) return;
        const rate = stocked[i] ? Math.ceil((RIM_PARTICLES / RIM_RECOVER) * span) : RIM_PARTICLES;
        const missing = Math.min(RIM_PARTICLES - onRim[i], rate);
        if (missing > 0) seed(i, source, missing);
        stocked[i] = true;
      });
      const steps = Math.max(1, Math.ceil(span / MAX_STEP));
      const dt = span / steps;
      const holes = sources.map((s) => [s.position[0], s.position[1], s.position[2], s.mass]);
      const radii = sources.map((s) => diskRadius(s.mass, s.size));
      // Each hole's push other than gravity: its change of velocity, less the other holes' pull.
      const push = sources.map((source, h) => {
        if (!lastVelocity) return [0, 0, 0];
        // (Bounces are carried above.)
        const a = [0, 1, 2].map((k) => (source.velocity[k] - lastVelocity[h][k] - bounces[h][k]) / span);
        sources.forEach((other, g) => {
          if (g === h) return;
          const d = [0, 1, 2].map((k) => other.position[k] - source.position[k]);
          const r2 = d[0] * d[0] + d[1] * d[1] + d[2] * d[2] + HOLE_SOFTENING * HOLE_SOFTENING;
          for (let k = 0; k < 3; k++) a[k] -= (other.mass * d[k]) / (r2 * Math.sqrt(r2));
        });
        // A merger or a new hole changes the velocity at once; that is not a push.
        return Math.hypot(...a) > 200 ? [0, 0, 0] : a;
      });
      lastVelocity = sources.map((source) => [...source.velocity]);
      const soft2 = SOFTENING * SOFTENING;
      const holeSoft2 = HOLE_SOFTENING * HOLE_SOFTENING;
      const rs = sources.map((s) => schwarzschildOf(s.mass, s.size));
      const carry2 = radii.map((r) => (CARRY_RADIUS * r) ** 2);
      const radii2 = radii.map((r) => r * r);
      // `home`: the hole the particle came from; its own hole's pull is never softened.
      const accelerate = (x, y, z, home, out) => {
        let ax = 0, ay = 0, az = 0;
        for (let h = 0; h < 3; h++) {
          const dx = holes[h][0] - x, dy = holes[h][1] - y, dz = holes[h][2] - z;
          const d2 = dx * dx + dy * dy + dz * dz;
          // Paczynski-Wiita gravity, m / (r - rs)^2: Newton's far out, stronger close in, as a real hole's
          // (it gives the right innermost stable orbit, 3 rs). Softened a little, and held finite inside 1.2 rs.
          // Away from the hole, softened as the holes' own pull is (FIELD_BLEND).
          const away = h === home ? 0 : Math.min(Math.max((d2 / radii2[h] - 1) / (FIELD_BLEND * FIELD_BLEND - 1), 0), 1);
          const r = Math.sqrt(d2 + soft2 + holeSoft2 * away);
          const gap = Math.max(r - rs[h], 0.2 * rs[h] + 1e-4);
          const f = holes[h][3] / (gap * gap * r);
          ax += dx * f; ay += dy * f; az += dz * f;
          const carry = Math.exp(-d2 / carry2[h]);
          ax += push[h][0] * carry; ay += push[h][1] * carry; az += push[h][2] * carry;
        }
        out[0] = ax; out[1] = ay; out[2] = az;
      };
      const a = [0, 0, 0];
      for (const n of fresh) {
        if (n >= count) continue;
        accelerate(position[n * 3], position[n * 3 + 1], position[n * 3 + 2], origin[n], a);
        acceleration[n * 3] = a[0]; acceleration[n * 3 + 1] = a[1]; acceleration[n * 3 + 2] = a[2];
      }
      fresh.length = 0;
      for (let n = 0; n < count; n++) {
        const o = n * 3;
        let x = position[o], y = position[o + 1], z = position[o + 2];
        let vx = velocity[o], vy = velocity[o + 1], vz = velocity[o + 2];
        let ax = acceleration[o], ay = acceleration[o + 1], az = acceleration[o + 2];
        const home = origin[n];
        // Leapfrog (kick-drift-kick), one force evaluation a step, the holes held where they are.
        for (let step = 0; step < steps; step++) {
          vx += ax * dt * 0.5; vy += ay * dt * 0.5; vz += az * dt * 0.5;
          x += vx * dt; y += vy * dt; z += vz * dt;
          accelerate(x, y, z, home, a);
          ax = a[0]; ay = a[1]; az = a[2];
          vx += ax * dt * 0.5; vy += ay * dt * 0.5; vz += az * dt * 0.5;
        }
        position[o] = x; position[o + 1] = y; position[o + 2] = z;
        velocity[o] = vx; velocity[o + 1] = vy; velocity[o + 2] = vz;
        acceleration[o] = ax; acceleration[o + 1] = ay; acceleration[o + 2] = az;
        age[n] += span;
      }
      // Swallow, reveal, expire.
      let n = 0;
      while (n < count) {
        const o = n * 3;
        let nearest = Infinity;
        let swallowed = false;
        for (let h = 0; h < 3; h++) {
          const d = Math.hypot(position[o] - holes[h][0], position[o + 1] - holes[h][1], position[o + 2] - holes[h][2]) / radii[h];
          nearest = Math.min(nearest, d);
          // Deep in a disk; a rim particle still at home stays.
          if (d < SWALLOW_INSIDE && (seen[n] || h !== origin[n])) swallowed = true;
        }
        if (!seen[n] && nearest > VISIBLE_FROM) {
          seen[n] = 1;
          age[n] = 0;
          if (origin[n] >= 0) onRim[origin[n]]--;
        }
        const far = wallGap(position[o], position[o + 1], position[o + 2]) < 0;
        if (swallowed || far || age[n] > LIFETIME) {
          remove(n);
          continue;
        }
        n++;
      }
    },
    // How full each hole's disk is, 0 to 1: the share of its rim still at home (1 with no gas running).
    fullness() {
      return [0, 1, 2].map((i) => (stocked[i] ? Math.min(1, onRim[i] / RIM_PARTICLES) : 1));
    },
    // The particles to draw: scene-unit positions and brightness (0 for gas still inside a disk).
    drawList(sources, wallGap = () => Infinity) {
      const radii = sources.map((s) => diskRadius(s.mass, s.size));
      let out = 0;
      for (let n = 0; n < count; n++) {
        if (!seen[n]) continue;
        const o = n * 3;
        let nearest = Infinity;
        for (let h = 0; h < 3; h++) {
          const s = sources[h].position;
          nearest = Math.min(nearest, Math.hypot(position[o] - s[0], position[o + 1] - s[1], position[o + 2] - s[2]) / radii[h]);
        }
        // Fades in leaving the disk, out near the end of its life and as it falls back into a disk.
        const fadeIn = Math.min(1, age[n] / 0.15);
        const fadeOut = Math.min(1, (LIFETIME - age[n]) / (LIFETIME * 0.4));
        const beyond = (nearest - VISIBLE_FROM) / (FULL_FROM - VISIBLE_FROM);
        const edge = nearest >= VISIBLE_FROM
          ? 0.15 + 0.85 * Math.min(1, Math.max(0, beyond)) ** 2
          : 0.15 * Math.min(1, Math.max(0, (nearest - SWALLOW_INSIDE) / (VISIBLE_FROM - SWALLOW_INSIDE)));
        const wallFade = Math.min(1, Math.max(0, wallGap(position[o], position[o + 1], position[o + 2]) / WALL_FADE));
        const brightness = fadeIn * fadeOut * edge * wallFade;
        if (brightness <= 0.01) continue;
        drawData[out * 4] = position[o] * SCENE_SCALE;
        drawData[out * 4 + 1] = position[o + 1] * SCENE_SCALE;
        drawData[out * 4 + 2] = position[o + 2] * SCENE_SCALE;
        drawData[out * 4 + 3] = brightness;
        out++;
      }
      return { data: drawData, count: out };
    },
  };
}
