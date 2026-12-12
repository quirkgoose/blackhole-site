// The three holes' gravity at the middle of the frame, as a slow deep-sea drone (GravitySound.swift in the
// macOS app does the same with the same numbers).
//
// Like LIGO's GW150914 "chirp" (whose 35-250 Hz wave is played shifted up to be heard) and NASA's Perseus
// sonification (pressure waves raised 57 octaves), the pitch comes from the gravitational wave itself,
// moved into hearing range:
// - pitch: the wave's frequency (twice the closest pair's orbit; about 0.02-0.3 Hz as the simulation runs)
//   raised 12 octaves, then squeezed toward 300 Hz so it sings between about 140 and 800 Hz, where
//   humpback song moves. A close pass whips the pair round faster, so the call sweeps up as in a chirp,
//   and down as they part;
// - loudness: the wave's strain at the listener (both polarisations, the + one weighted so the voice
//   swells and fades with the wave's own slow beat);
// - brightness and the sea-floor rumble: the Newtonian pull at the listening point, so a hole sweeping
//   past the middle of the frame opens the filter and lifts the rumble.
// - a merger: the last moments of a binary sweep up in pitch (the chirp), then the new hole rings down
//   like a struck bell at a pitch set by its mass (a hole's ringdown frequency goes as 1 / mass, so a
//   heavy remnant rings low), as loud as the mass the waves carried off.
// Long glides, a slow wobble, a dark echo and a long reverb make it sound underwater.

// Raises the wave's frequency by this much (12 octaves).
const OCTAVE_SHIFT = 4096;
// Pitch = CENTER_HZ * (shifted frequency / CENTER_HZ)^PITCH_SQUEEZE, kept within [MIN_HZ, MAX_HZ].
const CENTER_HZ = 300;
const PITCH_SQUEEZE = 0.7;
const MIN_HZ = 140;
const MAX_HZ = 900;
// Strain to loudness: log1p(strain / STRAIN_KNEE) / log1p(STRAIN_FULL / STRAIN_KNEE), up to 1.
const STRAIN_KNEE = 0.5;
const STRAIN_FULL = 6;
// Pull to brightness: (pull - PULL_LOW) / (PULL_HIGH - PULL_LOW), within [0, 1].
const PULL_LOW = 0.25;
const PULL_HIGH = 1.6;

// Merger call: the chirp climbs CHIRP_RISE times above the current pitch over CHIRP_SECONDS, then settles
// on the ring-down pitch RING_HZ * (RING_MASS / remnant mass)^PITCH_SQUEEZE (within MIN_HZ..MAX_HZ) and
// fades over RING_SECONDS. Loudness RING_PER_RADIATED per unit of mass radiated, up to 1.
const CHIRP_RISE = 1.8;
const CHIRP_SECONDS = 0.45;
const RING_HZ = 420;
const RING_MASS = 1.5;
const RING_SECONDS = 1.6;
const RING_PER_RADIATED = 9;

// The merger call's pitches for a remnant of `mass` (see CHIRP_RISE).
export function mergerCall(mass, pitch) {
  const ring = Math.min(MAX_HZ, Math.max(MIN_HZ, RING_HZ * (RING_MASS / Math.max(mass, 0.1)) ** PITCH_SQUEEZE));
  return { from: pitch, peak: Math.max(pitch, ring) * CHIRP_RISE, ring };
}

export const soundMapping = { OCTAVE_SHIFT, CENTER_HZ, PITCH_SQUEEZE, MIN_HZ, MAX_HZ, STRAIN_KNEE, STRAIN_FULL, PULL_LOW, PULL_HIGH };

// What to play for one gravitySignal(), `timeScale` being simulation time units per real second.
export function soundTargets(signal, timeScale) {
  const shifted = Math.max(signal.gwFrequency * timeScale * OCTAVE_SHIFT, 1);
  const pitch = Math.min(MAX_HZ, Math.max(MIN_HZ, CENTER_HZ * (shifted / CENTER_HZ) ** PITCH_SQUEEZE));
  const loudness = (strain) => Math.min(1, Math.log1p(Math.abs(strain) / STRAIN_KNEE) / Math.log1p(STRAIN_FULL / STRAIN_KNEE));
  const voice = 0.65 * loudness(signal.strainPlus) + 0.35 * loudness(Math.hypot(signal.strainPlus, signal.strainCross));
  const brightness = Math.min(1, Math.max(0, (signal.pull - PULL_LOW) / (PULL_HIGH - PULL_LOW)));
  return { pitch, voice, brightness };
}

export function createGravitySound() {
  let ctx = null;
  let nodes = null;
  let wanted = false;
  // The last merger heard (its count) and the pitch the voice is gliding to.
  let heardMergers = null;
  let pitchNow = CENTER_HZ;

  // One merger call (see CHIRP_RISE): a sine and its octave through the echo and reverb.
  function mergerCry(mass, radiated) {
    const now = ctx.currentTime;
    const call = mergerCall(mass, pitchNow);
    const level = Math.min(1, RING_PER_RADIATED * radiated) * 0.5;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(level, now + CHIRP_SECONDS * 0.8);
    gain.gain.setTargetAtTime(0.0001, now + CHIRP_SECONDS, RING_SECONDS / 3);
    gain.connect(nodes.bus);
    gain.connect(nodes.echo);
    for (const [ratio, amount] of [[1, 1], [2, 0.25]]) {
      const osc = ctx.createOscillator();
      osc.frequency.setValueAtTime(call.from * ratio, now);
      osc.frequency.exponentialRampToValueAtTime(call.peak * ratio, now + CHIRP_SECONDS);
      osc.frequency.exponentialRampToValueAtTime(call.ring * ratio, now + CHIRP_SECONDS + 0.35);
      osc.frequency.exponentialRampToValueAtTime(call.ring * ratio * 0.94, now + CHIRP_SECONDS + RING_SECONDS * 2);
      const partial = ctx.createGain();
      partial.gain.value = amount;
      osc.connect(partial).connect(gain);
      osc.start(now);
      osc.stop(now + CHIRP_SECONDS + RING_SECONDS * 3);
    }
  }

  function build() {
    ctx = new AudioContext({ latencyHint: 'playback' });
    const now = ctx.currentTime;
    const master = ctx.createGain();
    master.gain.value = 0;
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -14;
    limiter.ratio.value = 4;
    master.connect(limiter).connect(ctx.destination);

    const reverb = ctx.createConvolver();
    reverb.buffer = seaImpulse(ctx, 7.5);
    const wet = ctx.createGain();
    wet.gain.value = 0.9;
    reverb.connect(wet).connect(master);
    const dry = ctx.createGain();
    dry.gain.value = 0.32;
    dry.connect(master);
    const bus = ctx.createGain();
    bus.connect(dry);
    bus.connect(reverb);

    // A dark echo, as off a far-away sea floor.
    const echo = ctx.createDelay(2);
    echo.delayTime.value = 1.1;
    const echoTone = ctx.createBiquadFilter();
    echoTone.type = 'lowpass';
    echoTone.frequency.value = 1400;
    const echoFeedback = ctx.createGain();
    echoFeedback.gain.value = 0.38;
    echo.connect(echoTone).connect(echoFeedback).connect(echo);
    echoTone.connect(reverb);

    // The voice: a sine with a slightly detuned triangle (a slow beat), an octave, a fifth and a soft
    // sub-octave.
    const voice = ctx.createGain();
    voice.gain.value = 0;
    const partials = [
      { type: 'sine', ratio: 1, gain: 0.5 },
      { type: 'triangle', ratio: 1.004, gain: 0.22 },
      { type: 'sine', ratio: 2, gain: 0.1 },
      { type: 'sine', ratio: 1.5, gain: 0.07 },
      { type: 'sine', ratio: 0.5, gain: 0.16 },
    ].map((p) => {
      const osc = ctx.createOscillator();
      osc.type = p.type;
      osc.frequency.value = CENTER_HZ * p.ratio;
      const gain = ctx.createGain();
      gain.gain.value = p.gain;
      osc.connect(gain).connect(voice);
      osc.start(now);
      return { osc, ratio: p.ratio };
    });
    // Wobble: a slow drift and a faint fast vibrato, in cents.
    for (const [rate, depth] of [[0.13, 22], [4.7, 6]]) {
      const lfo = ctx.createOscillator();
      lfo.frequency.value = rate;
      const amount = ctx.createGain();
      amount.gain.value = depth;
      lfo.connect(amount);
      for (const p of partials) amount.connect(p.osc.detune);
      lfo.start(now);
    }
    // A singing formant (bandpass) over a muffled body (lowpass), both following the pitch.
    const formant = ctx.createBiquadFilter();
    formant.type = 'bandpass';
    formant.Q.value = 4;
    const body = ctx.createBiquadFilter();
    body.type = 'lowpass';
    body.Q.value = 0.8;
    const formantGain = ctx.createGain();
    formantGain.gain.value = 0.7;
    voice.connect(formant).connect(formantGain).connect(bus);
    voice.connect(body).connect(bus);
    formantGain.connect(echo);

    // Sea-floor rumble: looping brown noise, low-passed.
    const noise = ctx.createBufferSource();
    noise.buffer = brownNoise(ctx, 6);
    noise.loop = true;
    const rumbleTone = ctx.createBiquadFilter();
    rumbleTone.type = 'lowpass';
    rumbleTone.frequency.value = 160;
    const rumble = ctx.createGain();
    rumble.gain.value = 0.12;
    noise.connect(rumbleTone).connect(rumble).connect(bus);
    noise.start(now);

    nodes = { master, voice, partials, formant, body, rumbleTone, rumble, bus, echo };
  }

  return {
    get playing() {
      return wanted;
    },
    // Needs a user gesture the first time (browsers keep audio off until one).
    async start() {
      wanted = true;
      if (!ctx) build();
      await ctx.resume();
      nodes.master.gain.setTargetAtTime(0.55, ctx.currentTime, 1.2);
    },
    stop() {
      wanted = false;
      if (!ctx) return;
      nodes.master.gain.setTargetAtTime(0, ctx.currentTime, 0.4);
      setTimeout(() => {
        if (!wanted) ctx.suspend();
      }, 2500);
    },
    // Each frame: the simulation's gravitySignal() and its time units per real second, or null when there
    // are no moving holes (only the rumble then).
    update(signal, timeScale) {
      if (!ctx || !wanted) return;
      const now = ctx.currentTime;
      if (!signal) {
        nodes.voice.gain.setTargetAtTime(0, now, 1.5);
        nodes.rumble.gain.setTargetAtTime(0.08, now, 1.5);
        return;
      }
      const { pitch, voice, brightness } = soundTargets(signal, timeScale);
      pitchNow = pitch;
      const merger = signal.merger;
      const count = merger ? merger.count : 0;
      // Only a merger that just happened (not one from before the sound was turned on).
      if (heardMergers !== null && count !== heardMergers && merger && merger.age < 0.3) mergerCry(merger.mass, merger.radiated);
      heardMergers = count;
      for (const p of nodes.partials) p.osc.frequency.setTargetAtTime(pitch * p.ratio, now, 0.45);
      nodes.formant.frequency.setTargetAtTime(pitch * (1.8 + 1.4 * brightness), now, 0.9);
      nodes.body.frequency.setTargetAtTime(pitch * (1.6 + 3 * brightness), now, 0.6);
      nodes.voice.gain.setTargetAtTime(0.05 + 0.5 * voice, now, 0.35);
      nodes.rumbleTone.frequency.setTargetAtTime(120 + 260 * brightness, now, 0.8);
      nodes.rumble.gain.setTargetAtTime(0.08 + 0.22 * brightness, now, 0.8);
    },
  };
}

// A long, dark stereo reverb tail: noise dying away, losing its highs as it goes (water swallows them).
function seaImpulse(ctx, seconds) {
  const length = Math.floor(ctx.sampleRate * seconds);
  const buffer = ctx.createBuffer(2, length, ctx.sampleRate);
  for (let channel = 0; channel < 2; channel++) {
    const data = buffer.getChannelData(channel);
    let smooth = 0;
    for (let i = 0; i < length; i++) {
      const t = i / ctx.sampleRate;
      // One-pole low-pass whose cutoff falls from about 3 kHz to 200 Hz over the tail.
      const cutoff = 3000 * Math.exp(-t / 1.6) + 200;
      const k = 1 - Math.exp((-2 * Math.PI * cutoff) / ctx.sampleRate);
      smooth += k * (Math.random() * 2 - 1 - smooth);
      data[i] = smooth * Math.exp(-t / 1.9) * (t < 0.02 ? t / 0.02 : 1);
    }
  }
  return buffer;
}

function brownNoise(ctx, seconds) {
  const length = Math.floor(ctx.sampleRate * seconds);
  const fade = Math.floor(ctx.sampleRate * 0.5);
  const raw = new Float32Array(length + fade);
  let last = 0;
  for (let i = 0; i < raw.length; i++) {
    last = (last + 0.02 * (Math.random() * 2 - 1)) / 1.02;
    raw[i] = last * 3.5;
  }
  // The start fades in from what follows the end, so the loop runs on without a click.
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < length; i++) {
    const w = Math.min(1, i / fade);
    data[i] = i < fade ? raw[i] * w + raw[length + i] * (1 - w) : raw[i];
  }
  return buffer;
}
