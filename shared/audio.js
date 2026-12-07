// Shared Web Audio engine: one AudioContext per page, a signal chain with an
// insert point and a final hard clip, a background-safe ticker, and small
// synthesis helpers.
//
// Signal chain:  sources -> bus -> [insert, e.g. an effects rack] -> master
//                (volume) -> output clip (ceiling 0 dBFS) -> speakers
//
// Everything before the clip is floating point, so levels above 0 dBFS
// inside the chain are lossless (as in a DAW's mix engine). The clip is the
// very last stage and cannot be turned off (the sound card would hard-clip
// anyway). It is soft from a start level (global setting, -12..0 dBFS,
// default -3): exactly linear below it, rounding off toward 0 dBFS above;
// a start of 0 dBFS is a plain hard clip.

let ctx = null;
let bus = null;      // where every source connects
let master = null;   // master volume
let insert = null;   // { input, output } between bus and master, or null
let noiseBuf = null;
let clipPre = null, clip = null; // output clip: gain 1/4 -> WaveShaper
let workletsP = null; // promise: the AudioWorklet modules are loaded

// AudioWorklet modules: shared/sos-worklet.js, plus any a module registers
// (at import time, before audio() runs). They can be used once the promise
// of worklets() resolved to true; false where AudioWorklet is missing
// (e.g. a page not served over https or from localhost).
const WORKLETS = [new URL('./sos-worklet.js', import.meta.url)];
export function registerWorklet(url) {
  WORKLETS.push(url);
}
export let hasWorklets = false;
export function worklets() {
  audio();
  return workletsP;
}

// ---------- output clip setting (shared by all tools) ----------
const OUT_KEY = 'webtools.output';
const readOut = () => {
  try {
    return JSON.parse(localStorage.getItem(OUT_KEY)) || {};
  } catch {
    return {};
  }
};
const writeOut = patch => localStorage.setItem(OUT_KEY, JSON.stringify({ ...readOut(), ...patch }));

export const CLIP_MIN = -12, CLIP_MAX = 0, CLIP_DEF = -3;
export function clipStart() {
  const v = readOut().clipStart;
  return Number.isFinite(v) ? Math.max(CLIP_MIN, Math.min(CLIP_MAX, v)) : CLIP_DEF;
}
export function setClipStart(db) {
  db = Math.max(CLIP_MIN, Math.min(CLIP_MAX, db));
  writeOut({ clipStart: db });
  if (clip) clip.curve = clipCurve(db);
}

// Oversampling: the whole engine runs at the device rate times this factor
// (e.g. 48 kHz -> 96 kHz) and the browser resamples to the device. Raises
// Nyquist, so EQ bands reach 30 kHz and filters near the top of the audible
// range keep their analog shape. Read when the context is created: a change
// takes effect after a reload.
export const OVERSAMPLE = [1, 2, 4];
export function oversample() {
  const v = readOut().oversample;
  return OVERSAMPLE.includes(v) ? v : 1;
}
export function setOversample(f) {
  if (OVERSAMPLE.includes(f)) writeOut({ oversample: f });
}
// The sound card's rate and the rate the engine runs at (null before audio()).
export let deviceRate = null;
export const engineRate = () => ctx?.sampleRate ?? null;
// Power-of-two factor of a context's rate over ~48 kHz (1 at 44.1/48 kHz,
// 2 at 96, 4 at 192): analysers scale their FFT size by it to keep the same
// time window and frequency resolution.
export const rateScale = c => Math.max(1, 2 ** Math.round(Math.log2(c.sampleRate / 48000)));

// other tabs of the site follow a change
addEventListener('storage', e => {
  if (e.key === OUT_KEY && clip) clip.curve = clipCurve(clipStart());
});

// The WaveShaper reads its curve over -1..1 and holds the end values beyond,
// so a gain of 1/4 in front lets the curve cover -4..4 (up to +12 dBFS in;
// louder is held at the ceiling). Below the start t the curve is the
// identity (exact: linear interpolation of a linear curve); above it,
// t + (1 - t) * tanh((x - t) / (1 - t)): slope 1 at t, approaching 1.
const CLIP_RANGE = 4, CLIP_POINTS = 8193;
function clipCurve(db) {
  const t = Math.pow(10, db / 20), curve = new Float32Array(CLIP_POINTS);
  for (let i = 0; i < CLIP_POINTS; i++) {
    const x = CLIP_RANGE * ((2 * i) / (CLIP_POINTS - 1) - 1), ax = Math.abs(x);
    const y = ax <= t ? ax : t >= 1 ? 1 : t + (1 - t) * Math.tanh((ax - t) / (1 - t));
    curve[i] = Math.sign(x) * y;
  }
  return curve;
}

// Create the context on first use (must follow a user gesture) and resume it.
export function audio() {
  if (!ctx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    ctx = new AC();
    deviceRate = ctx.sampleRate;
    const f = oversample();
    if (f > 1) {
      try {
        const os = new AC({ sampleRate: deviceRate * f });
        ctx.close();
        ctx = os;
      } catch {
        // rate not supported: stay at the device rate
      }
    }
    // master gain -> output clip (see clipCurve)
    clipPre = ctx.createGain();
    clipPre.gain.value = 1 / CLIP_RANGE;
    clip = ctx.createWaveShaper();
    clip.curve = clipCurve(clipStart());
    clipPre.connect(clip).connect(ctx.destination);
    master = ctx.createGain();
    master.connect(clipPre);
    bus = ctx.createGain();
    bus.connect(master);
    workletsP = ctx.audioWorklet
      ? Promise.all(WORKLETS.map(u => ctx.audioWorklet.addModule(u))).then(() => (hasWorklets = true), () => false)
      : Promise.resolve(false);
    noiseBuf = ctx.createBuffer(1, ctx.sampleRate / 2, ctx.sampleRate);
    const d = noiseBuf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  }
  ctx.resume();
  return ctx;
}

export const hasAudio = () => ctx !== null;

export function setMasterGain(v) {
  if (master) master.gain.value = v;
}

// The node sources connect to (call audio() first).
export const busInput = () => bus;

// Put a processing chain between the bus and the master volume, replacing
// any previous one; null removes it. Call audio() first.
export function setInsert(chain) {
  bus.disconnect();
  if (insert) insert.output.disconnect(master);
  insert = chain;
  if (insert) {
    bus.connect(insert.input);
    insert.output.connect(master);
  } else {
    bus.connect(master);
  }
}

// Call fn every `ms` milliseconds until the returned stop() is called.
// Runs off a Worker timer, which browsers do not throttle in background tabs.
export function startTicker(fn, ms = 25) {
  const src = `setInterval(() => postMessage(0), ${ms})`;
  const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
  const w = new Worker(url);
  URL.revokeObjectURL(url);
  w.onmessage = fn;
  return () => w.terminate();
}

// ---------- synthesis helpers ----------
// All take an audio-clock time t; nodes end at the bus unless a destination
// is given.

// Gain envelope: 1 ms attack to `peak`, hold, then exponential decay.
export function env(t, peak, decay, hold = 0, dest = bus) {
  const e = ctx.createGain();
  e.gain.setValueAtTime(0, t);
  e.gain.linearRampToValueAtTime(peak, t + 0.001);
  if (hold) e.gain.setValueAtTime(peak, t + hold);
  e.gain.exponentialRampToValueAtTime(0.0001, t + hold + decay);
  e.connect(dest);
  return e;
}

export function osc(t, type, f, dest, dur) {
  const o = ctx.createOscillator();
  o.type = type;
  o.frequency.value = f;
  o.connect(dest);
  o.start(t);
  o.stop(t + dur + 0.02);
  return o;
}

export function filter(type, f, q, dest) {
  const b = ctx.createBiquadFilter();
  b.type = type;
  b.frequency.value = f;
  b.Q.value = q;
  b.connect(dest);
  return b;
}

export function noise(t, dest, dur) {
  const n = ctx.createBufferSource();
  n.buffer = noiseBuf;
  n.connect(dest);
  n.start(t);
  n.stop(t + dur + 0.02);
}
