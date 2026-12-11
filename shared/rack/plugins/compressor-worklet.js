// AudioWorklet processor 'comp': the compressor's DSP (see compressor.js
// for the parameters). Stereo in, stereo out.
//
// The detector and the gain envelope are CompCore (comp-dsp.js), shared with
// the response view:
//   detector:  input -> side chain when on (level, EQ sections) -> level per channel
//              (peak, or RMS for Opto; Classic adds the current gain
//              reduction: it "listens" to the output, like a feedback
//              compressor) -> stereo link (side chain off: full link)
//   gain:      static curve (threshold, ratio, soft knee, range) -> attack /
//              hold / release smoothing in dB (auto release: a second, slow
//              envelope, the deeper of the two wins)
//   audio:     input delayed by the lookahead (if > 0) -> * gain * makeup, plus the
//              (equally delayed) dry signal
//
// Messages in: the parameter object; out (when `ui` is set, ~100 per second):
// { inL, inR, outL, outR, gr } peak levels and the deepest gain reduction
// over the interval, in dB.
import { CompCore, autoGain, DRY_OFF, LOOKAHEAD_MAX } from './comp-dsp.js';

const db = x => 20 * Math.log10(x + 1e-30);

class CompProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    const fs = sampleRate;
    this.n = Math.ceil((LOOKAHEAD_MAX * fs) / 1000) + 1; // delay line length
    this.buf = [new Float32Array(this.n), new Float32Array(this.n)];
    this.w = 0;
    this.core = new CompCore(fs); // detector and gain envelope (comp-dsp.js)
    this.stat = { inL: 0, inR: 0, outL: 0, outR: 0, gr: 0, k: 0 };
    this.statN = Math.round(fs / 100);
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
    this.core.set(v);
    // audio delay: lookahead > 0 only (a negative one delays the detector, in CompCore)
    this.L = Math.min(this.n - 1, Math.max(0, Math.round((v.lookahead * fs) / 1000)));
    this.makeup = Math.pow(10, (v.gain + (v.autoGain ? autoGain(v) : 0)) / 20);
    this.dryG = v.dry <= DRY_OFF ? 0 : Math.pow(10, v.dry / 20);
  }

  process(inputs, outputs) {
    const inp = inputs[0], out = outputs[0];
    if (!out.length) return this.alive;
    const N = out[0].length, v = this.v, n = this.n, L = this.L, core = this.core, st = this.stat;
    const x0 = inp[0] || null, x1 = inp[1] || inp[0] || null;
    for (let i = 0; i < N; i++) {
      const a = x0 ? x0[i] : 0, b = x1 ? x1[i] : 0;
      const pos = this.w, rd = (pos - L + n) % n;
      core.step(a, b);
      for (let c = 0; c < 2; c++) {
        const gr = core.gr[c];
        this.buf[c][pos] = c ? b : a;
        const d = this.buf[c][rd];
        const o = d * Math.pow(10, gr / 20) * this.makeup + d * this.dryG;
        out[c][i] = v.listen ? core.u[c] : o;
        if (v.ui) {
          const ax = Math.abs(c ? b : a), ao = Math.abs(out[c][i]);
          if (c) { if (ax > st.inR) st.inR = ax; if (ao > st.outR) st.outR = ao; }
          else { if (ax > st.inL) st.inL = ax; if (ao > st.outL) st.outL = ao; }
          if (gr < st.gr) st.gr = gr;
        }
      }
      this.w = (pos + 1) % n;
    }
    core.tidy();
    if (v.ui && (st.k += N) >= this.statN) {
      this.port.postMessage({ inL: db(st.inL), inR: db(st.inR), outL: db(st.outL), outR: db(st.outR), gr: st.gr });
      st.inL = st.inR = st.outL = st.outR = st.gr = st.k = 0;
    }
    return this.alive;
  }
}

registerProcessor('comp', CompProcessor);
