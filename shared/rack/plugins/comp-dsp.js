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
  lookahead: { min: 0, max: 20, def: 0 },   // ms
  gain: { min: -36, max: 36, def: 0 },      // dB, on the compressed signal
  dry: { min: -48, max: 36, def: -48 },     // dB, the dry signal mixed in (-48 = off)
  link: { min: 0, max: 100, def: 100 },     // %, stereo link of the detector
  scgain: { min: -24, max: 24, def: 0 },    // dB, level the detector hears (≡ threshold shift)
};
export const RATIO_INF = P.ratio.max;
export const DRY_OFF = P.dry.min;
export const LOOKAHEAD_MAX = P.lookahead.max;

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

// Static output level (dB) for an input level (dB): the curve as drawn
// (side-chain level and range applied, output gains not).
export function transfer(x, v) {
  return x + Math.max(-v.range, reduction(x + (v.scgain || 0), v.threshold, v.knee, slopeOf(v.ratio)));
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

// Per-sample core of the compressor for two channels: side chain (when on:
// level, EQ sections), level detection (peak, or RMS for Opto; Classic adds
// the current reduction, like a feedback compressor), stereo link, static
// curve, attack / hold / release smoothing in dB (auto release: a second,
// slow envelope, the deeper wins). step(x0, x1) leaves the gain reduction
// (dB, <= 0) in gr[0], gr[1] and the detector signals in u[0], u[1].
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
      this.gr[c] = gr;
    }
  }

  // flush denormals (once per block)
  tidy() {
    for (const z of this.sc) for (let k = 0; k < z.length; k++) if (Math.abs(z[k]) < 1e-30) z[k] = 0;
  }
}

// Response to a test burst (the "响应" view): a 1 kHz tone at `level` dBFS
// (peak) for `length` ms, between stretches 24 dB quieter, through the same
// core plus lookahead, makeup and dry, at sample rate fs. Returns per-point
// arrays over `points` columns: input and output peak (dB), the deepest
// gain reduction (dB), and the timeline { pre, burst, total } in ms.
export const BURST_GAP = 24; // dB, how much quieter the signal is around the burst
export function burstResponse(v, { level, length }, fs, points) {
  const pre = Math.max(30, v.lookahead + 20);
  const relMs = v.release * (v.autoRelease || v.style === 'opto' ? 3 : 1);
  const post = Math.min(6000, Math.max(150, v.hold + 4 * relMs));
  const total = pre + length + post;
  const N = Math.round((total * fs) / 1000), L = Math.round((v.lookahead * fs) / 1000);
  const core = new CompCore(fs);
  core.set(v);
  const makeup = Math.pow(10, (v.gain + (v.autoGain ? autoGain(v) : 0)) / 20);
  const dryG = v.dry <= DRY_OFF ? 0 : Math.pow(10, v.dry / 20);
  const hi = Math.pow(10, level / 20), lo = hi * Math.pow(10, -BURST_GAP / 20);
  const b0 = Math.round((pre * fs) / 1000), b1 = Math.round(((pre + length) * fs) / 1000);
  const w = (2 * Math.PI * 1000) / fs;
  const inp = new Float32Array(points).fill(-Infinity), out = new Float32Array(points).fill(-Infinity);
  const gr = new Float32Array(points);
  const buf = new Float32Array(L + 1);
  for (let i = 0; i < N; i++) {
    const x = Math.sin(w * i) * (i >= b0 && i < b1 ? hi : lo);
    core.step(x, x);
    buf[i % (L + 1)] = x;
    const d = buf[(i + 1) % (L + 1)] * (i >= L ? 1 : 0); // x delayed by L
    const o = d * Math.pow(10, core.gr[0] / 20) * makeup + d * dryG;
    const k = Math.min(points - 1, Math.floor((i / N) * points));
    const dx = dbOf(Math.abs(d)), dy = dbOf(Math.abs(o));
    if (dx > inp[k]) inp[k] = dx;
    if (dy > out[k]) out[k] = dy;
    if (core.gr[0] < gr[k]) gr[k] = core.gr[0];
    if ((i & 127) === 127) core.tidy();
  }
  return { inp, out, gr, pre, burst: length, total };
}
