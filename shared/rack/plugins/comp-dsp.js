// Compressor math shared by the AudioWorklet (compressor-worklet.js) and the
// plugin UI (compressor.js), so the drawn curve is the processed one.

// Parameter ranges (FabFilter Pro-C 2 style).
export const P = {
  threshold: { min: -60, max: 0, def: -18 },
  ratio: { min: 1, max: 100, def: 4 },      // 100 = ∞:1
  knee: { min: 0, max: 72, def: 6 },        // dB, width of the soft knee
  range: { min: 0, max: 60, def: 60 },      // dB, the most reduction (60 = no limit)
  attack: { min: 0.005, max: 250, def: 10 },  // ms
  release: { min: 5, max: 2500, def: 100 },   // ms
  hold: { min: 0, max: 500, def: 0 },       // ms
  lookahead: { min: -20, max: 20, def: 0 }, // ms: > 0 lookahead (audio delayed), < 0 detector delay
  gain: { min: -36, max: 36, def: 0 },      // dB, on the compressed signal
  dry: { min: -48, max: 36, def: -48 },     // dB, the dry signal mixed in (-48 = off)
  link: { min: 0, max: 100, def: 100 },     // %, stereo link of the detector
  scgain: { min: -24, max: 24, def: 0 },    // dB, level the detector hears (≡ threshold shift)
  grscale: { min: 0, max: 200, def: 100 },  // %, the gain reduction applied is scaled by this (output panel)
};
export const RATIO_INF = P.ratio.max;
export const DRY_OFF = P.dry.min;
export const LOOKAHEAD_MAX = P.lookahead.max; // also the most detector delay

// Styles: the detector and its smoothing (labels in English on purpose,
// as in FabFilter's products).
export const STYLES = {
  clean: { label: 'Clean', title: '前馈、峰值检测：参数完全按设定工作，最透明' },
  classic: { label: 'Classic', title: '反馈式（检测压缩后的信号），像老式硬件，动作更柔和；高压缩比下启动不会太快' },
  opto: { label: 'Opto', title: 'RMS 检测加随节目变化的释放，像光电压缩器，平滑' },
};

// Gain reduction (dB, <= 0) for a detector level x (dB): threshold t, knee
// width w, slope s = 1/ratio - 1 (0 = no compression, -1 = infinite ratio).
export function reduction(x, t, w, s) {
  const d = x - t;
  if (2 * d <= -w) return 0;
  if (2 * d >= w) return s * d;
  const e = d + w / 2;
  return (s * e * e) / (2 * w);
}

export const slopeOf = ratio => (ratio >= RATIO_INF ? -1 : 1 / ratio - 1);

// Reduction scale (output panel, grscale %): the reduction applied is
// multiplied by it. Above 100 % a steep ratio would make the curve fall
// (louder in, quieter out: a "negative ratio"); unless v.negRatio allows
// that, the scale is capped where the slope reaches 0 (as ∞:1), at
// 1 / (1 - 1/ratio). (The knee is gentler than the full ratio, so the cap
// holds there too; past the range the curve rises 1:1 again.)
export function grScaleOf(v) {
  const k = (v.grscale ?? 100) / 100, s = slopeOf(v.ratio);
  return v.negRatio || s >= 0 ? k : Math.min(k, -1 / s);
}

// Static output level (dB) for an input level (dB): the curve as drawn
// (side-chain level, range and reduction scale applied, output gains not).
export function transfer(x, v) {
  return x + grScaleOf(v) * Math.max(-v.range, reduction(x + (v.scgain || 0), v.threshold, v.knee, slopeOf(v.ratio)));
}

// Auto gain: half the static reduction of a 0 dBFS signal (FabFilter's
// auto gain also compensates only roughly, so loud parts stay controlled).
export function autoGain(v) {
  return -transfer(0, v) / 2;
}

// ---------- detector and gain envelope (shared by the worklet and the
// response view, so the drawn response is the processed one) ----------

const dbOf = x => 20 * Math.log10(x + 1e-30);
const tc = (ms, fs) => (ms > 0 ? Math.exp(-1000 / (ms * fs)) : 0);

// Per-sample core of the compressor for two channels: detector delay (a
// negative lookahead: the detector hears the input that much later, so the
// start of a transient passes untouched; the audio itself is not delayed),
// side chain (when on:
// level, EQ sections), level detection (peak, or RMS for Opto; Classic adds
// the current reduction, like a feedback compressor), stereo link, static
// curve, attack / hold / release smoothing in dB (auto release: a second,
// slow envelope, the deeper wins). step(x0, x1) leaves the gain reduction
// (dB, <= 0, scaled by grscale) in gr[0], gr[1] and the detector signals
// in u[0], u[1].
// Delay, makeup and dry are the caller's.
export class CompCore {
  constructor(fs) {
    this.fs = fs;
    this.y = [0, 0];      // gain reduction, dB (fast envelope)
    this.ys = [0, 0];     // slow envelope (auto release)
    this.hold = [0, 0];   // samples left to hold
    this.ms = [0, 0];     // mean square (Opto)
    this.scSec = new Float64Array(0); // side-chain EQ: [b0, b1, b2, a1, a2] per section
    this.sc = [new Float64Array(0), new Float64Array(0)]; // their states, two per section
    this.gr = new Float64Array(2);
    this.u = new Float64Array(2);
    this.lv = new Float64Array(2);
    this.dl = [new Float64Array(1), new Float64Array(1)]; // detector delay lines
    this.dw = 0;
    this.D = 0;
  }

  // v: the parameters (P keys plus style, autoRelease, scOn, scSections).
  set(v) {
    const fs = this.fs;
    this.v = v;
    this.classic = v.style === 'classic';
    this.opto = v.style === 'opto';
    this.dual = v.autoRelease || this.opto;
    // Classic detects the output: the slope that gives the set ratio there
    // is 1 - ratio; the loop is kept stable by limiting how fast the
    // envelope may move (a feedback compressor cannot clamp instantly).
    this.s = this.classic ? Math.max(-99, -(v.ratio - 1)) : slopeOf(v.ratio);
    const floor = this.classic ? 1 - 1.5 / (1 - this.s) : 0;
    const a = ms => Math.max(floor, tc(ms, fs));
    this.aa = a(v.attack);
    this.ar = a(this.dual ? v.release * 0.3 : v.release);
    this.sa = a(v.release * 2); // slow envelope: builds up only under sustained reduction
    this.sr = a(v.release * 3);
    this.holdN = Math.round((v.hold * fs) / 1000);
    const D = v.lookahead < 0 ? Math.round((-v.lookahead * fs) / 1000) : 0;
    if (D !== this.D) {
      this.D = D;
      this.dl = [0, 1].map(() => new Float64Array(D + 1));
      this.dw = 0;
    }
    this.k = grScaleOf(v); // reduction scale (the envelope itself runs unscaled)
    this.msA = tc(10, fs); // Opto RMS window
    // the side chain applies only when on (else: level 0 dB, full link)
    this.scg = v.scOn ? Math.pow(10, (v.scgain || 0) / 20) : 1;
    this.link = v.scOn ? v.link / 100 : 1;
    const sec = v.scOn && v.scSections ? Float64Array.from(v.scSections) : new Float64Array(0);
    // keep the filter states while the section count stays (no clicks on retune)
    if (sec.length !== this.scSec.length) this.sc = [0, 1].map(() => new Float64Array((sec.length / 5) * 2));
    this.scSec = sec;
  }

  step(x0, x1) {
    const v = this.v, lv = this.lv, sec = this.scSec, ns = sec.length;
    if (this.D) {
      // detector delay: write now, read D samples back
      const n = this.D + 1, w = this.dw, r = (w + 1) % n;
      this.dl[0][w] = x0;
      this.dl[1][w] = x1;
      x0 = this.dl[0][r];
      x1 = this.dl[1][r];
      this.dw = r;
    }
    for (let c = 0; c < 2; c++) {
      let u = (c ? x1 : x0) * this.scg;
      const z = this.sc[c];
      for (let k = 0, j = 0; k < ns; k += 5, j += 2) {
        const o = sec[k] * u + z[j];
        z[j] = sec[k + 1] * u - sec[k + 3] * o + z[j + 1];
        z[j + 1] = sec[k + 2] * u - sec[k + 4] * o;
        u = o;
      }
      this.u[c] = u;
      if (this.opto) {
        this.ms[c] = this.msA * this.ms[c] + (1 - this.msA) * u * u;
        lv[c] = 10 * Math.log10(this.ms[c] + 1e-30) + 3.0103;
      } else lv[c] = dbOf(Math.abs(u));
      if (this.classic) lv[c] += Math.min(this.y[c], this.ys[c]);
    }
    const top = Math.max(lv[0], lv[1]), range = -v.range;
    for (let c = 0; c < 2; c++) {
      const g = Math.max(range, reduction(lv[c] + this.link * (top - lv[c]), v.threshold, v.knee, this.s));
      let y = this.y[c];
      if (g < y) {
        y = this.aa * y + (1 - this.aa) * g;
        this.hold[c] = this.holdN;
      } else if (this.hold[c] > 0) this.hold[c]--;
      else y = this.ar * y + (1 - this.ar) * g;
      this.y[c] = y;
      let gr = y;
      if (this.dual) {
        const k = g < this.ys[c] ? this.sa : this.sr;
        this.ys[c] = k * this.ys[c] + (1 - k) * g;
        gr = Math.max(range, Math.min(y, this.ys[c]));
      } else this.ys[c] = 0;
      this.gr[c] = gr * this.k;
    }
  }

  // flush denormals (once per block)
  tidy() {
    for (const z of this.sc) for (let k = 0; k < z.length; k++) if (Math.abs(z[k]) < 1e-30) z[k] = 0;
  }
}

// Response to a test burst (the "响应" view): a 1 kHz tone at `level` dBFS
// (peak) for `length` ms, between stretches BURST_GAP dB quieter, through
// the same core plus lookahead, makeup and dry, at sample rate fs.
// The time axis is in three parts of fixed shares of the width (F): a thin
// lead-in before the burst (wider with lookahead, whose early reduction it
// shows), then the burst and the time after it on equal halves, so attack
// and release read alike at any length. The view after the burst lasts
// until the reduction has settled (found by a first pass), so nothing is
// cut off mid-curve. Returns per-column input and
// output peaks (dB) and the deepest gain reduction (dB) over `points`
// columns, the timeline { pre, burst, post } in ms, its parts `segs`
// ([{ f0, f1, t0, t1, from }]: share of the width f0..f1 showing t0..t1 ms,
// ticks counted from `from` ms; `brk` marks a squeezed part), the burst's
// shares F = [start, end], and read-offs: the reduction at the burst's end
// (peak, dB) and its change from the quiet level's (change), the time to
// cover 90 % of that change after the burst starts and to come back to 10 %
// of it after the burst ends (ms; null if not within the view).
export const BURST_GAP = 24; // dB, how much quieter the signal is around the burst
export function burstResponse(v, { level, length }, fs, points) {
  const pre = v.lookahead > 0 ? v.lookahead * 1.5 + 2 : 5;
  const la = Math.max(0, v.lookahead); // audio delay (a negative lookahead delays the detector instead)
  const F0 = v.lookahead > 0 ? 0.08 : 0.03, F1 = F0 + (1 - F0) / 2;
  const ms = x => Math.round((x * fs) / 1000);
  const b0 = ms(pre), b1 = ms(pre + length), L = ms(la);
  const makeup = Math.pow(10, (v.gain + (v.autoGain ? autoGain(v) : 0)) / 20);
  const dryG = v.dry <= DRY_OFF ? 0 : Math.pow(10, v.dry / 20);
  const hi = Math.pow(10, level / 20), lo = hi * Math.pow(10, -BURST_GAP / 20);
  const w = (2 * Math.PI * 1000) / fs;
  // the burst as heard at the output: the audio is delayed by the
  // lookahead, the detector hears it that much earlier
  const input = i => Math.sin(w * i) * (i + L >= b0 && i + L < b1 ? hi : lo);

  // A core warmed up on the quiet signal until the reduction settles (it
  // may already be above the threshold), so the view starts in the steady
  // state: 10 ms blocks until it moves less than 0.001 dB over one (at most
  // 10 s). Its reduction then is the quiet level's, grQ.
  const warm = () => {
    const core = new CompCore(fs);
    core.set(v);
    const B = Math.max(1, ms(10));
    let prev = Infinity;
    for (let b = 0, i = -1; b < 1000; b++) {
      for (let j = 0; j < B; j++, i--) core.step(Math.sin(w * i) * lo, Math.sin(w * i) * lo);
      core.tidy();
      if (Math.abs(core.gr[0] - prev) < 0.001) break;
      prev = core.gr[0];
    }
    return core;
  };

  // When does the reduction settle, during the burst (near its
  // value at the end) and after it (back near grQ)? Those set the views:
  // no cut-off mid-curve. "Near": within 3 % of the change (at least 0.1 dB)
  // for where the view ends; within 1 % (0.05 dB) for the zoomed start of a
  // long burst, whose rest is squeezed (a looser cut shows a kink there).
  // (One pass: the reduction per sample is kept and drawn from below.)
  const core = warm();
  const grQ = core.gr[0];
  const capN = b1 + ms(20000);
  let grS = new Float32Array(Math.min(capN, b1 + ms(2000)));
  const keep = (i, g) => {
    if (i >= grS.length) {
      const bigger = new Float32Array(Math.min(capN, grS.length * 2));
      bigger.set(grS);
      grS = bigger;
    }
    grS[i] = g;
  };
  let i = 0;
  for (; i < b1; i++) {
    core.step(input(i), input(i));
    keep(i, core.gr[0]);
    if ((i & 127) === 127) core.tidy();
  }
  const grB = grS.subarray(b0, b1);
  const peak = grB[grB.length - 1];
  const tol = Math.max(0.1, 0.03 * Math.abs(peak - grQ)), tolA = Math.max(0.05, 0.01 * Math.abs(peak - grQ));
  let settleB = grB.length; // samples into the burst until it stays near `peak`
  while (settleB > 0 && Math.abs(grB[settleB - 1] - peak) <= tolA) settleB--;
  let quietRun = 0;
  const need = ms(5); // near grQ for 5 ms in a row
  for (; i < capN && quietRun < need; i++) {
    core.step(input(i), input(i));
    keep(i, core.gr[0]);
    quietRun = Math.abs(core.gr[0] - grQ) <= tol ? quietRun + 1 : 0;
    if ((i & 127) === 127) core.tidy();
  }
  // the view goes on 10 % past that (the reduction stays where it settled)
  const post = Math.max(30, (((i - b1) * 1000) / fs) * 1.1);
  const N = b1 + ms(post), settledAt = i;

  // Time axis: a thin lead-in, the burst and the time after it on equal
  // halves. A burst much longer than its attack takes to settle shows the
  // settling part on 70 % of its half and the rest, squeezed, on 30 %.
  const A = Math.max(5, ((settleB * 1000) / fs) * 1.25 + la);
  const segs = [{ f0: 0, f1: F0, t0: 0, t1: pre, from: pre }];
  if (length > 3 * A) {
    const Fm = F0 + 0.7 * (F1 - F0);
    segs.push({ f0: F0, f1: Fm, t0: pre, t1: pre + A, from: pre }, { f0: Fm, f1: F1, t0: pre + A, t1: pre + length, from: pre, brk: true });
  } else segs.push({ f0: F0, f1: F1, t0: pre, t1: pre + length, from: pre });
  segs.push({ f0: F1, f1: 1, t0: pre + length, t1: pre + length + post, from: pre + length });
  const colOf = i => {
    const t = (i * 1000) / fs;
    let sg = segs[segs.length - 1];
    for (const x of segs) if (t < x.t1) { sg = x; break; }
    return Math.min(points - 1, Math.floor(points * (sg.f0 + ((t - sg.t0) / (sg.t1 - sg.t0)) * (sg.f1 - sg.f0))));
  };

  // Columns. Levels drawn: the tone's amplitude (its envelope, not the
  // samples, which would show the cycles on a short burst) at the output's
  // time; past where it settled, the reduction stays.
  const inp = new Float32Array(points).fill(-Infinity), out = new Float32Array(points).fill(-Infinity);
  const gr = new Float32Array(points).fill(0);
  const gEnd = grS[settledAt - 1];
  for (let i = 0; i < N; i++) {
    const a = i >= b0 && i < b1 ? hi : lo;
    const g = i < settledAt ? grS[i] : gEnd;
    const k = colOf(i);
    const dx = dbOf(a), dy = dbOf(a * (Math.pow(10, g / 20) * makeup + dryG));
    if (dx > inp[k]) inp[k] = dx;
    if (dy > out[k]) out[k] = dy;
    if (g < gr[k]) gr[k] = g;
  }
  // read-offs, at the output's timeline (burst from b0 to b1), measured
  // from the quiet level's reduction: 90 % of the change, back to 10 %
  let attack = null, release = null;
  const d = peak - grQ;
  if (d < -0.05) {
    let i = Math.max(0, b0 - L); // the reduction may start before the burst (lookahead)
    while (i < b1 && grS[i] - grQ > 0.9 * d) i++;
    if (i < b1) attack = ((i - b0) * 1000) / fs;
    let j = b1;
    while (j < settledAt && grS[j] - grQ < 0.1 * d) j++;
    if (j < settledAt) release = ((j - b1) * 1000) / fs;
  }
  return { inp, out, gr, pre, burst: length, post, segs, F: [F0, F1], peak, change: d, attack, release };
}
