// AudioWorklet processor 'eqlin': the EQ in linear phase. Two channels in
// and out, two stages:
//
// 1. The static curve of every band that is on (eq-linear.js linKernels:
//    FIR kernels on L and R), as a uniformly partitioned convolution
//    (overlap-save, FFT size 2P, kernels cut into L / P partitions).
// 2. The dynamic bands, on the FIR's output, as zero-phase gains per bin of
//    an STFT (frame N, hop H = N / 8, Hann analysis and synthesis windows):
//    - a band's gain moves its whole shape (eq-linear.js dynShape) by the
//      dynamic gain its detector (eq-dyn.js DynDetector) comes to, at the
//      frame's center;
//    - a spectral band has a level per bin instead (the detector's input
//      through the same frame), each with its own envelope and threshold
//      (with Auto: the bin's neighbourhood plus SPEC_OFFSET), so only the
//      bins over it are processed.
//    The detectors hear the EQ's input, delayed as the FIR delays it.
//
// Messages: { L, P, N, H, fir, paths: [[out, in, Float32Array(L)], ...] }
// sets the kernels (new sizes start over; new kernels of the same size are
// crossfaded over one partition); { dyn: [{ i, ch, spectral, shape, p }] }
// sets the dynamic bands (p: DynDetector parameters); 'stop' ends it.
// Out, about 30 times a second: { stats: [{ i, g, env, thr, avg, spec? }] }
// (spec: the dB per bin a spectral band applies now).
// Latency: fir (L / 2 + P - 128) + N - 128 samples.
import { FFT } from '../../fft.js';
import { DynDetector, dynGain, dynTimes, BLOCK, SPEC_OFFSET, SPEC_WIDTH, cutWidth } from './eq-dyn.js';

// a band acting on channel part ch with gain g, as a matrix on (L, R)
function chMat(ch, g, m) {
  switch (ch) {
    case 'left': m[0] = g; m[1] = 0; m[2] = 0; m[3] = 1; break;
    case 'right': m[0] = 1; m[1] = 0; m[2] = 0; m[3] = g; break;
    case 'mid': m[0] = m[3] = (g + 1) / 2; m[1] = m[2] = (g - 1) / 2; break;
    case 'side': m[0] = m[3] = (1 + g) / 2; m[1] = m[2] = (1 - g) / 2; break;
    default: m[0] = m[3] = g; m[1] = m[2] = 0;
  }
  return m;
}
const DB = Math.LN10 / 20;

class EqLinProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.alive = true;
    this.P = 0;
    this.dyn = [];
    this.n = 0;
    this.every = Math.round(sampleRate / 30);
    this.port.onmessage = e => {
      if (e.data === 'stop') this.alive = false;
      else if (e.data.dyn) this.setDyn(e.data.dyn);
      else this.setKernels(e.data);
    };
  }

  setKernels({ L, P, N, H, fir, paths }) {
    if (L !== this.L || P !== this.P || N !== this.N) {
      this.L = L;
      this.P = P;
      this.nPart = L / P;
      this.fft = new FFT(2 * P);
      const spec = () => ({ re: new Float64Array(P + 1), im: new Float64Array(P + 1) });
      this.fdl = [0, 1].map(() => Array.from({ length: this.nPart }, spec)); // per input channel
      this.pos = 0;
      this.prev = [new Float64Array(P), new Float64Array(P)];
      this.inBuf = [new Float64Array(P), new Float64Array(P)];
      this.inN = 0;
      // the FIR's output FIFO, P - 128 samples of silence first
      this.outQ = [new Float32Array(4 * P), new Float32Array(4 * P)];
      this.qr = 0;
      this.qw = P - 128;
      this.cur = null;
      this.next = null;
      this.re = new Float64Array(2 * P);
      this.im = new Float64Array(2 * P);
      this.acc = [spec(), spec()];
      this.accOld = [spec(), spec()];
      this.initDyn(N, H, fir);
    }
    const k = paths.map(([o, i, h]) => ({ o, i, parts: this.partition(h) }));
    if (!this.cur) this.cur = k;
    else this.next = k;
  }

  // ---------- stage 2: dynamic bands ----------

  initDyn(N, H, fir) {
    this.N = N;
    this.H = H;
    this.nb = N / 2 + 1;
    this.fir = fir;
    this.sfft = new FFT(N);
    this.win = new Float64Array(N);
    for (let n = 0; n < N; n++) this.win[n] = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / N);
    const f64 = () => new Float64Array(N);
    this.fIn = [f64(), f64()];   // the last N samples of the FIR's output
    this.dIn = [f64(), f64()];   // and of the detectors' input
    this.fill = 0;
    this.ola = [f64(), f64()];   // overlap-add
    this.fr = [f64(), f64()];
    this.fi = [f64(), f64()];
    this.dr = [f64(), f64()];
    this.di = [f64(), f64()];
    // the stage's output FIFO: H - 128 samples of silence first
    this.sq = [new Float32Array(2 * N), new Float32Array(2 * N)];
    this.sr = 0;
    this.sw = H - 128;
    // the EQ's input, to delay it by the FIR's latency
    let R = 1;
    while (R < fir + 1024) R *= 2;
    this.ring = [new Float32Array(R), new Float32Array(R)];
    this.rMask = R - 1;
    this.rw = 0;
    this.gm = [new Float64Array(this.nb), new Float64Array(this.nb), new Float64Array(this.nb), new Float64Array(this.nb)];
    this.tmp = [new Float64Array(128), new Float64Array(128), new Float64Array(128), new Float64Array(128)];
    this.io = [new Float64Array(128), new Float64Array(128), new Float64Array(128), new Float64Array(128)];
    this.mat = new Float64Array(4);
    for (const e of this.dyn) this.fitDyn(e);
  }

  setDyn(list) {
    const old = new Map(this.dyn.map(e => [e.i, e]));
    this.dyn = list.map(d => {
      let e = old.get(d.i);
      if (!e || e.ch !== d.ch || e.spectral !== d.spectral) e = { i: d.i, det: null };
      Object.assign(e, { ch: d.ch, spectral: d.spectral, shape: d.shape, p: d.p });
      if (!e.det) e.det = new DynDetector(sampleRate);
      e.det.set(d.p);
      if (this.N) this.fitDyn(e);
      return e;
    });
  }

  // per-band buffers for the stage's sizes
  fitDyn(e) {
    const nb = this.nb, H = this.H;
    if (!e.dB || e.dB.length !== nb) {
      e.dB = new Float64Array(nb);
      e.sm = new Float64Array(nb);
      e.env = new Float64Array(nb).fill(-120);
      e.gh = new Float64Array(this.N / BLOCK); // the gain per block (for the frame's center)
      e.gw = 0;
      e.g = 0;
      e.envS = -120;
      e.thrS = e.p.dyn.thr;
    }
    // a spectral band's envelopes run once per hop
    const t = dynTimes(e.p.band.freq, e.p.dyn), dt = H / sampleRate;
    e.kA = Math.exp(-dt / Math.max(dt / 3, t.atk / 1000));
    e.kR = Math.exp(-dt / (t.rel / 1000));
  }

  // the detectors' input for channel part ch, from the delayed L and R
  partOf(ch, l, r, len) {
    if (ch === 'left') return [l];
    if (ch === 'right') return [r];
    if (ch === 'stereo') return [l, r];
    const t = ch === 'mid' ? this.tmp[2] : this.tmp[3], s = ch === 'mid' ? 1 : -1;
    for (let n = 0; n < len; n++) t[n] = 0.5 * (l[n] + s * r[n]);
    return [t];
  }

  // one quantum through the dynamic stage: fo (the FIR's output), dl / dr
  // (the delayed input)
  dynamic(fo, dl, dr, len) {
    const N = this.N, H = this.H;
    for (const e of this.dyn) {
      if (e.spectral) continue;
      const xs = this.partOf(e.ch, dl, dr, len), m = e.gh.length;
      for (let i0 = 0; i0 < len; i0 += BLOCK) {
        e.gh[e.gw] = e.det.block(xs, i0, i0 + BLOCK);
        e.gw = (e.gw + 1) % m;
      }
      e.det.flush();
    }
    const at = N - H + this.fill;
    for (let c = 0; c < 2; c++) {
      this.fIn[c].set(fo[c].subarray(0, len), at);
      this.dIn[c].set((c ? dr : dl).subarray(0, len), at);
    }
    this.fill += len;
    if (this.fill >= H) {
      this.fill = 0;
      this.frame();
    }
  }

  frame() {
    const N = this.N, H = this.H, nb = this.nb, w = this.win, fft = this.sfft;
    for (let c = 0; c < 2; c++) {
      const re = this.fr[c], im = this.fi[c], x = this.fIn[c];
      for (let n = 0; n < N; n++) re[n] = x[n] * w[n];
      im.fill(0);
      fft.transform(re, im);
    }
    if (this.dyn.some(e => e.spectral)) {
      for (let c = 0; c < 2; c++) {
        const re = this.dr[c], im = this.di[c], x = this.dIn[c];
        for (let n = 0; n < N; n++) re[n] = x[n] * w[n];
        im.fill(0);
        fft.transform(re, im);
      }
    }
    // the gains per bin, a matrix on (L, R) from every band in order
    const [ga, gb, gc, gd] = this.gm;
    ga.fill(1); gb.fill(0); gc.fill(0); gd.fill(1);
    let any = false;
    const m = this.mat;
    for (const e of this.dyn) {
      if (e.shape.length !== nb) continue;
      const d = e.spectral ? this.spectralGains(e) : this.bandGains(e);
      if (!d) continue;
      any = true;
      for (let k = 0; k < nb; k++) {
        if (Math.abs(d[k]) < 1e-4) continue;
        chMat(e.ch, Math.exp(d[k] * DB), m);
        const A = ga[k], B = gb[k], C = gc[k], D = gd[k];
        ga[k] = m[0] * A + m[1] * C; gb[k] = m[0] * B + m[1] * D;
        gc[k] = m[2] * A + m[3] * C; gd[k] = m[2] * B + m[3] * D;
      }
    }
    if (any) {
      const [lr, rr] = this.fr, [li, ri] = this.fi;
      const apply = (j, k) => {
        const a = lr[j], b = li[j], c = rr[j], dd = ri[j];
        lr[j] = ga[k] * a + gb[k] * c; li[j] = ga[k] * b + gb[k] * dd;
        rr[j] = gc[k] * a + gd[k] * c; ri[j] = gc[k] * b + gd[k] * dd;
      };
      for (let k = 0; k < nb; k++) {
        apply(k, k);
        if (k && k < N / 2) apply(N - k, k);
      }
    }
    // back, windowed again, overlap-added (the windows' squares sum to 3)
    for (let c = 0; c < 2; c++) {
      const re = this.fr[c], im = this.fi[c], o = this.ola[c], q = this.sq[c], n2 = q.length;
      fft.transform(re, im, true);
      for (let n = 0; n < N; n++) o[n] += (re[n] * w[n]) / 3;
      for (let n = 0; n < H; n++) q[(this.sw + n) % n2] = o[n];
      o.copyWithin(0, H);
      o.fill(0, N - H);
      this.fIn[c].copyWithin(0, H);
      this.dIn[c].copyWithin(0, H);
    }
    this.sw = (this.sw + H) % this.sq[0].length;
  }

  // a band's dB per bin: its shape times its gain at the frame's center
  bandGains(e) {
    const m = e.gh.length, back = this.N / 2 / BLOCK;
    const g = (e.g = e.gh[(e.gw - 1 - back + 2 * m) % m]);
    e.envS = e.det.env;
    e.thrS = e.det.thr;
    if (Math.abs(g) < 1e-3) return null;
    const d = e.dB, s = e.shape;
    for (let k = 0; k < d.length; k++) d[k] = g * s[k];
    return d;
  }

  // a spectral band's dB per bin: per bin level, envelope, threshold
  spectralGains(e) {
    const nb = this.nb, N = this.N, s = e.shape, env = e.env, d = e.dB, dyn = e.p.dyn;
    const [lr, rr] = this.dr, [li, ri] = this.di, scale = 4 / N; // a sine of amplitude A reads A
    for (let k = 0; k < nb; k++) {
      let mag;
      switch (e.ch) {
        case 'left': mag = Math.hypot(lr[k], li[k]); break;
        case 'right': mag = Math.hypot(rr[k], ri[k]); break;
        case 'mid': mag = 0.5 * Math.hypot(lr[k] + rr[k], li[k] + ri[k]); break;
        case 'side': mag = 0.5 * Math.hypot(lr[k] - rr[k], li[k] - ri[k]); break;
        default: mag = Math.max(Math.hypot(lr[k], li[k]), Math.hypot(rr[k], ri[k]));
      }
      const lvl = 20 * Math.log10(mag * scale + 1e-12);
      env[k] = lvl + (env[k] - lvl) * (lvl > env[k] ? e.kA : e.kR);
    }
    // Auto: the neighbourhood's level (dB averages over SPEC_WIDTH octaves)
    const sum = e.sm;
    if (dyn.auto) {
      let acc = 0;
      for (let k = 0; k < nb; k++) { acc += env[k]; sum[k] = acc; }
    }
    const fine = dyn.fine ?? 50, half = Math.pow(2, SPEC_WIDTH / 2), inner = Math.pow(2, SPEC_WIDTH / 4);
    let best = -Infinity;
    for (let k = 0; k < nb; k++) {
      if (Math.abs(s[k]) < 0.02) { d[k] = 0; continue; }
      let thr = dyn.thr;
      if (dyn.auto) {
        // the flanks on either side, the bin's own middle left out (at
        // least the window's main lobe): a peak narrower than the middle
        // stands out by its full height, a wider one lifts its flanks too;
        // the two flanks averaged, so the spectrum's tilt is not a peak
        const iLo = Math.max(0, Math.min(k - 2, Math.floor(k / inner))), iHi = Math.min(nb - 1, Math.max(k + 2, Math.ceil(k * inner)));
        const oLo = Math.max(0, Math.min(iLo - 2, Math.floor(k / half))), oHi = Math.min(nb - 1, Math.max(iHi + 2, Math.ceil(k * half)));
        const seg = (a, b) => (b < a ? null : (sum[b] - (a ? sum[a - 1] : 0)) / (b - a + 1));
        const l = seg(oLo, iLo - 1), r = seg(iHi + 1, oHi);
        const base = l == null ? r : r == null ? l : (l + r) / 2;
        if (base != null) thr = Math.max(thr, base + SPEC_OFFSET);
      }
      d[k] = dynGain(env[k], thr, dyn.range) * s[k];
      if (env[k] - thr > best) { best = env[k] - thr; e.envS = env[k]; e.thrS = thr; }
    }
    // Each peak of the gains becomes a bell of the fineness' width (at half
    // its depth; never under ~1 bin, a tone's peak spans a few), as deep as
    // the peak; where bells meet, the deeper one counts. Then one pass of
    // smoothing (fewer artifacts, less time aliasing).
    // (the bell is symmetric in octaves; its half width at least 1.2 bins)
    const t = e.sm, half2 = cutWidth(fine) / 2, LN2 = Math.LN2, span = Math.pow(2, 2.6 * half2);
    t.fill(0);
    for (let j = 1; j < nb - 1; j++) {
      const a = Math.abs(d[j]);
      if (a < 0.05 || a < Math.abs(d[j - 1]) || a <= Math.abs(d[j + 1])) continue;
      const k0 = Math.max(0, Math.min(j - 4, Math.floor(j / span))), k1 = Math.min(nb - 1, Math.max(j + 4, Math.ceil(j * span)));
      for (let k = k0; k <= k1; k++) {
        const xo = Math.abs(Math.log2(Math.max(k, 0.5) / j)) / half2, xb = Math.abs(k - j) / 1.2;
        const x = Math.min(xo, xb), v = d[j] * Math.exp(-LN2 * x * x);
        if (Math.abs(v) > Math.abs(t[k])) t[k] = v;
      }
    }
    // kept within the band: faded out where its shape falls under half
    for (let k = 0; k < nb; k++) t[k] *= Math.min(1, Math.abs(s[k]) * 2);
    d[0] = t[0];
    d[nb - 1] = t[nb - 1];
    for (let k = 1; k < nb - 1; k++) d[k] = 0.25 * t[k - 1] + 0.5 * t[k] + 0.25 * t[k + 1];
    e.g = 0;
    for (let k = 0; k < nb; k++) if (Math.abs(d[k]) > Math.abs(e.g)) e.g = d[k];
    return Math.abs(e.g) < 1e-3 ? null : d;
  }

  // ---------- stage 1: the FIR ----------

  // the kernel's partitions, each as a half spectrum (P + 1 bins)
  partition(h) {
    const P = this.P, re = this.re, im = this.im, parts = [];
    for (let j = 0; j < this.nPart; j++) {
      re.fill(0);
      im.fill(0);
      for (let n = 0; n < P; n++) re[n] = h[j * P + n];
      this.fft.transform(re, im);
      parts.push({ re: re.slice(0, P + 1), im: im.slice(0, P + 1) });
    }
    return parts;
  }

  // multiply-accumulate kernels ks over the input history into acc
  mac(ks, acc) {
    const P = this.P, nP = this.nPart;
    for (const a of acc) { a.re.fill(0); a.im.fill(0); }
    for (const { o, i, parts } of ks) {
      const A = acc[o], fdl = this.fdl[i];
      for (let j = 0; j < nP; j++) {
        const X = fdl[(this.pos - j + nP) % nP], K = parts[j];
        const xr = X.re, xi = X.im, kr = K.re, ki = K.im, ar = A.re, ai = A.im;
        for (let b = 0; b <= P; b++) {
          ar[b] += xr[b] * kr[b] - xi[b] * ki[b];
          ai[b] += xr[b] * ki[b] + xi[b] * kr[b];
        }
      }
    }
  }

  // one block of P: input spectra into the delay line, convolve, out
  block() {
    const P = this.P, re = this.re, im = this.im;
    this.pos = (this.pos + 1) % this.nPart;
    for (let c = 0; c < 2; c++) {
      const prev = this.prev[c], cur = this.inBuf[c];
      for (let n = 0; n < P; n++) { re[n] = prev[n]; re[n + P] = cur[n]; }
      im.fill(0);
      this.fft.transform(re, im);
      const X = this.fdl[c][this.pos];
      X.re.set(re.subarray(0, P + 1));
      X.im.set(im.subarray(0, P + 1));
      prev.set(cur);
    }
    const fade = this.next;
    this.mac(this.cur, this.acc);
    if (fade) {
      for (let c = 0; c < 2; c++) { this.accOld[c].re.set(this.acc[c].re); this.accOld[c].im.set(this.acc[c].im); }
      this.mac(fade, this.acc);
    }
    for (let c = 0; c < 2; c++) {
      const y = fade ? [this.ifft(this.accOld[c]), this.ifft(this.acc[c])] : [this.ifft(this.acc[c])];
      const q = this.outQ[c], n2 = q.length;
      for (let n = 0; n < P; n++) {
        const v = fade ? y[0][n] + (y[1][n] - y[0][n]) * ((n + 0.5) / P) : y[0][n];
        q[(this.qw + n) % n2] = v;
      }
    }
    this.qw = (this.qw + P) % this.outQ[0].length;
    if (fade) {
      this.cur = fade;
      this.next = null;
    }
  }

  // inverse of a half spectrum; the second half of the result (overlap-save)
  ifft(A) {
    const P = this.P, re = this.re, im = this.im;
    for (let b = 0; b <= P; b++) { re[b] = A.re[b]; im[b] = A.im[b]; }
    for (let b = 1; b < P; b++) { re[2 * P - b] = A.re[b]; im[2 * P - b] = -A.im[b]; }
    this.fft.transform(re, im, true);
    return re.slice(P, 2 * P);
  }

  process(inputs, outputs) {
    const x = inputs[0], y = outputs[0];
    if (!this.cur || !y.length) {
      for (const c of y) c.fill(0);
      return this.alive;
    }
    const len = y[0].length, P = this.P;
    const [fo0, fo1, t0, t1] = this.io;
    // the input: into the FIR, and kept to be delayed for the detectors
    const mask = this.rMask;
    for (let c = 0; c < 2; c++) {
      const src = x[c] || x[0], buf = this.inBuf[c], ring = this.ring[c];
      for (let n = 0; n < len; n++) {
        const v = src ? src[n] : 0;
        buf[this.inN + n] = v;
        ring[(this.rw + n) & mask] = v;
      }
    }
    this.rw += len;
    this.inN += len;
    if (this.inN >= P) {
      this.inN = 0;
      this.block();
    }
    // the FIR's output for this quantum, and the input as delayed
    const n2 = this.outQ[0].length, d0 = this.rw - len - this.fir;
    for (let n = 0; n < len; n++) {
      fo0[n] = this.outQ[0][(this.qr + n) % n2];
      fo1[n] = this.outQ[1][(this.qr + n) % n2];
      t0[n] = this.ring[0][(d0 + n) & mask];
      t1[n] = this.ring[1][(d0 + n) & mask];
    }
    this.qr = (this.qr + len) % n2;
    this.dynamic([fo0, fo1], t0, t1, len);
    const s2 = this.sq[0].length;
    for (let c = 0; c < y.length; c++) {
      const q = this.sq[Math.min(c, 1)], out = y[c];
      for (let n = 0; n < len; n++) out[n] = q[(this.sr + n) % s2];
    }
    this.sr = (this.sr + len) % s2;
    if ((this.n += len) >= this.every && this.dyn.length) {
      this.n = 0;
      this.port.postMessage({
        stats: this.dyn.map(e => ({
          i: e.i, g: e.g || 0, env: e.envS, thr: e.thrS, avg: e.spectral ? null : e.det.avg,
          spec: e.spectral && e.dB ? Float32Array.from(e.dB) : null,
        })),
      });
    }
    return this.alive;
  }
}

registerProcessor('eqlin', EqLinProcessor);
