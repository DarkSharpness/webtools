// EQ band filters as cascades of digital biquads ("second-order sections").
//
// A section is [b0, b1, b2, a1, a2] (a0 = 1); a first-order section has
// b2 = a2 = 0. All designs use the bilinear transform pre-warped at the
// band frequency, like the RBJ "Audio EQ Cookbook" filters (and Web Audio's
// BiquadFilterNode), and the slope of a band is the order of its analog
// prototype. Q is given as shown (FabFilter style): on cuts and shelves
// it is a resonance with 1 = none (Butterworth), i.e. the highest-Q
// section's Q times q (a 12 dB/oct cut at Q 1 has section Q 0.71).
//
// - Cuts (12..96 dB/oct, brickwall = 192): Butterworth, RBJ low/high-pass
//   sections plus one first-order section for odd multiples of 6 dB. The
//   resonance Q scales the section with the highest Q (1 = Butterworth).
// - Shelves (6..96 dB/oct): order-n Butterworth shelf (Holters & Zölzer,
//   "Parametric Higher-Order Shelving Filters", 2006): zeros and poles at
//   the Butterworth angles, on circles of radius g^(1/2n) and g^(-1/2n), so
//   the gain is g at one end, 1 at the other, sqrt(g) at the frequency. The
//   resonance Q scales the highest-Q pair, as for cuts; at Q 1 and 12
//   dB/oct this is exactly the RBJ shelf (S = 1). Above 1 the shelf
//   overshoots: a bump on one side of the frequency and a dip on the other.
// - Bell and notch (12..96 dB/oct): a shelf (bell) or Butterworth high-pass
//   (notch) prototype of order n = slope / 12, turned into a band filter by
//   p = Q (s/w0 + w0/s). At 12 dB/oct these are the RBJ peaking and notch
//   filters; higher orders keep the width at half the gain (Q) and make the
//   skirts steeper.
// - Band pass (6..96 dB/oct on each side): a Butterworth low-pass prototype
//   of order n = slope / 6, band-transformed (as the notch), so its -3 dB
//   edges are f / Q apart; scaled to exactly 0 dB at the frequency.
// - Tilt shelf (6..96 dB/oct): a high shelf of twice the gain, lowered by
//   the gain: -gain far below the frequency, +gain far above, 0 dB at it
//   (a seesaw around it); Q as on shelves.
// - Flat tilt: a straight line on the log-frequency axis through 0 dB at
//   the frequency, gain / FLAT_TILT_OCT dB per octave (so +-gain five
//   octaves away). A chain of first-order shelves half an octave apart,
//   each rising (or falling) by half an octave's worth, the classic
//   "pinking filter"; the step centers pre-warped so the line holds up to
//   near Nyquist. No Q, no slope.

export const BRICKWALL = 192;
export const CUT_SLOPES = [6, 12, 18, 24, 30, 36, 48, 72, 96, BRICKWALL];
export const SHELF_SLOPES = [6, 12, 18, 24, 30, 36, 48, 72, 96];
export const BAND_SLOPES = [12, 24, 36, 48, 72, 96];
export const BANDPASS_SLOPES = [6, 12, 18, 24, 36, 48, 72, 96];
export const FLAT_TILT_OCT = 5; // octaves from the frequency to where a flat tilt reaches its gain

// Q of each 2nd-order section of an order-n Butterworth filter, highest first.
export function butterworthQs(n) {
  const qs = [];
  for (let k = 1; k <= Math.floor(n / 2); k++) qs.push(1 / (2 * Math.sin(((2 * k - 1) * Math.PI) / (2 * n))));
  return qs;
}

// ---------- complex numbers {re, im} ----------
const C = (re, im = 0) => ({ re, im });
const mul = (a, b) => C(a.re * b.re - a.im * b.im, a.re * b.im + a.im * b.re);
const div = (a, b) => {
  const d = b.re * b.re + b.im * b.im;
  return C((a.re * b.re + a.im * b.im) / d, (a.im * b.re - a.re * b.im) / d);
};
const csqrt = a => {
  const r = Math.hypot(a.re, a.im);
  const re = Math.sqrt((r + a.re) / 2), im = Math.sqrt(Math.max(0, (r - a.re) / 2));
  return C(re, a.im < 0 ? -im : im);
};

// Roots of an order-n Butterworth polynomial scaled to radius r; the
// highest-Q pair's Q is multiplied by `res` (a Q below 0.5 gives two real
// roots).
function butterRoots(n, r, res = 1) {
  const roots = [];
  butterworthQs(n).forEach((q, k) => {
    if (!k) q *= res;
    const d = 1 / (4 * q * q) - 1;
    if (d >= 0) {
      const s = Math.sqrt(d);
      roots.push(C(r * (-1 / (2 * q) + s)), C(r * (-1 / (2 * q) - s)));
    } else {
      const s = Math.sqrt(-d);
      roots.push(C(-r / (2 * q), r * s), C(-r / (2 * q), -r * s));
    }
  });
  if (n % 2) roots.push(C(-r));
  return roots;
}

// Band transform of prototype roots: each root p gives the two roots of
// s^2 - (p / Q) s + 1 = 0 (s normalized to the band frequency).
function bandRoots(roots, q) {
  const out = [];
  for (const p of roots) {
    const h = C(p.re / (2 * q), p.im / (2 * q));
    const d = csqrt(C(h.re * h.re - h.im * h.im - 1, 2 * h.re * h.im));
    out.push(C(h.re + d.re, h.im + d.im), C(h.re - d.re, h.im - d.im));
  }
  return out;
}

// Digital sections of the analog filter k * prod(s - z) / prod(s - p)
// (s normalized to the frequency; as many zeros as poles), by the bilinear
// transform with K = tan(pi f / fs): s - r -> (1 - K r)(1 - d z^-1) with
// d = (1 + K r) / (1 - K r).
function sectionsFromRoots(zeros, poles, k, K) {
  let gain = C(k);
  const map = rs => rs.map(r => {
    const den = C(1 - K * r.re, -K * r.im);
    return { d: div(C(1 + K * r.re, K * r.im), den), den };
  });
  const dz = map(zeros), dp = map(poles);
  for (const z of dz) gain = mul(gain, z.den);
  for (const p of dp) gain = div(gain, p.den);
  // quadratics in z^-1: conjugate pairs (from the upper root), then reals
  // two by two (a last single real root gives a first-order section)
  const quads = ds => {
    const out = [], reals = [];
    for (const { d } of ds) {
      const tiny = 1e-9 * Math.max(1, Math.hypot(d.re, d.im));
      if (d.im > tiny) out.push([-2 * d.re, d.re * d.re + d.im * d.im]);
      else if (d.im >= -tiny) reals.push(d.re);
    }
    for (let i = 0; i < reals.length; i += 2) {
      out.push(i + 1 < reals.length ? [-(reals[i] + reals[i + 1]), reals[i] * reals[i + 1]] : [-reals[i], 0]);
    }
    return out;
  };
  const nq = quads(dz), dq = quads(dp);
  return nq.map((n, i) => {
    const g = i ? 1 : gain.re;
    return [g, g * n[0], g * n[1], dq[i][0], dq[i][1]];
  });
}

// RBJ low-pass or high-pass section with quality q.
function rbjPass(high, w0, q) {
  const cs = Math.cos(w0), al = Math.sin(w0) / (2 * q), a0 = 1 + al;
  const b0 = (high ? (1 + cs) : (1 - cs)) / 2 / a0, b1 = (high ? -(1 + cs) : 1 - cs) / a0;
  return [b0, b1, b0, (-2 * cs) / a0, (1 - al) / a0];
}

// Scale the sections (in place) to 0 dB at frequency f.
function unityAt(out, f, fs) {
  const at = addResponse(out, [f], fs, new Float64Array(1))[0];
  const g = Math.pow(10, -at / 20);
  for (const k of [0, 1, 2]) out[0][k] *= g;
  return out;
}

// Band pass of order 2n around the frequency (n = slope / 6), -3 dB edges
// f / q apart, 0 dB at f: n zeros at s = 0 and n at infinity (a far zero:
// z = -1 after the bilinear transform).
function bandPass(n, q, f, fs, K) {
  const zeros = [];
  for (let i = 0; i < n; i++) zeros.push(C(0), C(1e7 / K));
  return unityAt(sectionsFromRoots(zeros, bandRoots(butterRoots(n, 1), q), 1, K), f, fs);
}

// Sections for a band: { type, freq, gain (dB, scale applied), q, slope }.
// Returns [] for a band that does nothing (0 dB bell or shelf).
export function bandSections(b, fs) {
  const f = Math.min(b.freq, fs * 0.4999);
  const K = Math.tan((Math.PI * f) / fs);
  if (b.type === 'lowcut' || b.type === 'highcut') {
    const high = b.type === 'lowcut', n = b.slope / 6;
    const res = n > 1 && b.slope < BRICKWALL ? b.q : 1;
    const w0 = (2 * Math.PI * f) / fs;
    const out = butterworthQs(n).map((q, k) => rbjPass(high, w0, k ? q : q * res));
    if (n % 2) {
      const a1 = (K - 1) / (K + 1);
      out.push(high ? [1 / (1 + K), -1 / (1 + K), 0, a1, 0] : [K / (1 + K), K / (1 + K), 0, a1, 0]);
    }
    return out;
  }
  if (b.type === 'bandpass') return bandPass(b.slope / 6, b.q, f, fs, K);
  const g = Math.pow(10, b.gain / 20);
  if (b.type === 'notch') {
    const n = b.slope / 12;
    const zeros = [];
    for (let i = 0; i < n; i++) zeros.push(C(0, 1), C(0, -1));
    return sectionsFromRoots(zeros, bandRoots(butterRoots(n, 1), b.q), 1, K);
  }
  if (Math.abs(b.gain) < 1e-6) return [];
  if (b.type === 'bell') {
    const n = b.slope / 12, r = Math.pow(g, 1 / (2 * n));
    return sectionsFromRoots(bandRoots(butterRoots(n, r), b.q), bandRoots(butterRoots(n, 1 / r), b.q), 1, K);
  }
  if (b.type === 'flattilt') {
    // first-order steps half an octave apart from 2 Hz to near Nyquist,
    // each rising a / 2 dB (half an octave's worth): zero and pole a / 4 dB
    // either side of its center. Only the centers are pre-warped (each step
    // lands at its frequency); warping the roots one by one would stretch
    // the steps near Nyquist and bend the line up there.
    const a = b.gain / FLAT_TILT_OCT, h = Math.pow(10, a / 80);
    const zeros = [], poles = [];
    for (let fc = 2; fc < fs * 0.495; fc *= Math.SQRT2) {
      const wc = Math.tan((Math.PI * fc) / fs) / K;
      zeros.push(C(-wc / h));
      poles.push(C(-wc * h));
    }
    return unityAt(sectionsFromRoots(zeros, poles, 1, K), f, fs);
  }
  const n = b.slope / 6, res = n > 1 ? b.q : 1;
  if (b.type === 'tiltshelf') {
    // a high shelf of 2 x gain, times -gain: -gain low, +gain high
    const r = Math.pow(1 / (g * g), 1 / (2 * n));
    return sectionsFromRoots(butterRoots(n, r, res), butterRoots(n, 1 / r, res), g, K);
  }
  // shelves: high shelf of gain g = g * low shelf of gain 1/g
  const lo = b.type === 'lowshelf', r = Math.pow(lo ? g : 1 / g, 1 / (2 * n));
  return sectionsFromRoots(butterRoots(n, r, res), butterRoots(n, 1 / r, res), lo ? 1 : g, K);
}

// Listen (solo) filter for a band: what the band acts on, with steep skirts
// so little else leaks through. Bell and notch: a Butterworth band-pass of
// order 2 * LISTEN_ORDER whose -3 dB edges are the band's own (f / Q wide),
// 6 * LISTEN_ORDER dB/oct on each side; shelves and cuts: a Butterworth
// low- or high-pass of order LISTEN_ORDER at the band's frequency. (A plain
// 2nd-order band-pass falls only 6 dB/oct: at Q 30, a loud octave away is
// still heard 33 dB down.)
export const LISTEN_ORDER = 2;
export function listenSections(b, fs) {
  const f = Math.min(b.freq, fs * 0.4999);
  const K = Math.tan((Math.PI * f) / fs), n = LISTEN_ORDER;
  if (b.type === 'bell' || b.type === 'notch' || b.type === 'bandpass') return bandPass(n, b.q, f, fs, K);
  // tilts: the side they raise (the low side when the gain is negative)
  const tilt = b.type === 'tiltshelf' || b.type === 'flattilt';
  const high = b.type === 'highshelf' || b.type === 'highcut' || (tilt && b.gain >= 0), w0 = (2 * Math.PI * f) / fs;
  return butterworthQs(n).map(q => rbjPass(high, w0, q));
}

// Add the sections' response in dB at `freqs` (Hz) into `total`.
export function addResponse(sections, freqs, fs, total) {
  for (let k = 0; k < freqs.length; k++) {
    const w = (2 * Math.PI * freqs[k]) / fs, c1 = Math.cos(w), s1 = Math.sin(w);
    const c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
    let db = 0;
    for (const [b0, b1, b2, a1, a2] of sections) {
      // e^{-jw}: cos w - j sin w
      const nr = b0 + b1 * c1 + b2 * c2, ni = -(b1 * s1 + b2 * s2);
      const dr = 1 + a1 * c1 + a2 * c2, di = -(a1 * s1 + a2 * s2);
      db += 10 * Math.log10((nr * nr + ni * ni) / (dr * dr + di * di));
    }
    total[k] += db;
  }
  return total;
}
