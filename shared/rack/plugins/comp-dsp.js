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
  hpf: { min: 20, max: 2000, def: 20 },     // Hz, side-chain high-pass (20 = off)
  lpf: { min: 1000, max: 20000, def: 20000 }, // Hz, side-chain low-pass (20000 = off)
};
export const RATIO_INF = P.ratio.max;
export const DRY_OFF = P.dry.min;
export const HPF_OFF = P.hpf.min;
export const LPF_OFF = P.lpf.max;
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
