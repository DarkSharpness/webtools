// Dynamic EQ band: the band's gain follows the level in its own frequency
// range. Shared by the AudioWorklet (eq-dyn-worklet.js) and the EQ UI (the
// automatic times shown in readouts).
//
// Per band (b.dyn): on, range (dB, -30..30: negative compresses, positive
// expands, added on top of the static gain at most), thr (dB), auto (the
// threshold adapts, never below thr), atk and rel (%, 50 = automatic, 0 = a
// quarter of it, 100 = four times).
//
// Detector: the band's listen filter (eq-design.js listenSections: a band
// pass with the band's width for bells, the band's side for shelves and
// tilts), its peak per block of BLOCK samples, the louder channel. The level
// follows with attack and release (a fast envelope, and a slow one that
// builds up only under sustained level and wins while it is higher: short
// peaks let go fast, long ones slowly, as the compressor's auto release).
// Over the threshold, the dynamic gain is range * s(over), s a smooth step
// across a soft knee of KNEE dB that starts a quarter of it below the
// threshold (as FabFilter's, "it can start triggering a little bit below").
//
// Auto threshold: the band's typical level (its envelope averaged over
// AUTO_TAU s, only while above the set threshold thr, and AUTO_GATE) plus
// AUTO_OFFSET dB, never below thr: the band acts only above thr, and there
// only where it sticks out of its usual level (quiet passages under thr
// neither trigger it nor pull the average down). It settles fast
// (AUTO_FAST s) for AUTO_WARM s after it starts, after a pause, or when
// the detector changes (frequency, Q, type), and a band rebuilt (e.g.
// dynamic switched on again) starts from the level it had (p.seed).
// FabFilter does not publish theirs; this is our own.
import { bandSections, listenSections } from './eq-design.js';

export const BLOCK = 32;            // samples between gain updates
export const KNEE = 12;             // dB from no action to the full range
export const AUTO_TAU = 3;          // s, typical level average
export const AUTO_GATE = -70;       // dB, quieter blocks do not count
export const AUTO_OFFSET = 3;       // dB over the typical level
export const AUTO_FAST = 0.2;       // s, the average while settling
export const AUTO_WARM = 1;         // s of signal it settles for
export const DYN_RANGE = 30;        // |range| at most, dB
export const DYN_DEF = { on: true, range: 0, thr: -40, auto: true, atk: 50, rel: 50, spectral: false, fine: 50 };
// Spectral mode (linear phase only, eq-lin-worklet.js): per FFT bin, the
// auto threshold is the bin's neighbourhood (specWidth octaves around it,
// its level averaged in dB) plus SPEC_OFFSET dB: what sticks out of the
// spectrum around it (a resonance) is what gets processed.
export const SPEC_OFFSET = 6;
// Fineness (dyn.fine, %): how narrow a peak has to be to stand out. The
// neighbourhood is 2 octaves at 0 %, about 0.58 at 50 %, 1/6 at 100 %; the
// gains are smoothed across 3, 2 or 1 passes of a 3-bin kernel.
export const specWidth = fine => 2 * Math.pow(12, -fine / 100);
export const specPasses = fine => Math.max(1, Math.min(3, Math.round(3 - (2 * fine) / 100)));

// The automatic attack and release (ms) for a band at frequency f: about
// two periods to react (no faster than 1 ms, no slower than 30), a release
// longer at low frequencies.
export function autoTimes(f) {
  const atk = Math.min(30, Math.max(1, 2000 / f));
  const rel = Math.min(400, 60 + 20000 / f);
  return { atk, rel };
}
// % -> multiple of the automatic time: 50 % = 1, 0 % = 1/4, 100 % = 4
export const pctFactor = p => Math.pow(4, (p - 50) / 50);
export function dynTimes(f, dyn) {
  const a = autoTimes(f);
  return { atk: a.atk * pctFactor(dyn.atk), rel: a.rel * pctFactor(dyn.rel) };
}

// The band's dynamic gain (dB) for a detector level env (dB) at threshold thr.
export function dynGain(env, thr, range) {
  const x = Math.min(1, Math.max(0, (env - thr + KNEE / 4) / KNEE));
  return range * x * x * (3 - 2 * x);
}

// A cascade of sections run sample by sample, keeping its state when the
// coefficients change (same count); per channel.
class Cascade {
  constructor() { this.c = new Float64Array(0); this.s = []; }
  set(sections) {
    const c = Float64Array.from(sections.flat());
    if (c.length !== this.c.length) this.s = [];
    this.c = c;
  }
  run(ch, x, i0, i1, y) {
    const c = this.c, n = c.length / 5;
    let s = this.s[ch];
    if (!s) s = this.s[ch] = new Float64Array(2 * n);
    let pk = 0;
    for (let i = i0; i < i1; i++) {
      let v = x[i];
      for (let k = 0, o = 0; k < n; k++, o += 5) {
        const z1 = s[2 * k], z2 = s[2 * k + 1];
        const out = c[o] * v + z1;
        s[2 * k] = c[o + 1] * v - c[o + 3] * out + z2;
        s[2 * k + 1] = c[o + 2] * v - c[o + 4] * out;
        v = out;
      }
      if (y) y[i] = v;
      else if (Math.abs(v) > pk) pk = Math.abs(v);
    }
    return pk;
  }
  flush() {
    for (const s of this.s) if (s) for (let k = 0; k < s.length; k++) if (Math.abs(s[k]) < 1e-30) s[k] = 0;
  }
}

// The detector of a dynamic band: its listen filter, envelopes, auto
// threshold and the dynamic gain they come to. block() takes one block of
// samples (the louder channel counts) and returns the gain (dB).
export class DynDetector {
  constructor(fs) {
    this.fs = fs;
    this.det = new Cascade();
    this.fast = this.slow = -120;
    this.avg = null;       // typical level (auto threshold)
    this.warm = 0;         // s of signal since (re)settling started
    this.quiet = 0;        // s below the gate in a row
    this.g = 0;            // dynamic gain now (dB)
    this.env = -120;
    this.thr = 0;
    this.p = null;
  }

  // p: { band: {type, freq, gain (scaled), q, slope}, dyn: {range (scaled), thr, auto, atk, rel}, seed }
  set(p) {
    const old = this.p?.band, b = p.band;
    if (old && (old.type !== b.type || old.freq !== b.freq || old.q !== b.q || old.slope !== b.slope)) this.warm = 0;
    if (this.avg == null && Number.isFinite(p.seed)) {
      this.avg = p.seed; // already settled
      this.warm = AUTO_WARM;
    }
    this.p = p;
    this.det.set(listenSections(p.band, this.fs));
    const t = dynTimes(p.band.freq, p.dyn), dt = BLOCK / this.fs;
    const k = ms => Math.exp(-dt / (ms / 1000));
    this.kA = k(t.atk);
    this.kR = k(t.rel);
    this.kSU = k(2 * t.rel); // slow envelope up
    this.kSD = k(3 * t.rel); // and down
    this.kAvg = Math.exp(-dt / AUTO_TAU);
    this.kFast = Math.exp(-dt / AUTO_FAST);
    this.dt = dt;
  }

  block(xs, i0, i1) {
    const p = this.p;
    let pk = 0;
    for (let ch = 0; ch < xs.length; ch++) pk = Math.max(pk, this.det.run(ch, xs[ch], i0, i1, null));
    const lvl = 20 * Math.log10(pk + 1e-30);
    this.fast = lvl + (this.fast - lvl) * (lvl > this.fast ? this.kA : this.kR);
    this.slow = lvl + (this.slow - lvl) * (lvl > this.slow ? this.kSU : this.kSD);
    const env = Math.max(this.fast, this.slow);
    if (p.dyn.auto) {
      if (lvl > Math.max(AUTO_GATE, p.dyn.thr)) {
        // settling: fast at first (the first blocks are low while the
        // detector filter and envelope rise), then slow
        const k = this.warm < AUTO_WARM ? this.kFast : this.kAvg;
        this.avg = this.avg == null ? env : env + (this.avg - env) * k;
        this.warm += this.dt;
        this.quiet = 0;
      } else if ((this.quiet += this.dt) > 1) this.warm = 0; // after a pause, settle anew
      this.thr = this.avg == null ? p.dyn.thr : Math.max(p.dyn.thr, this.avg + AUTO_OFFSET);
    } else this.thr = p.dyn.thr;
    this.env = env;
    return (this.g = dynGain(env, this.thr, p.dyn.range));
  }

  flush() { this.det.flush(); }
}

// A dynamic band as a filter (zero latency): the detector, and the band
// retuned to static + dynamic gain when that moves 0.05 dB.
export class DynCore {
  constructor(fs) {
    this.fs = fs;
    this.d = new DynDetector(fs);
    this.eq = new Cascade();
    this.gSet = NaN;       // the gain the filter was last tuned to
    this.p = null;
  }

  set(p) {
    this.d.set(p);
    this.p = p;
    this.gSet = NaN; // retune
  }

  tune(g) {
    const b = this.p.band;
    let gain = b.gain + g;
    if (Math.abs(gain) < 1e-4) gain = 1e-4; // never [] (keeps the section count, and the state)
    this.eq.set(bandSections({ ...b, gain }, this.fs));
    this.gSet = g;
  }

  // Process channels xs -> ys (arrays of Float32Array), len samples.
  process(xs, ys, len) {
    for (let i0 = 0; i0 < len; i0 += BLOCK) {
      const i1 = Math.min(len, i0 + BLOCK);
      const g = this.d.block(xs, i0, i1);
      if (!(Math.abs(g - this.gSet) < 0.05)) this.tune(g);
      for (let ch = 0; ch < xs.length; ch++) this.eq.run(ch, xs[ch], i0, i1, ys[ch]);
    }
    this.d.flush();
    this.eq.flush();
  }
}
