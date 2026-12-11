// Linear-phase EQ: the FIR kernels for the static bands, designed on the
// main thread from the same magnitude responses the graph draws, run by the
// 'eqlin' AudioWorklet (eq-lin-worklet.js) as a partitioned convolution.
//
// Per frequency bin the bands are a 2x2 real matrix on (L, R): a stereo band
// is g I, a Left one diag(g, 1), Mid g on (L+R)/2 and Side g on (L-R)/2
// (see the matrices below), multiplied in band order. Each nonzero entry is
// a kernel: out o gets the input i through kernel (o, i). The kernel of a
// magnitude A(f) is zero-phase: the inverse FFT of A on L bins, centered
// and windowed (Blackman), so it is symmetric and delays by L / 2.
import { FFT } from '../../fft.js';
import { addResponse, bandSections } from './eq-design.js';

// Kernel lengths and STFT sizes of the dynamic stage (at 48 kHz; scaled
// with the rate), partition sizes.
export const LIN_RES = {
  low: { n: 2048, stft: 1024, label: '低' },
  mid: { n: 8192, stft: 2048, label: '中' },
  high: { n: 32768, stft: 4096, label: '高' },
};
// L: kernel length, P: partition, N / H: the dynamic stage's frame and hop
// (Hann windows, 8 frames over each sample). Latency (samples): the FIR's
// L / 2 + P - 128, then the frames' N - 128.
export function linSizes(res, fs) {
  const m = Math.max(1, Math.round(fs / 48000));
  const L = Math.min(LIN_RES[res].n * m, 131072);
  const P = Math.max(128, L / 64); // at most 64 partitions
  const N = LIN_RES[res].stft * m, H = N / 8;
  const fir = L / 2 + P - 128;
  return { L, P, N, H, fir, latency: fir + N - 128 };
}

// A dynamic band's shape on the dynamic stage's bins (N / 2 + 1): the dB it
// adds per dB of dynamic gain, (response at gain + r - response at gain) / r
// with r its range (exact at the full range; 1 dB while the range is 0).
export function dynShape(band, range, fs, N) {
  const nb = N / 2 + 1, freqs = new Float64Array(nb);
  for (let k = 0; k < nb; k++) freqs[k] = Math.max(1e-3, (k * fs) / N);
  const r = Math.abs(range) >= 0.1 ? range : 1;
  const at = g => {
    const out = new Float64Array(nb);
    const gain = Math.abs(g) < 1e-4 ? 1e-4 : g;
    addResponse(bandSections({ ...band, gain }, fs), freqs, fs, out);
    return out;
  };
  const a = at(band.gain), b = at(band.gain + r), shape = new Float32Array(nb);
  for (let k = 0; k < nb; k++) shape[k] = (b[k] - a[k]) / r;
  return shape;
}

const ffts = new Map();
const fftOf = n => {
  if (!ffts.has(n)) ffts.set(n, new FFT(n));
  return ffts.get(n);
};

// bands: [{ sections, ch }] (static, on), in order. Returns the kernels as
// [[o, i, Float32Array(L)], ...] (entries that are zero left out).
export function linKernels(bands, fs, L) {
  const nb = L / 2 + 1, freqs = new Float64Array(nb);
  for (let k = 0; k < nb; k++) freqs[k] = Math.max(1e-3, (k * fs) / L);
  // per bin: [a, b, c, d] for [[a, b], [c, d]]
  const a = new Float64Array(nb).fill(1), b = new Float64Array(nb), c = new Float64Array(nb), d = new Float64Array(nb).fill(1);
  const db = new Float64Array(nb);
  for (const band of bands) {
    db.fill(0);
    addResponse(band.sections, freqs, fs, db);
    for (let k = 0; k < nb; k++) {
      const g = Math.pow(10, db[k] / 20);
      // band matrix B, then M = B M
      let p, q, r, s;
      switch (band.ch) {
        case 'left': p = g; q = 0; r = 0; s = 1; break;
        case 'right': p = 1; q = 0; r = 0; s = g; break;
        case 'mid': p = s = (g + 1) / 2; q = r = (g - 1) / 2; break;
        case 'side': p = s = (1 + g) / 2; q = r = (1 - g) / 2; break;
        default: p = s = g; q = r = 0;
      }
      const A = a[k], B = b[k], Cc = c[k], D = d[k];
      a[k] = p * A + q * Cc; b[k] = p * B + q * D;
      c[k] = r * A + s * Cc; d[k] = r * B + s * D;
    }
  }
  const out = [];
  const zero = arr => arr.every(v => Math.abs(v) < 1e-9);
  for (const [o, i, m] of [[0, 0, a], [0, 1, b], [1, 0, c], [1, 1, d]]) {
    if (!zero(m)) out.push([o, i, kernelOf(m, L)]);
  }
  return out;
}

// Zero-phase kernel of magnitude m (L / 2 + 1 bins), centered, windowed.
function kernelOf(m, L) {
  const re = new Float64Array(L), im = new Float64Array(L);
  for (let k = 0; k <= L / 2; k++) {
    re[k] = m[k];
    if (k && k < L / 2) re[L - k] = m[k];
  }
  fftOf(L).transform(re, im, true);
  const h = new Float32Array(L);
  for (let n = 0; n < L; n++) {
    const v = re[(n + L / 2) % L]; // center at L / 2
    const w = 0.42 - 0.5 * Math.cos((2 * Math.PI * n) / L) + 0.08 * Math.cos((4 * Math.PI * n) / L);
    h[n] = v * w;
  }
  return h;
}
