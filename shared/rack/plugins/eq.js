// Parametric EQ: each band a cascade of biquads (designs in eq-design.js,
// RBJ "Audio EQ Cookbook" filters at 12 dB/oct) on the 'sos' AudioWorklet
// (shared/sos.js).
//
// Signal: input -> enabled bands in order -> output gain -> stereo matrix
// (a gain for each of L and R, or of M and S) -> output.
// While a band is listened to (solo), input -> that band's region -> output
// gain instead. Analysers tap the input (pre) and the output gain (post).
//
// Editing, on the graph:
//   double-click empty space   add a band there (Low Cut below 50 Hz, High
//                              Cut above 10 kHz, else Bell);
//                              near the 0 dB line a dot shows the band would
//                              start at exactly 0 dB
//   drag a node                (gain snaps to 0 dB near the line, except
//                              with Shift)
//   drag a node                frequency and gain; Shift for fine moves
//   mouse wheel on a node      Q (bandwidth; resonance on shelves), Shift
//                              for fine; on a cut, its slope
//   drag a cut's node up/down  its resonance (Q)
//   Alt+click a node           reset its gain to 0 dB
//   right-click a node, Delete remove it
// Listen (headphones, in the info box and the panel) works while held;
// dragging sideways while holding sweeps the frequency.
// The panel below edits the selected band (knobs, type, on/off, listen);
// the keyboard under the graph shows the notes and a marker per band (drag
// a marker sideways to move the band); double-click a key to add a band at
// that note. Frequencies can be typed in Hz (440, 1.5k) or as a
// note with cents (G5+10, Bb3 −20).
//
// Every type has a slope: cuts 6..96 dB/octave and "brickwall", shelves
// 6..96, bell and notch 12..96 (steeper skirts, same width). On cuts and
// shelves Q is a resonance (1 = none); on bell and notch, the width. Q
// defaults to 1 everywhere (as in FabFilter Pro-Q).

import { Plugin, dbToGain } from '../plugin.js';
import { paramRow } from '../param-plugin.js';
import { el } from '../../dom.js';
import { rateScale } from '../../audio.js';
import { createSos } from '../../sos.js';
import { BRICKWALL, CUT_SLOPES, SHELF_SLOPES, BAND_SLOPES, bandSections, addResponse, listenSections } from './eq-design.js';
import { isFine, knob, onEdit, onReset, promptNumber, resizeHandle } from '../../controls.js';
import { icon, iconButton } from '../../icons.js';

// Shown frequency range; bands go up to just below Nyquist (this.fHi).
const F_MIN = 15, F_MAX = 30000;
// Double-clicking adds a cut below/above these, else a bell.
const CUT_LO = 50, CUT_HI = 10000;
const typeAt = f => (f < CUT_LO ? 'lowcut' : f > CUT_HI ? 'highcut' : 'bell');
const Q_MIN = 0.1, Q_MAX = 30;
const GAIN_MAX = 30;
const MAX_BANDS = 16;
const RANGES = [6, 12, 18, 30];
// Graph height and global-output width in px: adjustable, saved (null =
// default). The minimums keep the EQ usable.
const GRAPH_H = { min: 180, max: 1200, def: 400 };
const OUT_W = { min: 260, def: 380 };
const PANEL_MIN = 420; // band panel width the split leaves at least
// Output gains in dB; the minimum means silence.
const OUT_MIN = -60, OUT_MAX = 24;
const outGain = db => (db <= OUT_MIN ? 0 : dbToGain(db));
const SPEC_TOP = 0, SPEC_BOTTOM = -90;   // spectrum dB shown, top to bottom
const SPEC_TILT = 4.5;                   // dB per octave, pivot at 1 kHz

// Band types: what a band has (gain; Q and its default) and its slopes.
const Q_DEF = 1; // every type: a plain bell / notch width, no resonance
export const TYPES = {
  // labels in English on purpose (the usual names in audio software)
  bell:      { label: 'Bell', gain: true, slopes: BAND_SLOPES },
  lowshelf:  { label: 'Low Shelf', gain: true, slopes: SHELF_SLOPES, res: true },
  highshelf: { label: 'High Shelf', gain: true, slopes: SHELF_SLOPES, res: true },
  lowcut:    { label: 'Low Cut', gain: false, slopes: CUT_SLOPES, res: true, cut: true },
  highcut:   { label: 'High Cut', gain: false, slopes: CUT_SLOPES, res: true, cut: true },
  notch:     { label: 'Notch', gain: false, slopes: BAND_SLOPES },
};

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

const slopeText = s => (s === BRICKWALL ? '砖墙' : s + ' dB/oct');
// The allowed slope of a type nearest to s (12 when s is not a number).
const fitSlope = (type, s) => {
  const list = TYPES[type].slopes;
  s = Number.isFinite(+s) ? +s : 12;
  return list.reduce((a, b) => (Math.abs(b - s) < Math.abs(a - s) ? b : a));
};
// Whether Q does anything: a resonance needs a 2nd-order section (not
// 6 dB/oct, and not on brickwall cuts); width always does.
const resonant = b => !TYPES[b.type].res || (b.slope > 6 && b.slope < BRICKWALL);

// Short form for labels: 50, 500, 1k, 1.5k, 10k (no trailing zeros).
const fmtFreq = f => (f >= 1000 ? +(f / 1000).toFixed(f >= 10000 ? 1 : 2) + 'k' : Math.round(f) + '');
// Readouts and typing: always Hz, 5 significant digits (20.000, 89.123,
// 136.40, 1234.5, 12345 Hz).
const fmtHz = f => f.toPrecision(5) + ' Hz';
const fmtDb = db => (Math.abs(db) < 0.05 ? '0.0' : (db > 0 ? '+' : '−') + Math.abs(db).toFixed(1)) + ' dB';

// Notes, middle C = C4, tuned to a reference A4 (default 440 Hz). The
// reference is a site-wide preference (`webtools.tuning`); every EQ on the
// page follows a change (event 'webtools-tuning').
const TUNING_KEY = 'webtools.tuning';
export const A4_MIN = 400, A4_MAX = 480, A4_DEF = 440;
let A4 = (() => {
  try {
    const v = JSON.parse(localStorage.getItem(TUNING_KEY))?.a4;
    return Number.isFinite(v) ? clamp(v, A4_MIN, A4_MAX) : A4_DEF;
  } catch {
    return A4_DEF;
  }
})();
export function setA4(hz) {
  A4 = Math.round(clamp(hz, A4_MIN, A4_MAX) * 100) / 100;
  if (A4 === A4_DEF) localStorage.removeItem(TUNING_KEY);
  else localStorage.setItem(TUNING_KEY, JSON.stringify({ a4: A4 }));
  dispatchEvent(new Event('webtools-tuning'));
}
const NOTES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const BLACK = new Set([1, 3, 6, 8, 10]);
const midiOf = f => 69 + 12 * Math.log2(f / A4);
const freqOf = m => A4 * Math.pow(2, (m - 69) / 12);
const noteName = m => NOTES[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1);
// "C#3 −28": nearest note and the offset in cents.
export function noteText(f) {
  const m = midiOf(f), r = Math.round(m), c = Math.round((m - r) * 100);
  return noteName(r) + (c ? ` ${c > 0 ? '+' : '−'}${Math.abs(c)}` : '');
}

// Parse a typed frequency: Hz ("440", "1.5k", "2 kHz") or a note with
// optional cents ("G5+10", "Bb3 −20", "C#4", "C-1"). NaN if neither.
export function parseFreq(text) {
  const s = String(text).trim().replace(/[−–]/g, '-').replace(/♯/g, '#').replace(/♭/g, 'b');
  let m = s.match(/^(\d+(?:\.\d*)?|\.\d+)\s*(k|khz|hz)?$/i);
  if (m) return +m[1] * (m[2] && m[2][0].toLowerCase() === 'k' ? 1000 : 1);
  m = s.match(/^([a-g])\s*(#|b)?\s*(-?\d+)\s*(?:([+-])\s*(\d+(?:\.\d*)?)\s*(?:c|ct|cents?)?)?$/i);
  if (!m) return NaN;
  const semis = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 }[m[1].toLowerCase()] + (m[2] === '#' ? 1 : m[2] ? -1 : 0);
  const cents = m[4] ? (m[4] === '-' ? -1 : 1) * +m[5] : 0;
  return freqOf((+m[3] + 1) * 12 + semis + cents / 100);
}

// Which part of the stereo signal a band filters; the rest passes as is.
// Labels stay in English on purpose (the usual names in audio software).
export const CHANNELS = [
  ['left', 'Left', '只处理左声道'],
  ['right', 'Right', '只处理右声道'],
  ['stereo', 'Stereo', '处理两个声道'],
  ['mid', 'Mid', '只处理中：M = (L + R) / 2，在左右声道都是 +M'],
  ['side', 'Side', '只处理侧：S = (L − R) / 2，在左声道是 +S、右声道是 −S'],
];
const CH_IDS = CHANNELS.map(c => c[0]);
const CH_MARK = { left: 'L', right: 'R', mid: 'M', side: 'S' };

// While listening, the graph shades what the listen filter removes on a dB
// scale down to this floor (a linear scale would show -20 dB, clearly
// audible, as almost fully removed).
const LISTEN_FLOOR = -48;

export class EqPlugin extends Plugin {
  static id = 'eq';
  static viewKeys = ['range', 'graphH', 'outW']; // not part of presets
  static label = '参数均衡器';

  constructor(ctx) {
    super(ctx);
    this.bands = [];          // { type, freq, gain, q, on, slope, ch }
    this.stages = [];         // per band: filter nodes in series, wrapped
                              // by bandUnit() with .input/.output
    this.out = ctx.createGain();
    this.out.gain.value = 1; // unity; the output gains are in the matrix
    this.range = 12;
    this.selected = -1;
    this.fHi = Math.min(F_MAX, Math.floor(ctx.sampleRate * 0.49)); // band max, below Nyquist
    this.solo = -1;           // band being listened to (not saved)
    this.soloNode = createSos(ctx); // listen filter (listenSections)
    this.pre = this.analyser();
    this.post = this.analyser();
    this.input.connect(this.pre);
    this.mode = 'lr';         // output gains act on L/R or M/S
    this.gainA = 0;           // dB, L or M
    this.gainB = 0;           // dB, R or S
    this.link = true;         // the two gains move together
    this.scale = 100;         // gain scale, -200..200 %
    this.graphH = null;       // px, null = default
    this.outW = null;         // px, null = default
    this.matrix = this.stereoMatrix();
    this.applyMatrix();
    this.out.connect(this.matrix.input);
    this.matrix.output.connect(this.post);
    this.matrix.output.connect(this.output);
    this.rewire();
  }

  // out = M * in for stereo signals, M = [[ll, rl], [lr, rr]].
  stereoMatrix() {
    const ctx = this.ctx;
    const input = ctx.createGain();
    input.channelCount = 2;
    input.channelCountMode = 'explicit';
    input.channelInterpretation = 'speakers'; // mono -> both channels
    const split = ctx.createChannelSplitter(2), output = ctx.createChannelMerger(2);
    input.connect(split);
    const g = {};
    for (const [name, from, to] of [['ll', 0, 0], ['rl', 1, 0], ['lr', 0, 1], ['rr', 1, 1]]) {
      g[name] = ctx.createGain();
      split.connect(g[name], from);
      g[name].connect(output, 0, to);
    }
    return { input, output, g };
  }

  // Output gains: L and R, or M and S (M = (L+R)/2, S = (L-R)/2).
  applyMatrix() {
    const a = outGain(this.gainA), b = outGain(this.gainB); // L (M), R (S)
    const { g } = this.matrix;
    let m;
    if (this.mode === 'lr') m = { ll: a, rl: 0, lr: 0, rr: b };
    else {
      // L = M + S, R = M - S with M = (L+R)/2, S = (L-R)/2
      const gm = a, gs = b;
      m = { ll: (gm + gs) / 2, rl: (gm - gs) / 2, lr: (gm - gs) / 2, rr: (gm + gs) / 2 };
    }
    for (const k in m) g[k].gain.value = m[k];
  }

  analyser() {
    const a = this.ctx.createAnalyser();
    a.fftSize = Math.min(32768, 8192 * rateScale(this.ctx)); // same resolution at any rate
    a.smoothingTimeConstant = 0.8;
    return a;
  }

  // ---------- state ----------

  getState() {
    return {
      bands: this.bands.map(b => ({ ...b })), range: this.range,
      mode: this.mode, gainA: this.gainA, gainB: this.gainB, link: this.link, scale: this.scale,
      graphH: this.graphH, outW: this.outW, v: 3,
    };
  }

  setState(s) {
    // before the bands: tuning them reads the gain scale
    this.mode = s.mode === 'ms' ? 'ms' : 'lr';
    if (Number.isFinite(s.gainA) || Number.isFinite(s.gainB)) {
      this.gainA = clamp(+s.gainA || 0, OUT_MIN, OUT_MAX);
      this.gainB = clamp(+s.gainB || 0, OUT_MIN, OUT_MAX);
    } else {
      // older state: one output gain plus a balance (-100..100 %)
      const out = +s.output || 0, p = clamp(+s.balance || 0, -100, 100) / 100;
      const db = g => (g > 0 ? 20 * Math.log10(g) : -Infinity);
      this.gainA = clamp(out + db(p > 0 ? 1 - p : 1), OUT_MIN, OUT_MAX);
      this.gainB = clamp(out + db(p < 0 ? 1 + p : 1), OUT_MIN, OUT_MAX);
    }
    this.link = s.link !== false;
    this.scale = s.scale == null || !Number.isFinite(+s.scale) ? 100 : clamp(+s.scale, -200, 200);
    this.graphH = Number.isFinite(s.graphH) ? clamp(s.graphH, GRAPH_H.min, GRAPH_H.max) : null;
    this.outW = Number.isFinite(s.outW) ? Math.max(OUT_W.min, s.outW) : null;
    // v1: shelves had no Q (it was kept but did nothing); v1-v2: the
    // resonance of cuts and shelves was in plain section Q (0.71 = none),
    // now 1 = none
    const v = s.v >= 2 ? s.v : 1;
    const loadQ = b => {
      const q = +b.q || Q_DEF;
      if (!TYPES[b.type].res || v >= 3) return q;
      return v === 1 && b.type !== 'lowcut' && b.type !== 'highcut' ? Q_DEF : q * Math.SQRT2;
    };
    this.bands = (s.bands || []).filter(b => TYPES[b.type]).slice(0, MAX_BANDS).map(b => ({
      type: b.type,
      freq: clamp(+b.freq || 1000, F_MIN, this.fHi),
      gain: clamp(+b.gain || 0, -GAIN_MAX, GAIN_MAX),
      q: clamp(loadQ(b), Q_MIN, Q_MAX),
      on: b.on !== false,
      slope: fitSlope(b.type, b.slope),
      ch: CH_IDS.includes(b.ch) ? b.ch : 'stereo',
    }));
    for (const st of this.stages) this.dropStages(st);
    this.stages = this.bands.map(b => this.makeStages(b));
    this.applyMatrix();
    this.range = RANGES.includes(s.range) ? s.range : 12;
    this.selected = -1;
    this.solo = -1;
    this.rewire();
    this.refresh(true);
  }

  // ---------- audio ----------

  dispose() {
    for (const st of this.stages) this.dropStages(st);
    super.dispose();
  }

  // Reconnect the chain after bands were added, removed or toggled, or a
  // band's filter nodes were replaced.
  rewire() {
    this.input.disconnect();
    this.input.connect(this.pre);
    for (const st of this.stages) st.output.disconnect();
    this.soloNode.output.disconnect();
    for (const n of this.soloExtra || []) n.disconnect();
    this.soloExtra = [];
    if (this.solo >= 0) {
      this.applySolo();
      this.soloRoute(this.bands[this.solo].ch);
      return;
    }
    let node = this.input;
    this.bands.forEach((b, i) => {
      if (!b.on) return;
      node.connect(this.stages[i].input);
      node = this.stages[i].output;
    });
    node.connect(this.out);
  }

  // Wrap a band's filter so it acts on one part of the signal: both
  // channels, L or R only (splitter/merger), or M or S only (M = (L+R)/2,
  // S = (L-R)/2, then L = M+S, R = M-S). Sets st.input, st.output and
  // st.extra (the routing nodes).
  bandUnit(st, ch) {
    const first = st.sos.input, last = st.sos.output;
    st.extra = [];
    if (ch === 'stereo') {
      st.input = first;
      st.output = last;
      return st;
    }
    const ctx = this.ctx;
    const gain = v => {
      const g = ctx.createGain();
      g.gain.value = v;
      st.extra.push(g);
      return g;
    };
    const input = gain(1);
    input.channelCount = 2;
    input.channelCountMode = 'explicit';
    input.channelInterpretation = 'speakers'; // mono -> both channels
    const split = ctx.createChannelSplitter(2), merge = ctx.createChannelMerger(2);
    st.extra.push(split, merge);
    input.connect(split);
    if (ch === 'left' || ch === 'right') {
      const k = ch === 'left' ? 0 : 1;
      split.connect(first, k);
      last.connect(merge, 0, k);
      split.connect(merge, 1 - k, 1 - k);
    } else {
      const m = gain(1), sd = gain(1), neg = gain(-1);
      split.connect(gain(0.5), 0).connect(m);
      split.connect(gain(0.5), 1).connect(m);
      split.connect(gain(0.5), 0).connect(sd);
      split.connect(gain(-0.5), 1).connect(sd);
      let mOut = m, sOut = sd;
      if (ch === 'mid') { m.connect(first); mOut = last; } else { sd.connect(first); sOut = last; }
      mOut.connect(merge, 0, 0);
      mOut.connect(merge, 0, 1);
      sOut.connect(merge, 0, 0);
      sOut.connect(neg).connect(merge, 0, 1);
    }
    st.input = input;
    st.output = merge;
    return st;
  }

  dropStages(st) {
    st.sos.stop();
    for (const n of st.extra) n.disconnect();
  }

  // A band's filter: { sos, sections, ch, input, output, extra }.
  makeStages(b) {
    const st = { sos: createSos(this.ctx), ch: b.ch };
    this.tune(st, b);
    return this.bandUnit(st, b.ch);
  }

  // Compute and set the band's sections (gain scale applied).
  tune(st, b) {
    const gain = TYPES[b.type].gain ? (b.gain * this.scale) / 100 : 0;
    st.sections = bandSections({ ...b, gain }, this.ctx.sampleRate);
    st.sos.set(st.sections);
  }

  // Listening to a band: only the part of the signal it works on, through
  // the listen filter, as it sits in the stereo signal: Left / Right on
  // their side (the other is silent), Mid on both sides, Side as L = S,
  // R = -S (out of phase, so it sounds hollow and cancels on a mono speaker;
  // as in FabFilter Pro-Q).
  soloRoute(ch) {
    const ctx = this.ctx, { input: n, output: nOut } = this.soloNode, extra = this.soloExtra;
    const node = (make) => { const x = make(); extra.push(x); return x; };
    const gain = (v, mono) => node(() => {
      const g = ctx.createGain();
      g.gain.value = v;
      if (mono) { g.channelCount = 1; g.channelCountMode = 'explicit'; }
      return g;
    });
    if (ch === 'stereo') {
      this.input.connect(n);
      nOut.connect(this.out);
      return;
    }
    // the input as two channels (a mono source plays on both)
    const in2 = gain(1);
    in2.channelCount = 2;
    in2.channelCountMode = 'explicit';
    in2.channelInterpretation = 'speakers';
    this.input.connect(in2);
    const split = node(() => ctx.createChannelSplitter(2));
    in2.connect(split);
    if (ch === 'left' || ch === 'right') {
      const k = ch === 'left' ? 0 : 1, merge = node(() => ctx.createChannelMerger(2));
      split.connect(n, k);
      nOut.connect(merge, 0, k);
      merge.connect(this.out);
      return;
    }
    // M = (L + R) / 2, S = (L - R) / 2, decoded back as they sit in the
    // stereo signal: M on both sides, S as +S left and -S right
    const sum = gain(1, true);
    split.connect(gain(0.5), 0).connect(sum);
    split.connect(gain(ch === 'mid' ? 0.5 : -0.5), 1).connect(sum);
    sum.connect(n);
    const both = node(() => ctx.createChannelMerger(2));
    nOut.connect(both, 0, 0);
    if (ch === 'mid') nOut.connect(both, 0, 1);
    else nOut.connect(gain(-1)).connect(both, 0, 1);
    both.connect(this.out);
  }

  applySolo() {
    this.soloSections = listenSections(this.bands[this.solo], this.ctx.sampleRate);
    this.soloNode.set(this.soloSections);
  }

  setType(i, type) {
    const b = this.bands[i];
    b.type = type;
    b.slope = fitSlope(type, b.slope);
    if (!TYPES[type].gain) b.gain = 0;
    this.updateBand(i);
    this.changed();
  }

  setChannel(i, ch) {
    this.bands[i].ch = ch;
    this.updateBand(i);
    this.changed();
  }

  toggleBand(i) {
    this.bands[i].on = !this.bands[i].on;
    this.rewire();
    this.refresh(false);
    this.changed();
  }

  // Listen to band i alone, or stop with -1.
  setSolo(i) {
    if (i === this.solo) return;
    this.solo = i;
    this.rewire();
    this.refresh(false);
  }

  // A band's parameters changed (not its on/off or the band list).
  updateBand(i) {
    const b = this.bands[i];
    if (this.stages[i].ch === b.ch) {
      this.tune(this.stages[i], b);
      if (i === this.solo) this.applySolo();
    } else {
      this.dropStages(this.stages[i]);
      this.stages[i] = this.makeStages(b);
      this.rewire();
    }
    this.refresh(false);
  }

  addBand(type, freq, gain) {
    if (this.bands.length >= MAX_BANDS) return -1;
    const q = Q_DEF;
    const b = { type, freq: clamp(freq, F_MIN, this.fHi), gain: TYPES[type].gain ? gain : 0, q, on: true, slope: 12, ch: 'stereo' };
    this.bands.push(b);
    this.stages.push(this.makeStages(b));
    this.selected = this.bands.length - 1;
    this.rewire();
    this.refresh(true);
    this.changed();
    return this.selected;
  }

  removeBand(i) {
    this.bands.splice(i, 1);
    this.dropStages(this.stages.splice(i, 1)[0]);
    if (this.selected === i) this.selected = -1;
    else if (this.selected > i) this.selected--;
    if (this.solo === i) this.solo = -1;
    else if (this.solo > i) this.solo--;
    this.recent = this.hover = -1;
    this.rewire();
    this.refresh(true);
    this.changed();
  }

  // Add band i's response in dB at `freqs` into `total`.
  bandResponse(i, freqs, total) {
    return addResponse(this.stages[i].sections, freqs, this.ctx.sampleRate, total);
  }

  // Total response in dB at the given frequencies (bands that are on).
  response(freqs) {
    const total = new Float32Array(freqs.length);
    this.bands.forEach((b, i) => {
      if (b.on) this.bandResponse(i, freqs, total);
    });
    // the output gains shift the curve by the louder of the two (exact when
    // they are equal; a lowered or silenced side leaves it in place)
    const out = Math.max(this.gainA, this.gainB);
    for (let k = 0; k < freqs.length; k++) total[k] += out;
    return total;
  }

  // ---------- UI ----------

  mount(root) {
    this.ui = {};
    const box = el('div', 'eq');

    const top = el('div', 'eq-top');
    const range = el('select');
    for (const r of RANGES) {
      const o = el('option', null, `±${r} dB`);
      o.value = r;
      range.appendChild(o);
    }
    range.value = this.range;
    range.onchange = () => { this.range = +range.value; this.changed(); };
    const lab = (text, ...kids) => {
      const l = el('label', 'eq-ctl');
      l.append(el('span', 'param-label', text), ...kids);
      return l;
    };
    // reference pitch: double-click (or right-click) to type, Alt+click resets
    const a4 = el('output', 'eq-a4');
    a4.title = '基准音高（双击输入，Alt+单击恢复 440 Hz）：琴键、音名和对齐都按它计算';
    const showA4 = () => { a4.textContent = (+A4.toFixed(2)) + ' Hz'; };
    showA4();
    onEdit(a4, () => promptNumber(a4, A4, {
      min: A4_MIN, max: A4_MAX, step: 0.01, cover: true, unit: 'Hz', onCommit: v => setA4(v),
    }));
    onReset(a4, () => setA4(A4_DEF));
    this.onTuning = () => {
      showA4();
      if (this.selected >= 0) this.fillPanel();
      this.refresh(false);
    };
    addEventListener('webtools-tuning', this.onTuning);
    const a4Lab = lab('A4 =', a4);
    a4Lab.classList.add('tight');
    top.append(lab('显示范围', range), a4Lab,
      el('span', 'eq-help', '双击添加频段（也可双击琴键）· 拖动调整 · 滚轮改 Q（切除为斜率）· Alt+单击增益归零 · 右键删除'));
    box.appendChild(top);

    const wrap = el('div', 'eq-graph');
    const canvas = el('canvas');
    canvas.tabIndex = 0;
    wrap.appendChild(canvas);
    box.appendChild(wrap);
    const tip = this.buildTip();
    wrap.appendChild(tip);
    if (this.graphH) wrap.style.height = this.graphH + 'px';
    const keys = el('canvas', 'eq-keys');
    box.appendChild(keys);
    // height handle under the keyboard
    const vres = el('div', 'eq-vresize');
    vres.title = '拖动调整图的高度；双击输入，Alt+单击恢复默认';
    box.appendChild(vres);
    resizeHandle(vres, {
      axis: 'y', min: GRAPH_H.min, max: () => GRAPH_H.max, def: GRAPH_H.def,
      get: () => wrap.clientHeight,
      set: h => { wrap.style.height = h + 'px'; },
      commit: h => {
        this.graphH = h === GRAPH_H.def ? null : h;
        if (!this.graphH) wrap.style.height = '';
        this.changed();
      },
    });

    const bottom = el('div', 'eq-bottom');
    const panel = el('div', 'eq-panel');
    const out = this.buildOutput();
    if (this.outW) out.style.flexBasis = this.outW + 'px';
    // divider between the band panel and the global output: drag to share
    // the width (dragging left widens the output)
    const split = el('div', 'eq-split');
    split.title = '拖动调整左右宽度；双击输入，Alt+单击恢复默认';
    resizeHandle(split, {
      axis: 'x', sign: -1, min: OUT_W.min, def: OUT_W.def,
      max: () => Math.max(OUT_W.min, bottom.clientWidth - PANEL_MIN),
      get: () => out.getBoundingClientRect().width,
      set: w => { out.style.flexBasis = w + 'px'; },
      commit: w => {
        this.outW = w === OUT_W.def ? null : w;
        if (!this.outW) out.style.flexBasis = '';
        this.changed();
      },
    });
    bottom.append(panel, split, out);
    box.appendChild(bottom);
    root.appendChild(box);
    // a press anywhere outside this EQ deselects its band
    this.onOutside = e => {
      // (its menus are on <body>: a pick there is not outside)
      if (this.selected >= 0 && !box.contains(e.target) && !e.target.closest?.('.eq-menu')) this.select(-1);
    };
    document.addEventListener('pointerdown', this.onOutside, true);

    Object.assign(this.ui, { canvas, wrap, keys, panel, tip });
    this.kg = keys.getContext('2d');
    this.bindKeys(keys);
    this.buildPanel();
    this.g = canvas.getContext('2d');
    this.resizeObs = new ResizeObserver(() => this.resize());
    this.resizeObs.observe(wrap);
    this.resize();
    this.bindGraph(canvas);
    this.refresh(true);
    const loop = () => {
      this.draw();
      this.raf = requestAnimationFrame(loop);
    };
    loop();
  }

  unmount() {
    cancelAnimationFrame(this.raf);
    if (this.resizeObs) this.resizeObs.disconnect();
    removeEventListener('webtools-tuning', this.onTuning);
    document.removeEventListener('pointerdown', this.onOutside, true);
    this.ui = null;
  }

  resize() {
    const { canvas, wrap } = this.ui;
    const dpr = window.devicePixelRatio || 1;
    this.W = wrap.clientWidth;
    this.H = wrap.clientHeight;
    canvas.width = Math.round(this.W * dpr);
    canvas.height = Math.round(this.H * dpr);
    canvas.style.width = this.W + 'px';
    canvas.style.height = this.H + 'px';
    this.g.setTransform(dpr, 0, 0, dpr, 0, 0);
    const keys = this.ui.keys;
    this.KH = keys.clientHeight;
    keys.width = Math.round(this.W * dpr);
    keys.height = Math.round(this.KH * dpr);
    keys.style.width = this.W + 'px';
    this.kg.setTransform(dpr, 0, 0, dpr, 0, 0);
    // Log-spaced frequencies, one per two pixels, for the response curve.
    const n = Math.max(2, Math.round(this.W / 2));
    this.freqs = new Float32Array(n);
    // (held at Nyquist above it: filters have no response there)
    const nyq = this.ctx.sampleRate / 2;
    for (let k = 0; k < n; k++) this.freqs[k] = Math.min(nyq, this.fx((k / (n - 1)) * this.W));
    this.curveDirty = true;
  }

  // Coordinates: x <-> frequency (log), y <-> gain (dB) within ±range.
  xf(f) { return (Math.log(f / F_MIN) / Math.log(F_MAX / F_MIN)) * this.W; }
  fx(x) { return F_MIN * Math.pow(F_MAX / F_MIN, x / this.W); }
  yg(db) { return this.H / 2 - (db / this.range) * (this.H / 2 - 8); }
  gy(y) { return ((this.H / 2 - y) / (this.H / 2 - 8)) * this.range; }

  // Where a band's handle sits: at its gain, or for cut filters on their own
  // curve at the cutoff, where a 2nd-order cut has gain Q (-3 dB at 0.707).
  nodePos(b) {
    const t = TYPES[b.type];
    // a cut's handle sits at its level at the cutoff: -3 dB, times the resonance
    const db = t.gain ? b.gain
      : t.cut ? clamp(resonant(b) ? 20 * Math.log10(b.q * Math.SQRT1_2) : -3, -this.range, this.range) : 0;
    return { x: this.xf(b.freq), y: this.yg(db) };
  }

  hit(x, y) {
    for (let i = this.bands.length - 1; i >= 0; i--) {
      const p = this.nodePos(this.bands[i]);
      if ((p.x - x) ** 2 + (p.y - y) ** 2 <= 11 * 11) return i;
    }
    return -1;
  }

  bindGraph(c) {
    const pos = e => {
      const r = c.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    let drag = null;

    c.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      const p = pos(e);
      const i = this.hit(p.x, p.y);
      if (e.altKey && i >= 0 && TYPES[this.bands[i].type].gain) {
        // Alt+click a node: its gain back to 0 dB (DESIGN.md)
        this.bands[i].gain = 0;
        this.updateBand(i);
        this.changed();
      }
      this.selected = i;
      this.refresh(false);
      if (i < 0) return;
      c.setPointerCapture(e.pointerId);
      const np = this.nodePos(this.bands[i]);
      drag = { i, x0: p.x, y0: p.y, nx: np.x, ny: np.y };
      this.dragging = i;
    });
    c.addEventListener('pointerleave', () => { this.hover = -1; this.ghost = null; });
    c.addEventListener('pointermove', e => {
      const p = pos(e);
      this.hover = this.hit(p.x, p.y);
      // near the 0 dB line on empty space: where a new band would start
      this.ghost = !drag && this.hover < 0 && Math.abs(p.y - this.yg(0)) <= 6 ? p.x : null;
      c.style.cursor = this.hover >= 0 ? 'grab' : 'crosshair';
      if (!drag) return;
      c.style.cursor = 'grabbing';
      const k = isFine(e) ? 0.1 : 1; // fine moves (DESIGN.md)
      const x = drag.nx + (p.x - drag.x0) * k;
      const y = drag.ny + (p.y - drag.y0) * k;
      const b = this.bands[drag.i];
      b.freq = clamp(this.fx(x), F_MIN, this.fHi);
      if (TYPES[b.type].gain) {
        // snap to 0 dB near the line (not in fine moves)
        const snap = !isFine(e) && Math.abs(y - this.yg(0)) < 6;
        b.gain = snap ? 0 : clamp(this.gy(y), -GAIN_MAX, GAIN_MAX);
      }
      else if (TYPES[b.type].cut && resonant(b)) b.q = clamp(Math.pow(10, this.gy(y) / 20) * Math.SQRT2, Q_MIN, Q_MAX);
      this.updateBand(drag.i);
    });
    const end = () => {
      if (drag) this.changed();
      drag = null;
      this.dragging = -1;
    };
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', end);

    c.addEventListener('dblclick', e => {
      const p = pos(e);
      if (this.hit(p.x, p.y) >= 0) return; // on a node: nothing (Alt+click resets)
      const f = this.fx(p.x);
      const type = typeAt(f);
      const zero = Math.abs(p.y - this.yg(0)) <= 6;
      this.addBand(type, f, zero ? 0 : clamp(this.gy(p.y), -this.range, this.range));
      this.ghost = null;
    });
    c.addEventListener('contextmenu', e => {
      e.preventDefault();
      const p = pos(e);
      const i = this.hit(p.x, p.y);
      if (i >= 0) this.removeBand(i);
    });
    c.addEventListener('wheel', e => {
      const p = pos(e);
      // only the band under the pointer: the selected one stays put when
      // the wheel scrolls the page across the graph
      const i = this.hit(p.x, p.y);
      if (i >= 0) this.wheelBand(i, e);
    }, { passive: false });
    c.addEventListener('keydown', e => {
      if ((e.key === 'Delete' || e.key === 'Backspace') && this.selected >= 0) {
        e.preventDefault();
        this.removeBand(this.selected);
      }
    });
  }

  // Mouse wheel on band i (on its node, or on its info box): Q, Shift for
  // fine; slope on a cut.
  wheelBand(i, e) {
    if (i == null || i < 0 || i >= this.bands.length) return;
    e.preventDefault();
    {
      const b = this.bands[i];
      this.selected = i;
      if (TYPES[b.type].cut) {
        // one slope step per wheel notch (trackpads: per 60 px of scrolling)
        this.wheelAcc = (this.wheelAcc || 0) + (e.deltaY || e.deltaX);
        if (Math.abs(this.wheelAcc) < 60) return;
        const list = TYPES[b.type].slopes;
        const k = list.indexOf(b.slope) + (this.wheelAcc < 0 ? 1 : -1);
        this.wheelAcc = 0;
        b.slope = list[clamp(k, 0, list.length - 1)];
      } else {
        // Shift: a tenth of the speed. Browsers often turn Shift+wheel into
        // horizontal scrolling, so take deltaX when deltaY is empty.
        const d = e.deltaY || e.deltaX;
        b.q = clamp(b.q * Math.exp(-d * 0.002 * (isFine(e) ? 0.1 : 1)), Q_MIN, Q_MAX);
      }
      this.updateBand(i);
      clearTimeout(this.wheelSave);
      this.wheelSave = setTimeout(() => this.changed(), 300);
    }
  }

  // Band list or values changed: redraw the curve, update the panel.
  refresh(_structural) {
    this.curveDirty = true;
    if (this.ui) this.fillPanel();
  }

  select(i) {
    this.selected = i;
    this.refresh(false);
  }

  // Keyboard under the graph: double-click a key to add a band at its note.
  bindKeys(k) {
    const keyAt = e => {
      const x = e.clientX - k.getBoundingClientRect().left;
      return Math.round(midiOf(this.fx(x)));
    };
    // Band marker under the pointer (selected first), or -1.
    const dotAt = e => {
      const x = e.clientX - k.getBoundingClientRect().left;
      const near = i => Math.abs(this.xf(this.bands[i].freq) - x) <= 9;
      if (this.selected >= 0 && near(this.selected)) return this.selected;
      for (let i = this.bands.length - 1; i >= 0; i--) if (near(i)) return i;
      return -1;
    };
    k.addEventListener('pointermove', e => {
      this.hoverKey = keyAt(e);
      k.style.cursor = dotAt(e) >= 0 ? 'ew-resize' : 'pointer';
    });
    k.addEventListener('pointerleave', () => { this.hoverKey = null; });
    // Press a band's marker and drag sideways to move its frequency; it
    // snaps to the keys (semitones of the tuning). Shift: free and fine.
    k.addEventListener('pointerdown', e => {
      const i = dotAt(e);
      if (e.button !== 0 || i < 0) return;
      e.preventDefault();
      k.setPointerCapture(e.pointerId);
      this.select(i);
      const b = this.bands[i];
      let x = e.clientX, bx = this.xf(b.freq), moved = false;
      this.dragging = i;
      const move = ev => {
        bx = clamp(bx + (ev.clientX - x) * (isFine(ev) ? 0.1 : 1), 0, this.W);
        x = ev.clientX;
        const f = this.fx(bx);
        b.freq = clamp(isFine(ev) ? f : freqOf(Math.round(midiOf(f))), F_MIN, this.fHi);
        moved = true;
        this.updateBand(i);
      };
      const up = () => {
        k.removeEventListener('pointermove', move);
        this.dragging = -1;
        if (moved) this.changed();
      };
      k.addEventListener('pointermove', move);
      k.addEventListener('pointerup', up, { once: true });
      k.addEventListener('pointercancel', up, { once: true });
    });
    k.addEventListener('dblclick', e => {
      if (dotAt(e) >= 0) return; // on a marker: that is a band already
      const f = freqOf(keyAt(e));
      this.addBand(typeAt(f), f, 0);
    });
  }

  // Panel for the selected band: on/off, prev/next, type, knobs, listen,
  // delete. Built once; fillPanel() shows the selected band.
  buildPanel() {
    const { panel } = this.ui;
    const btn = (cls, text, title, fn) => {
      const b = el('button', cls, text);
      b.title = title;
      b.onclick = fn;
      return b;
    };
    const iconBtn = (name, title, fn) => {
      const b = iconButton(name, title);
      b.onclick = fn;
      return b;
    };
    const step = d => {
      const n = this.bands.length;
      if (n) this.select(((this.selected < 0 ? 0 : this.selected + d) + n) % n);
    };
    const set = key => (v, final) => {
      const i = this.selected;
      if (i < 0) return;
      this.bands[i][key] = v;
      this.updateBand(i);
      if (final) this.changed();
    };
    const p = {
      empty: el('div', 'eq-empty', '点选图上的频段来编辑；在图上空白处双击添加频段。'),
      body: el('div', 'eq-panel-body'),
      on: iconBtn('power', '开/关此频段', () => this.toggleBand(this.selected)),
      idx: el('span', 'eq-pidx'),
      type: el('select', 'eq-type'),
      slope: el('select', 'eq-slope'),
      freq: knob({ label: '频率', min: F_MIN, max: this.fHi, def: 1000, log: true, digits: 1, format: fmtHz,
        parse: parseFreq, editText: fmtHz, onChange: set('freq') }),
      gain: knob({ label: '增益', min: -GAIN_MAX, max: GAIN_MAX, def: 0, bipolar: true, unit: 'dB', digits: 1, format: fmtDb, onChange: set('gain') }),
      q: knob({ label: 'Q', min: Q_MIN, max: Q_MAX, def: 1, log: true, digits: 2, format: v => v.toFixed(2), onChange: set('q') }),
      solo: this.listenButton(() => this.selected),
      del: iconBtn('close', '删除此频段（Delete）', () => this.removeBand(this.selected)),
    };
    for (const [k, t] of Object.entries(TYPES)) {
      const o = el('option', null, t.label);
      o.value = k;
      p.type.appendChild(o);
    }
    p.slope.title = '斜率：越大越陡（切除在图上用滚轮也可以改）';
    p.slope.onchange = () => {
      this.bands[this.selected].slope = +p.slope.value;
      this.updateBand(this.selected);
      this.changed();
    };
    // Note readout under the frequency: double-click to type a note or Hz.
    p.note = el('span', 'knob-sub');
    p.note.title = '双击输入音名（如 G5+10）或频率';
    onEdit(p.note, () => promptNumber(p.note, noteText(this.bands[this.selected].freq), {
      cover: true, parse: parseFreq,
      onCommit: v => set('freq')(clamp(v, F_MIN, this.fHi), true),
    }));
    p.freq.el.querySelector('.knob-val').after(p.note);
    p.type.onchange = () => this.setType(this.selected, p.type.value);
    p.ch = el('select', 'eq-ch');
    for (const [id, label, title] of CHANNELS) {
      const o = el('option', null, label);
      o.value = id;
      o.title = title;
      p.ch.appendChild(o);
    }
    p.ch.title = '这个频段处理哪部分信号';
    p.ch.onchange = () => this.setChannel(this.selected, p.ch.value);
    const nav = el('div', 'eq-nav');
    nav.append(iconBtn('left', '上一个频段', () => step(-1)), p.idx, iconBtn('right', '下一个频段', () => step(1)));
    const left = el('div', 'eq-pgroup');
    const line = el('div', 'eq-pline');
    line.append(p.on, p.type);
    left.append(nav, line, p.slope, p.ch);
    const knobs = el('div', 'eq-knobs');
    knobs.append(p.freq.el, p.gain.el, p.q.el);
    const right = el('div', 'eq-pgroup eq-pbtns');
    right.append(p.solo, p.del);
    p.body.append(left, knobs, right);
    panel.append(p.empty, p.body);
    this.panel = p;
    this.fillPanel();
  }

  fillPanel() {
    const p = this.panel;
    if (!p) return;
    const i = this.selected, b = this.bands[i];
    // With no band the panel keeps its size (its controls invisible), so
    // selecting a band does not make the page taller.
    p.empty.hidden = !!b;
    p.body.classList.toggle('blank', !b);
    if (!b) return;
    const t = TYPES[b.type];
    p.idx.textContent = `${i + 1} / ${this.bands.length}`;
    p.on.classList.toggle('on', b.on);
    p.type.value = b.type;
    if (p.slope.dataset.type !== b.type) {
      // the slopes this type offers
      p.slope.dataset.type = b.type;
      p.slope.replaceChildren(...t.slopes.map(v => {
        const o = el('option', null, slopeText(v));
        o.value = v;
        return o;
      }));
    }
    p.slope.value = b.slope;
    p.ch.value = b.ch;
    p.freq.set(b.freq);
    p.note.textContent = noteText(b.freq);
    p.gain.set(b.gain);
    p.gain.setDisabled(!t.gain);
    p.q.set(b.q);
    p.q.setDef(Q_DEF);
    p.q.setDisabled(!resonant(b));
    p.solo.classList.toggle('on', this.solo === i);
  }

  // ---------- drawing ----------

  draw() {
    const { g, W, H } = this;
    if (!W || !H) return;
    const css = getComputedStyle(this.ui.canvas);
    const col = name => css.getPropertyValue(name).trim();
    const text = col('--text'), dim = col('--dim'), grid = col('--track-line');
    const accent = col('--accent'), beat = col('--beat');
    g.clearRect(0, 0, W, H);

    // grid: frequency decades and gain steps
    g.lineWidth = 1;
    g.font = '500 12px ' + col('--font-num');
    g.textBaseline = 'bottom';
    for (const f of [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000]) {
      const x = Math.round(this.xf(f)) + 0.5;
      g.strokeStyle = grid;
      g.globalAlpha = f === 100 || f === 1000 || f === 10000 ? 0.6 : 0.3;
      g.beginPath(); g.moveTo(x, 0); g.lineTo(x, H); g.stroke();
      g.globalAlpha = 1;
    }
    const step = this.range <= 6 ? 2 : this.range <= 12 ? 3 : 6;
    g.textBaseline = 'middle';
    for (let db = -this.range; db <= this.range; db += step) {
      const y = Math.round(this.yg(db)) + 0.5;
      g.strokeStyle = grid;
      g.globalAlpha = db === 0 ? 0.8 : 0.25;
      g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.stroke();
      g.globalAlpha = 1;
    }

    // above Nyquist (half the sample rate) nothing exists: shade it
    const xn = this.xf(this.ctx.sampleRate / 2);
    if (xn < W) {
      g.fillStyle = col('--shade');
      g.globalAlpha = 0.35;
      g.fillRect(xn, 0, W - xn, H);
      g.globalAlpha = 1;
    }

    // spectrum: input faint, output filled
    this.drawSpectrum(this.pre, dim, 0.18, false);
    this.drawSpectrum(this.post, beat, 0.22, true);

    // while listening: glow over what the listen filter passes, shade over
    // the rest; under the curves, so they stay crisp
    if (this.solo >= 0) {
      const nf = this.freqs.length;
      if (!this.soloMag || this.soloMag.length !== nf) this.soloMag = new Float32Array(nf);
      // 0..1 over LISTEN_FLOOR..0 dB
      this.soloMag.fill(0);
      addResponse(this.soloSections, this.freqs, this.ctx.sampleRate, this.soloMag);
      for (let k = 0; k < nf; k++) this.soloMag[k] = clamp(1 - this.soloMag[k] / LISTEN_FLOOR, 0, 1) || 0;
      g.drawImage(this.listenOverlay(nf, col), 0, 0, W, H);
    }

    // response curves
    if (this.curveDirty) {
      // One curve per channel: the white one is the stereo bands (what
      // every channel gets); each channel that has bands of its own gets a
      // colored curve, the stereo bands plus its own.
      const nf = this.freqs.length, shift = Math.max(this.gainA, this.gainB);
      const per = this.bands.map((b, i) => (b.on ? this.bandResponse(i, this.freqs, new Float32Array(nf)) : null));
      const sum = ch => {
        const t = new Float32Array(nf).fill(shift);
        per.forEach((r, i) => {
          if (r && (this.bands[i].ch === 'stereo' || this.bands[i].ch === ch)) for (let k = 0; k < nf; k++) t[k] += r[k];
        });
        return t;
      };
      this.curve = sum('stereo');
      this.chCurves = CH_IDS.filter(c => c !== 'stereo' && this.bands.some(b => b.on && b.ch === c)).map(c => [c, sum(c)]);
      this.curveSel = this.selected >= 0 ? per[this.selected] : null;
      this.curveDirty = false;
    }
    const n = this.freqs.length;
    const px = k => (k / (n - 1)) * W;
    if (this.curveSel) {
      g.beginPath();
      g.moveTo(0, this.yg(0));
      for (let k = 0; k < n; k++) g.lineTo(px(k), this.yg(this.curveSel[k]));
      g.lineTo(W, this.yg(0));
      g.closePath();
      const sb = this.bands[this.selected];
      g.fillStyle = sb && sb.ch !== 'stereo' ? col('--ch-' + sb.ch) : accent;
      g.globalAlpha = 0.18;
      g.fill();
      g.globalAlpha = 1;
    }
    const stroke = (curve, color) => {
      g.beginPath();
      for (let k = 0; k < n; k++) {
        const y = clamp(this.yg(curve[k]), -2, H + 2);
        if (k) g.lineTo(px(k), y); else g.moveTo(0, y);
      }
      g.strokeStyle = color;
      g.lineWidth = 2;
      g.stroke();
    };
    stroke(this.curve, text);
    for (const [ch, curve] of this.chCurves) stroke(curve, col('--ch-' + ch));

    // axis labels above spectrum and curves (with a halo in the graph's
    // background color, so lines under them do not cut through)
    g.font = '500 12px ' + col('--font-num');
    g.lineWidth = 3;
    g.lineJoin = 'round';
    g.strokeStyle = col('--track');
    // (no halo while listening: on the shaded parts it would look hollow)
    const halo = this.solo < 0;
    const label = (t, x, y) => { if (halo) g.strokeText(t, x, y); g.fillText(t, x, y); };
    g.fillStyle = dim;
    g.textBaseline = 'bottom';
    for (const f of [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000]) label(fmtFreq(f), Math.round(this.xf(f)) + 3.5, H - 2);
    // dB labels right-aligned on the widest one, so the digits line up;
    // minus is U+2212 (as wide as +)
    g.textBaseline = 'middle';
    g.textAlign = 'right';
    const lx = 4 + g.measureText('+' + this.range).width;
    for (let db = -this.range + step; db < this.range; db += step) {
      label((db > 0 ? '+' : db < 0 ? '−' : '') + Math.abs(db), lx, Math.round(this.yg(db)) + 0.5);
    }
    g.textAlign = 'start';

    // band nodes
    g.font = '600 10px ' + col('--font-num');
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    this.bands.forEach((b, i) => {
      const p = this.nodePos(b);
      const sel = i === this.selected;
      g.globalAlpha = b.on ? 1 : 0.4;
      g.beginPath();
      g.arc(p.x, p.y, sel ? 9 : 8, 0, Math.PI * 2);
      // channel bands in their channel's color, as their curve
      g.fillStyle = b.ch !== 'stereo' ? col('--ch-' + b.ch) : sel ? accent : beat;
      g.fill();
      if (sel) { g.lineWidth = 2; g.strokeStyle = text; g.stroke(); }
      g.fillStyle = col('--on-play') || '#000';
      g.fillText(String(i + 1), p.x, p.y + 0.5);
      if (CH_MARK[b.ch]) { // channel letter under the node
        g.fillStyle = text;
        g.fillText(CH_MARK[b.ch], p.x, p.y + 17);
        g.fillStyle = col('--on-play') || '#000';
      }
      if (i === this.solo) { // listened to: a ring
        g.beginPath();
        g.arc(p.x, p.y, 13, 0, Math.PI * 2);
        g.lineWidth = 1.5;
        g.strokeStyle = accent;
        g.stroke();
      }
      g.globalAlpha = 1;
    });
    g.textAlign = 'start';

    // tooltip for the node being dragged, else hovered, else selected
    if (this.ghost != null) {
      g.beginPath();
      g.arc(this.ghost, this.yg(0), 6, 0, Math.PI * 2);
      g.lineWidth = 2;
      g.strokeStyle = accent;
      g.fillStyle = col('--track');
      g.fill();
      g.stroke();
    }
    this.updateTip();
    // note under the pointer on the keyboard
    if (this.hoverKey != null) {
      const f = freqOf(this.hoverKey);
      g.font = '12px ' + col('--font-num');
      g.fillStyle = text;
      g.textAlign = 'center';
      g.textBaseline = 'bottom';
      g.fillText(`${noteName(this.hoverKey)}  ${fmtHz(f)}`, clamp(this.xf(f), 50, W - 50), H - 16);
      g.textAlign = 'start';
    }
    this.drawKeys(col);
  }

  // Output section: L/R or M/S, a gain for each side with a link (linked,
  // both move by the same dB, keeping their difference), gain scale.
  buildOutput() {
    const box = el('div', 'eq-out');
    const head = el('div', 'eq-out-head');
    head.appendChild(el('span', 'eq-out-title', '全局输出'));
    box.appendChild(head);
    // short labels; the meaning is in the hover text
    const NAMES = {
      lr: [['L', '左声道'], ['R', '右声道']],
      ms: [['M', '中（Mid）：M = (L + R) / 2，左右声道里都是 +M'], ['S', '侧（Side）：S = (L − R) / 2，左声道里是 +S、右声道里是 −S（L = M + S，R = M − S）']],
    };
    const spec = id => ({ id, label: '', min: OUT_MIN, max: OUT_MAX, def: 0, step: 0.1, unit: 'dB' });
    let rowA, rowB;
    const setGain = (which, v) => {
      v = clamp(Math.round(v * 10) / 10, OUT_MIN, OUT_MAX);
      const key = which === 'A' ? 'gainA' : 'gainB', other = which === 'A' ? 'gainB' : 'gainA';
      const d = v - this[key];
      this[key] = v;
      if (this.link) {
        this[other] = clamp(Math.round((this[other] + d) * 10) / 10, OUT_MIN, OUT_MAX);
        (which === 'A' ? rowB : rowA).setValue(this[other]);
      }
      this.applyMatrix();
      this.curveDirty = true;
      this.changed();
    };
    rowA = paramRow(spec('gainA'), this.gainA, v => setGain('A', v));
    rowB = paramRow(spec('gainB'), this.gainB, v => setGain('B', v));
    const names = () => {
      NAMES[this.mode].forEach(([name, title], k) => {
        const row = k ? rowB : rowA;
        row.querySelector('.param-label').textContent = name;
        row.title = title;
      });
    };
    names();
    const link = iconButton('link', '关联：两边同步增减（保持差值）');
    link.classList.add('eq-link');
    link.classList.toggle('on', this.link);
    link.onclick = () => {
      this.link = !this.link;
      link.classList.toggle('on', this.link);
      this.changed();
    };
    const pair = el('div', 'eq-pair');
    const rows = el('div', 'eq-pair-rows');
    rows.append(rowA, rowB);
    pair.append(link, rows);

    const modes = el('div', 'seg');
    for (const [m, text] of [['lr', 'L/R'], ['ms', 'M/S']]) {
      const b = el('button', this.mode === m ? 'on' : '', text);
      b.title = m === 'lr' ? '两个增益分别作用于左、右声道' : '两个增益分别作用于中、侧（Mid/Side）';
      b.onclick = () => {
        this.mode = m;
        for (const x of modes.children) x.classList.toggle('on', x === b);
        names();
        this.applyMatrix();
        this.changed();
      };
      modes.appendChild(b);
    }
    const scaleRow = paramRow({ id: 'scale', label: '增益缩放', min: -200, max: 200, def: 100, step: 1, unit: '%' }, this.scale, v => {
      this.scale = clamp(Math.round(v), -200, 200);
      this.stages.forEach((st, i) => this.tune(st, this.bands[i]));
      this.curveDirty = true;
      this.changed();
    });
    scaleRow.title = '按比例缩放所有频段的增益（切除、陷波不受影响）；负值为反向';
    head.appendChild(modes);
    box.append(pair, scaleRow);
    return box;
  }

  // Listen button: press and hold to hear only the band's region; dragging
  // sideways while holding sweeps the band's frequency (same scale as the
  // graph, Shift for fine). Releasing stops listening.
  listenButton(index) {
    const b = iconButton('headphones', '按住监听（只听这个频段作用的范围），按住左右拖动可扫频');
    b.addEventListener('pointerdown', e => {
      const i = index();
      if (e.button !== 0 || i < 0 || i >= this.bands.length) return;
      e.preventDefault();
      b.setPointerCapture(e.pointerId);
      const band = this.bands[i];
      let x = e.clientX, bx = this.xf(band.freq), moved = false;
      this.sweeping = i;
      this.setSolo(i);
      const move = ev => {
        bx = clamp(bx + (ev.clientX - x) * (isFine(ev) ? 0.1 : 1), 0, this.W);
        x = ev.clientX;
        band.freq = clamp(this.fx(bx), F_MIN, this.fHi);
        moved = true;
        this.updateBand(i);
      };
      const up = () => {
        b.removeEventListener('pointermove', move);
        this.sweeping = -1;
        this.setSolo(-1);
        if (moved) this.changed();
      };
      b.addEventListener('pointermove', move);
      b.addEventListener('pointerup', up, { once: true });
      b.addEventListener('pointercancel', up, { once: true });
    });
    b.style.cursor = 'ew-resize';
    return b;
  }

  // While listening: a glow over what the listen filter passes and a shade
  // over what it does not, blended per column from its response. Drawn
  // into a cached image with dithering (random noise below one 8-bit step),
  // because a smooth gradient over such close colors shows bands ("stripes").
  // Rebuilt only when the filter, the size or the theme changes.
  listenOverlay(n, col) {
    const W = Math.max(1, Math.round(this.W)), H = Math.max(1, Math.round(this.H));
    const shade = col('--shade'), glow = col('--glow');
    const sMax = +col('--shade-max') || 0.6, gMax = +col('--glow-max') || 0.1;
    let key = [W, H, shade, glow, sMax, gMax];
    for (let k = 0; k < n; k += 8) key.push(this.soloMag[k].toFixed(4));
    key = key.join('|');
    if (key === this.overlayKey) return this.overlay;
    this.overlayKey = key;
    const rgb = c => {
      const m = c.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
      return m ? [1, 2, 3].map(i => parseInt(m[i], 16)) : [0, 0, 0];
    };
    const [sr, sg, sb] = rgb(shade), [gr, gg, gb] = rgb(glow);
    // per column: glow (alpha a1) under shade (alpha a2), as one RGBA
    const cols = new Float32Array(W * 4);
    for (let x = 0; x < W; x++) {
      const m = Math.min(1, this.soloMag[Math.min(n - 1, Math.round((x / (W - 1 || 1)) * (n - 1)))]);
      const a1 = gMax * m, a2 = sMax * (1 - m), a = a2 + a1 * (1 - a2);
      const w1 = a ? (a1 * (1 - a2)) / a : 0, w2 = a ? a2 / a : 0;
      cols.set([gr * w1 + sr * w2, gg * w1 + sg * w2, gb * w1 + sb * w2, a * 255], x * 4);
    }
    const c = this.overlay || (this.overlay = document.createElement('canvas'));
    c.width = W;
    c.height = H;
    const cg = c.getContext('2d');
    const img = cg.createImageData(W, H), d = img.data;
    for (let y = 0, i = 0; y < H; y++) {
      for (let x = 0; x < W; x++, i += 4) {
        const r = Math.random() - 0.5; // dither: one random offset per pixel
        d[i] = cols[x * 4] + r;
        d[i + 1] = cols[x * 4 + 1] + r;
        d[i + 2] = cols[x * 4 + 2] + r;
        d[i + 3] = cols[x * 4 + 3] + r;
      }
    }
    cg.putImageData(img, 0, 0);
    return c;
  }

  // Info box next to a node (as in many EQs): on/off, frequency, note,
  // gain, Q, listen and delete. HTML over the canvas, so it is clickable;
  // while the pointer is on it, it stays on its band.
  buildTip() {
    const tip = el('div', 'eq-tip');
    tip.hidden = true;
    const act = (name, title, fn) => {
      const b = iconButton(name, title);
      b.onclick = () => { if (this.tipBand >= 0) fn(this.tipBand); };
      return b;
    };
    const on = act('power', '开/关此频段', i => this.toggleBand(i));
    const type = act('bell', '滤波器类型', i => this.menu(type, Object.entries(TYPES).map(([id, t]) => [id, t.label, null, id]),
      this.bands[i].type, id => this.setType(i, id)));
    const lead = el('div', 'eq-tip-side');
    lead.append(on, type);
    const text = el('div', 'eq-tip-text');
    const side = el('div', 'eq-tip-side');
    const solo = this.listenButton(() => this.tipBand);
    const del = act('close', '删除此频段', i => this.removeBand(i));
    // channel: shows the current one; click for the list
    const ch = el('button', 'eq-tip-ch');
    ch.onclick = () => {
      const i = this.tipBand;
      if (i >= 0) this.menu(ch, CHANNELS, this.bands[i].ch, id => this.setChannel(i, id));
    };
    side.append(solo, del, ch);
    tip.append(lead, text, side);
    this.tipParts = { on, type, text, solo, ch };
    // the wheel works on the box as on its node
    tip.addEventListener('wheel', e => this.wheelBand(this.tipBand, e), { passive: false });
    // double-click (or right-click) a value to type it
    onEdit(text, e => {
      const line = e.target.closest('[data-kind]'), i = this.tipBand;
      if (!line || i < 0) return;
      const b = this.bands[i], kind = line.dataset.kind;
      this.tipEditing = i; // keep the box on this band meanwhile
      const done = () => { this.tipEditing = null; };
      const commit = (key, v, lo, hi) => {
        if (i >= this.bands.length) return;
        b[key] = clamp(v, lo, hi);
        this.updateBand(i);
        this.changed();
      };
      const opts = { cover: true, onDone: done };
      if (kind === 'freq' || kind === 'note') {
        promptNumber(line, kind === 'freq' ? fmtHz(b.freq) : noteText(b.freq), {
          ...opts, parse: parseFreq, onCommit: v => commit('freq', v, F_MIN, this.fHi),
        });
      } else if (kind === 'gain') {
        promptNumber(line, +b.gain.toFixed(1), { ...opts, step: 0.1, unit: 'dB', onCommit: v => commit('gain', v, -GAIN_MAX, GAIN_MAX) });
      } else if (kind === 'q') {
        promptNumber(line, +b.q.toFixed(2), { ...opts, step: 0.01, onCommit: v => commit('q', v, Q_MIN, Q_MAX) });
      } else done();
    });
    this.tipKey = '';
    return tip;
  }

  updateTip() {
    const { tip } = this.ui;
    const ok = i => i != null && i >= 0 && i < this.bands.length;
    // While the pointer is on the box, it stays on its band.
    this.tipLock = !tip.hidden && tip.matches(':hover') ? this.tipBand : null;
    // A hovered node keeps its box a moment after the pointer leaves it,
    // so the pointer can reach the box.
    const now = performance.now();
    if (this.hover >= 0) { this.recent = this.hover; this.recentT = now; }
    const recent = now - this.recentT < 600 ? this.recent : -1;
    const i = [this.tipEditing, this.sweeping, this.tipLock, this.dragging, this.hover, recent, this.selected].find(ok);
    this.tipBand = i ?? -1;
    if (i === undefined) {
      tip.hidden = true;
      this.tipKey = '';
      return;
    }
    const b = this.bands[i], t = TYPES[b.type], p = this.nodePos(b);
    // [text, kind]: kind says what double-clicking the line edits
    const rows = [[fmtHz(b.freq), 'freq'], [noteText(b.freq), 'note']];
    if (t.gain) rows.push([fmtDb(b.gain), 'gain']);
    if (resonant(b)) rows.push(['Q ' + b.q.toFixed(2), 'q']);
    rows.push([slopeText(b.slope), 'slope']);
    const lines = rows.map(r => r[0]);
    const key = [i, ...lines, b.on, b.type, b.ch, this.solo === i, Math.round(p.x), Math.round(p.y), this.W, this.H].join('|');
    if (key === this.tipKey) return;
    this.tipKey = key;
    const { on, type, text, solo, ch } = this.tipParts;
    type.replaceChildren(icon(b.type));
    type.title = '滤波器类型：' + t.label + '（点击切换）';
    const chInfo = CHANNELS.find(c => c[0] === b.ch);
    ch.textContent = chInfo[1];
    ch.title = chInfo[2] + '（点击切换）';
    ch.classList.toggle('on', b.ch !== 'stereo');
    text.replaceChildren(...rows.map(([l, kind], k) => {
      const d = el('div', k === 1 ? 'eq-tip-note' : null, l);
      d.dataset.kind = kind;
      if (kind !== 'slope') d.title = kind === 'freq' || kind === 'note' ? '双击输入频率或音名（如 G5+10）' : '双击输入';
      return d;
    }));
    on.classList.toggle('on', b.on);
    solo.classList.toggle('on', this.solo === i);
    tip.hidden = false;
    const w = tip.offsetWidth, h = tip.offsetHeight;
    let x = p.x + 18, y = p.y - h - 12;
    if (x + w > this.W - 4) x = p.x - 18 - w;
    if (y < 4) y = p.y + 18;
    y = Math.max(4, Math.min(y, this.H - h - 4));
    tip.style.left = Math.max(4, x) + 'px';
    tip.style.top = y + 'px';
  }

  // Small menu under `anchor`: items are [id, label, title, iconName?];
  // the current id is marked; onPick(id) on a click.
  menu(anchor, items, current, onPick) {
    document.querySelector('.eq-menu')?.remove();
    const menu = el('div', 'eq-menu');
    const r = anchor.getBoundingClientRect();
    menu.style.left = r.left + 'px';
    menu.style.top = r.bottom + 4 + 'px';
    for (const [id, label, title, iconName] of items) {
      const item = el('button', id === current ? 'on' : '');
      if (iconName) item.appendChild(icon(iconName));
      item.appendChild(el('span', null, label));
      if (title) item.title = title;
      item.onclick = () => {
        close();
        onPick(id);
      };
      menu.appendChild(item);
    }
    document.body.appendChild(menu);
    const close = () => {
      menu.remove();
      removeEventListener('pointerdown', outside, true);
    };
    const outside = e => { if (!menu.contains(e.target)) close(); };
    setTimeout(() => addEventListener('pointerdown', outside, true));
  }

  // Piano keyboard on the same frequency axis as the graph: each semitone
  // takes its log-frequency slot; white keys fill the gaps under black ones.
  drawKeys(col) {
    const g = this.kg, W = this.W, H = this.KH;
    if (!H) return;
    const white = col('--key-white'), black = col('--key-black'), line = col('--key-line');
    const accent = col('--accent'), beat = col('--beat');
    g.clearRect(0, 0, W, H);
    g.fillStyle = white;
    g.fillRect(0, 0, W, H);
    const m0 = Math.ceil(midiOf(F_MIN)), m1 = Math.floor(midiOf(F_MAX));
    const edge = m => this.xf(freqOf(m - 0.5)); // left edge of note m's slot
    const bh = Math.round(H * 0.6);
    for (let m = m0 - 1; m <= m1 + 1; m++) {
      const x0 = edge(m), x1 = edge(m + 1), isBlack = BLACK.has(((m % 12) + 12) % 12);
      const hover = m === this.hoverKey;
      if (isBlack) {
        g.fillStyle = hover ? accent : black;
        g.fillRect(x0, 0, x1 - x0, bh);
        // white-key boundary below the black key
        g.fillStyle = line;
        g.fillRect(Math.round((x0 + x1) / 2), bh, 1, H - bh);
      } else {
        if (hover) {
          g.fillStyle = accent;
          g.globalAlpha = 0.5;
          g.fillRect(x0, 0, x1 - x0, H);
          g.globalAlpha = 1;
        }
        // E-F and B-C touch directly
        const n = ((m % 12) + 12) % 12;
        if (n === 0 || n === 5) { g.fillStyle = line; g.fillRect(Math.round(x0), 0, 1, H); }
      }
    }
    // band markers at their exact frequency, the selected one on top, each
    // with a translucent halo
    const order = this.bands.map((_, i) => i).filter(i => i !== this.selected);
    if (this.selected >= 0) order.push(this.selected);
    for (const i of order) {
      const x = this.xf(this.bands[i].freq), y = H - 8;
      g.fillStyle = i === this.selected ? accent : beat;
      g.globalAlpha = this.bands[i].on ? 0.35 : 0.15;
      g.beginPath();
      g.arc(x, y, 8, 0, Math.PI * 2);
      g.fill();
      g.globalAlpha = this.bands[i].on ? 1 : 0.4;
      g.beginPath();
      g.arc(x, y, 4.5, 0, Math.PI * 2);
      g.fill();
      g.globalAlpha = 1;
    }
  }

  drawSpectrum(an, color, alpha, fill) {
    const { g, W, H } = this;
    if (!this.specBuf || this.specBuf.length !== an.frequencyBinCount) this.specBuf = new Float32Array(an.frequencyBinCount);
    const d = this.specBuf;
    an.getFloatFrequencyData(d);
    const hz = this.ctx.sampleRate / an.fftSize;
    const yOf = db => ((SPEC_TOP - db) / (SPEC_TOP - SPEC_BOTTOM)) * H;
    g.beginPath();
    g.moveTo(0, H);
    for (let x = 0; x <= W; x += 2) {
      // loudest bin within this pixel column (several bins at high frequencies)
      const f0 = this.fx(x), f1 = this.fx(x + 2);
      let b0 = Math.floor(f0 / hz), b1 = Math.max(b0, Math.floor(f1 / hz));
      let db = -Infinity;
      for (let b = b0; b <= b1 && b < d.length; b++) db = Math.max(db, d[b]);
      // Tilt real data only; silence (-Infinity) stays at the bottom.
      db = Number.isFinite(db) ? db + SPEC_TILT * Math.log2(f0 / 1000) : SPEC_BOTTOM;
      g.lineTo(x, clamp(yOf(db), 0, H));
    }
    g.lineTo(W, H);
    g.closePath();
    g.globalAlpha = alpha;
    if (fill) { g.fillStyle = color; g.fill(); }
    else { g.strokeStyle = color; g.lineWidth = 1; g.stroke(); }
    g.globalAlpha = 1;
  }
}
