// Shared Web Audio engine: one AudioContext per page, a signal chain with an
// insert point and a final hard clip, a background-safe ticker, and small
// synthesis helpers.
//
// Signal chain:  sources -> bus -> [insert, e.g. an effects rack] -> master
//                (volume) -> output gain -> output clip (ceiling "peak out")
//                -> speakers
//
// Everything before the clip is floating point, so levels above 0 dBFS
// inside the chain are lossless (as in a DAW's mix engine). The clip is the
// very last stage and cannot be turned off (the sound card would hard-clip
// anyway). Two global settings: the ceiling ("peak out", -12..0 dBFS,
// default 0), which the output never exceeds, and where the clip starts to
// be soft (-24..0 dBFS, default -3; at most the ceiling): exactly linear
// below the start, rounding off toward the ceiling above; a start at the
// ceiling is a plain hard clip. Before the clip, a global gain (-24..+24 dB,
// default 0): turned up it drives the signal into the clip (a simple
// limiter / loudness push), down it lowers everything.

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

export const CEIL_MIN = -12, CEIL_MAX = 0, CEIL_DEF = 0;
export const CLIP_MIN = -24, CLIP_MAX = 0, CLIP_DEF = -3;
const clampTo = (v, lo, hi, def) => (Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : def);
export const ceiling = () => clampTo(readOut().ceiling, CEIL_MIN, CEIL_MAX, CEIL_DEF);
// Both are absolute levels (dBFS); the start is never above the ceiling.
export const clipStart = () => Math.min(clampTo(readOut().clipStart, CLIP_MIN, CLIP_MAX, CLIP_DEF), ceiling());
// Linked (default): moving either moves both, keeping their difference.
export const clipLinked = () => readOut().clipLink !== false;
export const setClipLinked = on => writeOut({ clipLink: !!on });
const updateClip = () => { if (clip) clip.curve = clipCurve(clipStart(), ceiling()); };
// Move one of the two to `db`. Linked: the other follows by the same
// amount, as far as both ranges allow. Not linked: the start stays at or
// below the ceiling (a ceiling lowered under it pushes it down).
function moveClip(which, db) {
  let c = ceiling(), s = clipStart();
  if (clipLinked()) {
    let d = db - (which === 'ceiling' ? c : s);
    d = Math.max(CEIL_MIN - c, CLIP_MIN - s, Math.min(CEIL_MAX - c, CLIP_MAX - s, d));
    c += d;
    s += d;
  } else if (which === 'ceiling') {
    c = clampTo(db, CEIL_MIN, CEIL_MAX, c);
    s = Math.min(s, c);
  } else {
    s = Math.min(c, clampTo(db, CLIP_MIN, CLIP_MAX, s));
  }
  const r = v => Math.round(v * 100) / 100;
  writeOut({ ceiling: r(c), clipStart: r(s) });
  updateClip();
}
export const setCeiling = db => moveClip('ceiling', db);
// the output gain, before the clip
export const GAIN_MIN = -24, GAIN_MAX = 24, GAIN_DEF = 0;
export const outGain = () => clampTo(readOut().gain, GAIN_MIN, GAIN_MAX, GAIN_DEF);
const updateGain = () => { if (clipPre) clipPre.gain.value = Math.pow(10, outGain() / 20) / CLIP_RANGE; };
export function setOutGain(db) {
  writeOut({ gain: Math.round(clampTo(db, GAIN_MIN, GAIN_MAX, GAIN_DEF) * 100) / 100 });
  updateGain();
}
export const setClipStart = db => moveClip('start', db);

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
  if (e.key === OUT_KEY) { updateClip(); updateGain(); }
});

// The WaveShaper reads its curve over -1..1 and holds the end values beyond,
// so a gain of 1/4 in front lets the curve cover -4..4 (up to +12 dBFS in;
// louder is held at the ceiling). Below the start t the curve is the
// identity (exact: linear interpolation of a linear curve); above it,
// t + (c - t) * tanh((x - t) / (c - t)) for the ceiling c: slope 1 at t,
// approaching c. Every point is at most c, even after rounding to float32,
// and the WaveShaper interpolates between points, so the output never
// exceeds the ceiling.
const CLIP_RANGE = 4, CLIP_POINTS = 8193;
function clipCurve(startDb, ceilDb) {
  const c = Math.pow(10, ceilDb / 20), t = Math.min(c, Math.pow(10, startDb / 20));
  // the largest float32 not above c
  const f = new Float32Array([c]), u = new Uint32Array(f.buffer);
  if (f[0] > c) u[0]--;
  const cf = f[0], curve = new Float32Array(CLIP_POINTS);
  for (let i = 0; i < CLIP_POINTS; i++) {
    const x = CLIP_RANGE * ((2 * i) / (CLIP_POINTS - 1) - 1), ax = Math.abs(x);
    const y = ax <= t ? ax : t >= c ? c : t + (c - t) * Math.tanh((ax - t) / (c - t));
    curve[i] = Math.sign(x) * y;
    if (Math.abs(curve[i]) > cf) curve[i] = Math.sign(x) * cf;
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
    // master gain -> output gain -> output clip (see clipCurve; the gain
    // is in the clip's input scaling)
    clipPre = ctx.createGain();
    updateGain();
    clip = ctx.createWaveShaper();
    clip.curve = clipCurve(clipStart(), ceiling());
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
