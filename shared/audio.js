// Shared Web Audio engine: one AudioContext per page, a signal chain with an
// insert point and a final hard clip, a background-safe ticker, and small
// synthesis helpers.
//
// Signal chain:  sources -> bus -> [insert, e.g. an effects rack] -> master
//                (volume) -> hard clip at 0 dBFS -> speakers
//
// Everything before the clip is floating point, so levels above 0 dBFS
// inside the chain are lossless (as in a DAW's mix engine). The clip is the
// very last stage: what the sound card would do anyway, made explicit.

let ctx = null;
let bus = null;      // where every source connects
let master = null;   // master volume
let insert = null;   // { input, output } between bus and master, or null
let noiseBuf = null;

// Create the context on first use (must follow a user gesture) and resume it.
export function audio() {
  if (!ctx) {
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    // master gain -> hard clip at 0 dBFS: a WaveShaper maps -1..1 through
    // its curve and holds the end values outside it, so the straight
    // two-point curve passes -1..1 unchanged and clips the rest.
    const clip = ctx.createWaveShaper();
    clip.curve = new Float32Array([-1, 1]);
    clip.connect(ctx.destination);
    master = ctx.createGain();
    master.connect(clip);
    bus = ctx.createGain();
    bus.connect(master);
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
