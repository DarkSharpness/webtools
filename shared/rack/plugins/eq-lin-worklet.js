// AudioWorklet processor 'eqlin': the linear-phase EQ's FIR kernels
// (eq-linear.js) as a uniformly partitioned convolution (overlap-save,
// FFT size 2P, kernels cut into L / P partitions). Two channels in and out.
//
// Messages: { L, P, paths: [[out, in, Float32Array(L)], ...] } sets the
// kernels (a new L or P starts over; new kernels of the same size are
// crossfaded over one block, so a band moves without clicks); 'stop' ends it.
// Latency: L / 2 (the kernels' center) + P - 128 (blocks larger than a render
// quantum are collected first).
import { FFT } from '../../fft.js';

class EqLinProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.alive = true;
    this.P = 0;
    this.port.onmessage = e => {
      if (e.data === 'stop') this.alive = false;
      else this.setKernels(e.data);
    };
  }

  setKernels({ L, P, paths }) {
    if (L !== this.L || P !== this.P) {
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
      // output FIFO, P - 128 samples of silence first
      this.outQ = [new Float32Array(4 * P), new Float32Array(4 * P)];
      this.qr = 0;
      this.qw = P - 128;
      this.cur = null;
      this.next = null;
      this.re = new Float64Array(2 * P);
      this.im = new Float64Array(2 * P);
      this.acc = [spec(), spec()];
      this.accOld = [spec(), spec()];
    }
    const k = paths.map(([o, i, h]) => ({ o, i, parts: this.partition(h) }));
    if (!this.cur) this.cur = k;
    else this.next = k;
  }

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
    for (let c = 0; c < 2; c++) {
      const src = x[c] || x[0], buf = this.inBuf[c];
      for (let n = 0; n < len; n++) buf[this.inN + n] = src ? src[n] : 0;
    }
    this.inN += len;
    if (this.inN >= P) {
      this.inN = 0;
      this.block();
    }
    const n2 = this.outQ[0].length;
    for (let c = 0; c < y.length; c++) {
      const q = this.outQ[Math.min(c, 1)], out = y[c];
      for (let n = 0; n < len; n++) out[n] = q[(this.qr + n) % n2];
    }
    this.qr = (this.qr + len) % n2;
    return this.alive;
  }
}

registerProcessor('eqlin', EqLinProcessor);
