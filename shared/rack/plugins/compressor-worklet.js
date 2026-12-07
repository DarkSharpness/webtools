// AudioWorklet processor 'comp': the compressor's DSP (see compressor.js
// for the parameters). Stereo in, stereo out.
//
//   detector:  input -> side-chain level and HP/LP filters -> level per channel
//              (peak, or RMS for Opto; Classic adds the current gain
//              reduction: it "listens" to the output, like a feedback
//              compressor) -> stereo link
//   gain:      static curve (threshold, ratio, soft knee, range) -> attack /
//              hold / release smoothing in dB (auto release: a second, slow
//              envelope, the deeper of the two wins)
//   audio:     input delayed by the lookahead -> * gain * makeup, plus the
//              (equally delayed) dry signal
//
// Messages in: the parameter object; out (when `ui` is set, ~100 per second):
// { inL, inR, outL, outR, gr } peak levels and the deepest gain reduction
// over the interval, in dB.
import { reduction, slopeOf, autoGain, DRY_OFF, HPF_OFF, LPF_OFF, LOOKAHEAD_MAX } from './comp-dsp.js';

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
    this.sc = [new Float64Array(4), new Float64Array(4)]; // HP, LP filter states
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
      gain: 0, dry: DRY_OFF, link: 100, hpf: HPF_OFF, lpf: LPF_OFF,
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
    this.scg = Math.pow(10, (v.scgain || 0) / 20);
    this.hp = v.hpf > HPF_OFF ? this.biquad(true, v.hpf) : null;
    this.lp = v.lpf < LPF_OFF ? this.biquad(false, v.lpf) : null;
  }

  // RBJ high- or low-pass, Q 0.71: [b0, b1, b2, a1, a2]
  biquad(high, f) {
    const w0 = (2 * Math.PI * Math.min(f, sampleRate * 0.45)) / sampleRate;
    const cs = Math.cos(w0), al = Math.sin(w0) / (2 * Math.SQRT1_2), a0 = 1 + al;
    const b0 = (high ? (1 + cs) : (1 - cs)) / 2 / a0;
    return [b0, (high ? -(1 + cs) : 1 - cs) / a0, b0, (-2 * cs) / a0, (1 - al) / a0];
  }

  process(inputs, outputs) {
    const inp = inputs[0], out = outputs[0];
    if (!out.length) return this.alive;
    const N = out[0].length, v = this.v, n = this.n, L = this.L;
    const x0 = inp[0] || null, x1 = inp[1] || inp[0] || null;
    const t = v.threshold, w = v.knee, s = this.s, range = -v.range, link = v.link / 100;
    const lv = this.lv, x = this.xs, st = this.stat;
    for (let i = 0; i < N; i++) {
      x[0] = x0 ? x0[i] : 0;
      x[1] = x1 ? x1[i] : 0;
      const pos = this.w, rd = (pos - L + n) % n;
      // side chain and level per channel
      for (let c = 0; c < 2; c++) {
        let u = x[c] * this.scg;
        const z = this.sc[c];
        if (this.hp) {
          const [b0, b1, b2, a1, a2] = this.hp, o = b0 * u + z[0];
          z[0] = b1 * u - a1 * o + z[1];
          z[1] = b2 * u - a2 * o;
          u = o;
        }
        if (this.lp) {
          const [b0, b1, b2, a1, a2] = this.lp, o = b0 * u + z[2];
          z[2] = b1 * u - a1 * o + z[3];
          z[3] = b2 * u - a2 * o;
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
    for (const z of this.sc) for (let k = 0; k < 4; k++) if (Math.abs(z[k]) < 1e-30) z[k] = 0;
    if (v.ui && (st.k += N) >= this.statN) {
      this.port.postMessage({ inL: db(st.inL), inR: db(st.inR), outL: db(st.outL), outR: db(st.outR), gr: st.gr });
      st.inL = st.inR = st.outL = st.outR = st.gr = st.k = 0;
    }
    return this.alive;
  }
}

registerProcessor('comp', CompProcessor);
