// AudioWorklet processor 'comp': the compressor's DSP (see compressor.js
// for the parameters). Stereo in, stereo out.
//
//   detector:  input -> side chain when on (level, EQ sections) -> level per channel
//              (peak, or RMS for Opto; Classic adds the current gain
//              reduction: it "listens" to the output, like a feedback
//              compressor) -> stereo link (side chain off: full link)
//   gain:      static curve (threshold, ratio, soft knee, range) -> attack /
//              hold / release smoothing in dB (auto release: a second, slow
//              envelope, the deeper of the two wins)
//   audio:     input delayed by the lookahead -> * gain * makeup, plus the
//              (equally delayed) dry signal
//
// Messages in: the parameter object; out (when `ui` is set, ~100 per second):
// { inL, inR, outL, outR, gr } peak levels and the deepest gain reduction
// over the interval, in dB.
import { reduction, slopeOf, autoGain, DRY_OFF, LOOKAHEAD_MAX } from './comp-dsp.js';

const db = x => 20 * Math.log10(x + 1e-30);
const tc = (ms, fs) => (ms > 0 ? Math.exp(-1000 / (ms * fs)) : 0);

class CompProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    const fs = sampleRate;
    this.n = Math.ceil((LOOKAHEAD_MAX * fs) / 1000) + 1; // delay line length
    this.buf = [new Float32Array(this.n), new Float32Array(this.n)];
    this.w = 0;
    this.y = [0, 0];      // gain reduction, dB (fast envelope)
    this.ys = [0, 0];     // slow envelope (auto release)
    this.hold = [0, 0];   // samples left to hold
    this.ms = [0, 0];     // mean square (Opto)
    this.scSec = new Float64Array(0); // side-chain EQ: [b0, b1, b2, a1, a2] per section
    this.sc = [new Float64Array(0), new Float64Array(0)]; // their states, two per section
    this.stat = { inL: 0, inR: 0, outL: 0, outR: 0, gr: 0, k: 0 };
    this.statN = Math.round(fs / 100);
    this.xs = new Float64Array(2);
    this.lv = new Float64Array(2);
    this.alive = true;
    this.set({});
    this.port.onmessage = e => {
      if (e.data === 'stop') this.alive = false;
      else this.set(e.data);
    };
  }

  set(v) {
    const fs = sampleRate;
    this.v = v = {
      threshold: -18, ratio: 4, knee: 6, range: 60, attack: 10, release: 100, hold: 0, lookahead: 0,
      gain: 0, dry: DRY_OFF, link: 100, scOn: false, scgain: 0, scSections: null,
      style: 'clean', autoRelease: false, autoGain: false, listen: false, ui: false, ...v,
    };
    this.classic = v.style === 'classic';
    this.opto = v.style === 'opto';
    this.dual = v.autoRelease || this.opto;
    // Classic detects the output: the slope that gives the set ratio there
    // is 1 - ratio; the loop is kept stable by limiting how fast the
    // envelope may move (a feedback compressor cannot clamp instantly).
    this.s = this.classic ? Math.max(-99, -(v.ratio - 1)) : slopeOf(v.ratio);
    const floor = this.classic ? 1 - 1.5 / (1 - this.s) : 0;
    const a = (ms) => Math.max(floor, tc(ms, fs));
    this.aa = a(v.attack);
    this.ar = a(this.dual ? v.release * 0.3 : v.release);
    this.sa = a(v.release * 2); // slow envelope: builds up only under sustained reduction
    this.sr = a(v.release * 3);
    this.holdN = Math.round((v.hold * fs) / 1000);
    this.msA = tc(10, fs); // Opto RMS window
    this.L = Math.min(this.n - 1, Math.round((v.lookahead * fs) / 1000));
    this.makeup = Math.pow(10, (v.gain + (v.autoGain ? autoGain(v) : 0)) / 20);
    this.dryG = v.dry <= DRY_OFF ? 0 : Math.pow(10, v.dry / 20);
    // the side chain applies only when on (else: level 0 dB, full link)
    this.scg = v.scOn ? Math.pow(10, (v.scgain || 0) / 20) : 1;
    this.link = v.scOn ? v.link / 100 : 1;
    const sec = v.scOn && v.scSections ? Float64Array.from(v.scSections) : new Float64Array(0);
    // keep the filter states while the section count stays (no clicks on retune)
    if (sec.length !== this.scSec.length) this.sc = [0, 1].map(() => new Float64Array((sec.length / 5) * 2));
    this.scSec = sec;
  }

  process(inputs, outputs) {
    const inp = inputs[0], out = outputs[0];
    if (!out.length) return this.alive;
    const N = out[0].length, v = this.v, n = this.n, L = this.L;
    const x0 = inp[0] || null, x1 = inp[1] || inp[0] || null;
    const t = v.threshold, w = v.knee, s = this.s, range = -v.range, link = this.link;
    const sec = this.scSec, ns = sec.length;
    const lv = this.lv, x = this.xs, st = this.stat;
    for (let i = 0; i < N; i++) {
      x[0] = x0 ? x0[i] : 0;
      x[1] = x1 ? x1[i] : 0;
      const pos = this.w, rd = (pos - L + n) % n;
      // side chain and level per channel
      for (let c = 0; c < 2; c++) {
        let u = x[c] * this.scg;
        const z = this.sc[c];
        for (let k = 0, j = 0; k < ns; k += 5, j += 2) {
          const o = sec[k] * u + z[j];
          z[j] = sec[k + 1] * u - sec[k + 3] * o + z[j + 1];
          z[j + 1] = sec[k + 2] * u - sec[k + 4] * o;
          u = o;
        }
        if (v.listen) out[c][i] = u;
        if (this.opto) {
          this.ms[c] = this.msA * this.ms[c] + (1 - this.msA) * u * u;
          lv[c] = 10 * Math.log10(this.ms[c] + 1e-30) + 3.0103;
        } else lv[c] = db(Math.abs(u));
        if (this.classic) lv[c] += Math.min(this.y[c], this.ys[c]);
      }
      const top = Math.max(lv[0], lv[1]);
      for (let c = 0; c < 2; c++) {
        const g = Math.max(range, reduction(lv[c] + link * (top - lv[c]), t, w, s));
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
        this.buf[c][pos] = x[c];
        const d = this.buf[c][rd];
        const o = d * Math.pow(10, gr / 20) * this.makeup + d * this.dryG;
        if (!v.listen) out[c][i] = o;
        if (v.ui) {
          const ax = Math.abs(x[c]), ao = Math.abs(out[c][i]);
          if (c) { if (ax > st.inR) st.inR = ax; if (ao > st.outR) st.outR = ao; }
          else { if (ax > st.inL) st.inL = ax; if (ao > st.outL) st.outL = ao; }
          if (gr < st.gr) st.gr = gr;
        }
      }
      this.w = (pos + 1) % n;
    }
    for (const z of this.sc) for (let k = 0; k < z.length; k++) if (Math.abs(z[k]) < 1e-30) z[k] = 0;
    if (v.ui && (st.k += N) >= this.statN) {
      this.port.postMessage({ inL: db(st.inL), inR: db(st.inR), outL: db(st.outL), outR: db(st.outR), gr: st.gr });
      st.inL = st.inR = st.outL = st.outR = st.gr = st.k = 0;
    }
    return this.alive;
  }
}

registerProcessor('comp', CompProcessor);
