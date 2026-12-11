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
// The info box next to the hovered or selected node edits the band: on/off, type and slope menus, values (drag up/down,
// Shift for fine; double-click to type; Alt+click for the default),
// channel, listen, delete. Listen works while held; dragging sideways
// while holding sweeps the frequency. The console (folded by default,
// under the keyboard) edits the selected band with knobs.
// The keyboard under the graph shows the notes and a marker per band (drag
// a marker sideways to move the band); double-click a key to add a band at
// that note. Frequencies can be typed in Hz (440, 1.5k) or as a
// note with cents (G5+10, Bb3 −20).
//
// Every type has a slope: cuts 6..96 dB/octave and "brickwall", shelves
// 6..96, bell and notch 12..96 (steeper skirts, same width). On cuts and
// shelves Q is a resonance (1 = none); on bell and notch, the width. Q
// defaults to 1 everywhere (as in FabFilter Pro-Q).

import { EQ_MANUAL } from './eq-manual.js';
import { Plugin } from '../plugin.js';
import { paramRow } from '../param-plugin.js';
import { el } from '../../dom.js';
import { rateScale, hasWorklets, registerWorklet } from '../../audio.js';
import { createSos } from '../../sos.js';
import { BRICKWALL, CUT_SLOPES, SHELF_SLOPES, BAND_SLOPES, BANDPASS_SLOPES, FLAT_TILT_OCT, bandSections, addResponse, listenSections } from './eq-design.js';
import { isFine, knob, onEdit, onReset, promptNumber, resizeHandle } from '../../controls.js';
import { icon, iconButton } from '../../icons.js';
import { OutputStage, outputControl, OUT_MIN, OUT_MAX } from '../output.js';
import { dragValues } from '../value-drag.js';
import { DYN_DEF, DYN_RANGE, dynTimes, cutWidth } from './eq-dyn.js';
import { LIN_RES, linSizes, linKernels, dynShape } from './eq-linear.js';

registerWorklet(new URL('./eq-dyn-worklet.js', import.meta.url));
registerWorklet(new URL('./eq-lin-worklet.js', import.meta.url));
// phase: 'min' (zero latency, the bands as IIR filters) or a linear-phase
// resolution (eq-linear.js LIN_RES: the static bands as one FIR)
const PHASES = ['min', ...Object.keys(LIN_RES)];

// A dynamic band's filter: the 'eqdyn' AudioWorklet (eq-dyn-worklet.js), as
// a unit like createSos's; set(params) takes { band, dyn }; onStats gets
// { g, env, thr } (dB) about 30 times a second.
function createDyn(ctx, onStats) {
  const node = new AudioWorkletNode(ctx, 'eqdyn');
  node.port.onmessage = e => onStats(e.data);
  return {
    input: node,
    output: node,
    set(p) { node.port.postMessage(p); },
    stop() {
      node.port.postMessage('stop');
      node.disconnect();
    },
  };
}
const THR_MIN = -80; // dB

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
// Output gains in dB; the minimum means silence.
const SPEC_TOP = 0, SPEC_BOTTOM = -90;   // spectrum dB shown, top to bottom
const SPEC_TILT = 4.5;                   // dB per octave, pivot at 1 kHz

// Band types: what a band has (gain; Q and its default) and its slopes.
// dyn: can be dynamic (eq-dyn.js; bells, shelves, tilt shelf).
// noQ / noSlope: the flat tilt has neither (a straight line). pivot: the
// node sits on the band's own curve at its frequency (0 dB) and a drag up
// or down changes the gain by as much, relative (the tilts).
const Q_DEF = 1; // every type: a plain bell / notch width, no resonance
export const TYPES = {
  // labels in English on purpose (the usual names in audio software)
  bell:      { label: 'Bell', gain: true, slopes: BAND_SLOPES, dyn: true },
  lowshelf:  { label: 'Low Shelf', gain: true, slopes: SHELF_SLOPES, res: true, dyn: true },
  highshelf: { label: 'High Shelf', gain: true, slopes: SHELF_SLOPES, res: true, dyn: true },
  tiltshelf: { label: 'Tilt Shelf', gain: true, slopes: SHELF_SLOPES, res: true, pivot: true, dyn: true },
  flattilt:  { label: 'Flat Tilt', gain: true, slopes: [12], noQ: true, noSlope: true, pivot: true },
  lowcut:    { label: 'Low Cut', gain: false, slopes: CUT_SLOPES, res: true, cut: true },
  highcut:   { label: 'High Cut', gain: false, slopes: CUT_SLOPES, res: true, cut: true },
  bandpass:  { label: 'Band Pass', gain: false, slopes: BANDPASS_SLOPES },
  notch:     { label: 'Notch', gain: false, slopes: BAND_SLOPES },
};

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

const slopeText = s => (s === BRICKWALL ? 'Brickwall' : s + ' dB/oct');
// The allowed slope of a type nearest to s (12 when s is not a number).
const fitSlope = (type, s) => {
  const list = TYPES[type].slopes;
  s = Number.isFinite(+s) ? +s : 12;
  return list.reduce((a, b) => (Math.abs(b - s) < Math.abs(a - s) ? b : a));
};
// Whether Q does anything: a resonance needs a 2nd-order section (not
// 6 dB/oct, and not on brickwall cuts); width always does.
// Whether band b acts dynamically now (and can: AudioWorklet is there).
const isDyn = b => !!(b.dyn && b.dyn.on && TYPES[b.type].dyn && hasWorklets);
const loadDyn = d => (d && typeof d === 'object' ? {
  on: !!d.on,
  range: clamp(+d.range || 0, -DYN_RANGE, DYN_RANGE),
  // before auto was a switch, a threshold of null meant auto
  thr: d.thr == null || !Number.isFinite(+d.thr) ? DYN_DEF.thr : clamp(+d.thr, THR_MIN, 0),
  auto: d.auto != null ? !!d.auto : d.thr == null,
  atk: Number.isFinite(+d.atk) ? clamp(+d.atk, 0, 100) : 50,
  rel: Number.isFinite(+d.rel) ? clamp(+d.rel, 0, 100) : 50,
  spectral: !!d.spectral,
  fine: Number.isFinite(+d.fine) ? clamp(+d.fine, 0, 100) : DYN_DEF.fine,
} : undefined);
// whether band b is a dynamic band in spectral mode (needs linear phase)
const isSpectral = b => isDyn(b) && !!b.dyn.spectral;
const resonant = b => !TYPES[b.type].noQ && (!TYPES[b.type].res || (b.slope > 6 && b.slope < BRICKWALL));

// Short form for labels: 50, 500, 1k, 1.5k, 10k (no trailing zeros).
const fmtFreq = f => (f >= 1000 ? +(f / 1000).toFixed(f >= 10000 ? 1 : 2) + 'k' : Math.round(f) + '');
// Readouts and typing: always Hz, 5 significant digits (20.000, 89.123,
// 136.40, 1234.5, 12345 Hz).
const fmtHz = f => f.toPrecision(5) + ' Hz';
// a width in octaves: 1/24 oct up to 2 oct
const octText = o => (o < 1 ? o.toFixed(2) : o.toFixed(1)) + ' oct';
// a time in ms, short: 0.52 ms, 4.8 ms, 83 ms, 1.2 s
const fmtMsShort = ms => (ms < 1 ? ms.toFixed(2) + ' ms' : ms < 10 ? ms.toFixed(1) + ' ms' : ms < 1000 ? Math.round(ms) + ' ms' : (ms / 1000).toFixed(1) + ' s');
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
  static viewKeys = ['range', 'graphH', 'panelOpen']; // not part of presets
  static label = '参数均衡器';
  static manual = EQ_MANUAL; // the card's "i" button
  static liveState = true;   // setState updates the UI (undo keeps it)

  // Undo keeps the selected band (history.js).
  keepUi() { return { selected: this.selected }; }
  restoreUi(k) {
    if (k && k.selected >= 0 && k.selected < this.bands.length) this.select(k.selected);
  }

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
    this.outStage = new OutputStage(ctx); // L/R or M/S output gains
    this.scale = 100;         // gain scale, -200..200 %
    this.graphH = null;       // px, null = default
    this.panelOpen = false;   // console shown
    this.out.connect(this.outStage.input);
    this.outStage.output.connect(this.post);
    this.outStage.output.connect(this.output);
    this.rewire();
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
      bands: this.bands.map(b => ({ ...b, ...(b.dyn ? { dyn: { ...b.dyn } } : {}) })), range: this.range,
      out: this.outStage.getState(), scale: this.scale,
      graphH: this.graphH, panelOpen: this.panelOpen, phase: this.phase || 'min', v: 3,
    };
  }

  setState(s) {
    // before the bands: tuning them reads the gain scale
    // output: `out`; before, its fields at the top level; before that, one
    // output gain plus a balance (-100..100 %)
    if (s.out) this.outStage.setState(s.out);
    else if (Number.isFinite(s.gainA) || Number.isFinite(s.gainB)) this.outStage.setState(s);
    else {
      const out = +s.output || 0, p = clamp(+s.balance || 0, -100, 100) / 100;
      const db = g => (g > 0 ? 20 * Math.log10(g) : -Infinity);
      this.outStage.setState({
        mode: s.mode, link: s.link,
        gainA: clamp(out + db(p > 0 ? 1 - p : 1), OUT_MIN, OUT_MAX),
        gainB: clamp(out + db(p < 0 ? 1 + p : 1), OUT_MIN, OUT_MAX),
      });
    }
    this.scale = s.scale == null || !Number.isFinite(+s.scale) ? 100 : clamp(+s.scale, -200, 200);
    this.graphH = Number.isFinite(s.graphH) ? clamp(s.graphH, GRAPH_H.min, GRAPH_H.max) : null;
    this.panelOpen = !!s.panelOpen;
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
      ...(b.dyn ? { dyn: loadDyn(b.dyn) } : {}),
    }));
    for (const st of this.stages) this.dropStages(st);
    this.stages = this.bands.map(b => this.makeStages(b));
    this.range = RANGES.includes(s.range) ? s.range : 12;
    let phase = PHASES.includes(s.phase) ? s.phase : 'min';
    if (phase === 'min' && this.bands.some(isSpectral)) phase = 'mid';
    this.setPhase(phase, false);
    this.selected = -1;
    this.solo = -1;
    this.rewire();
    this.ui?.out?.sync();
    this.refresh(true);
  }

  // ---------- audio ----------

  dispose() {
    for (const st of this.stages) this.dropStages(st);
    this.lin?.port.postMessage('stop');
    super.dispose();
  }

  // Reconnect the chain after bands were added, removed or toggled, or a
  // band's filter nodes were replaced.
  rewire() {
    this.input.disconnect();
    this.input.connect(this.pre);
    for (const st of this.stages) st.output.disconnect();
    this.lin?.disconnect(); // (to the output, or muted while listening)
    this.soloNode.output.disconnect();
    for (const n of this.soloExtra || []) n.disconnect();
    this.soloExtra = [];
    let node = this.input;
    // linear phase: the whole EQ is the 'eqlin' worklet (this.lin); the
    // stages only hold the bands' sections
    if (this.lin) {
      this.sendLin(); // (stages rebuilt: kernels from their sections)
      node.connect(this.lin);
      node = this.lin;
    } else {
      this.bands.forEach((b, i) => {
        if (!b.on) return;
        node.connect(this.stages[i].input);
        node = this.stages[i].output;
      });
    }
    // the listen path is as late as the chain (linear phase), so turning
    // listening on or off does not jump
    if (!this.soloDelay) {
      this.soloDelay = this.ctx.createDelay(2);
      this.soloDelay.connect(this.out);
    }
    this.soloDelay.delayTime.value = this.lin ? linSizes(this.phase, this.ctx.sampleRate).latency / this.ctx.sampleRate : 0;
    if (this.solo >= 0) {
      // listening: the chain still runs, muted, so dynamic bands keep
      // detecting (their gain and curves stay live)
      if (!this.mute) {
        this.mute = this.ctx.createGain();
        this.mute.gain.value = 0;
        this.mute.connect(this.out);
      }
      node.connect(this.mute);
      this.applySolo();
      this.soloRoute(this.bands[this.solo].ch);
      return;
    }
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

  // A band's filter: { sos, sections, ch, dyn, input, output, extra }; a
  // dynamic band runs on the 'eqdyn' worklet (sections: its static curve;
  // live: its dynamic gain now, env / thr: detector level and threshold).
  makeStages(b, prev = null) {
    const dyn = this.dynNode(b);
    // a rebuilt dynamic band keeps what its auto threshold learned
    const st = { ch: b.ch, dyn, live: 0, env: -Infinity, thr: null, avg: prev?.avg ?? null };
    st.sos = dyn ? createDyn(this.ctx, d => this.onDyn(st, d)) : createSos(this.ctx);
    this.tune(st, b);
    return this.bandUnit(st, b.ch);
  }

  // Whether band b runs as its own 'eqdyn' node: a dynamic band at zero
  // latency (in linear phase, the 'eqlin' worklet does the dynamics).
  dynNode(b) { return isDyn(b) && !this.lin; }

  // Compute and set the band's sections (gain scale applied); a dynamic
  // band gets its parameters (the range scaled as the gain).
  tune(st, b) {
    const k = this.scale / 100, gain = TYPES[b.type].gain ? b.gain * k : 0;
    st.sections = bandSections({ ...b, gain }, this.ctx.sampleRate);
    if (!st.dyn) {
      st.sos.set(st.sections);
      return;
    }
    const { type, freq, q, slope } = b, d = b.dyn;
    st.sos.set({
      band: { type, freq: Math.min(freq, this.ctx.sampleRate * 0.4999), gain, q, slope },
      dyn: { range: d.range * k, thr: d.thr, auto: d.auto, atk: d.atk, rel: d.rel },
      seed: st.avg,
    });
  }

  // Stats from a dynamic band: redraw when its gain moved visibly.
  onDyn(st, d) {
    st.live = d.g;
    st.env = d.env;
    st.thr = d.thr;
    if (Number.isFinite(d.avg)) st.avg = d.avg;
    if (d.spec || st.spec) {
      // a spectral band: redraw while it acts (and once when it stops)
      if (Math.abs(d.g) > 0.05 || Math.abs(st.drawn ?? 0) > 0.05) this.curveDirty = true;
      st.spec = d.spec;
    } else if (Math.abs(d.g - (st.drawn ?? 0)) > 0.05) this.curveDirty = true;
    if (this.tipBand >= 0 && this.stages[this.tipBand] === st) this.tipLive?.();
  }

  // Band i's spectral mode on or off; it works in linear phase only, so
  // turning it on at zero latency switches to linear phase (mid).
  toggleSpectral(i) {
    const d = this.bands[i]?.dyn;
    if (!d) return;
    d.spectral = !d.spectral;
    if (d.spectral && !this.lin) this.setPhase('mid', false);
    this.updateBand(i);
    this.syncPhase();
    this.changed();
  }

  // Band i dynamic on or off (made with the defaults the first time).
  toggleDyn(i) {
    const b = this.bands[i];
    b.dyn = b.dyn ? { ...b.dyn, on: !b.dyn.on } : { ...DYN_DEF };
    this.updateBand(i);
    this.changed();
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
      nOut.connect(this.soloDelay);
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
      merge.connect(this.soloDelay);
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
    both.connect(this.soloDelay);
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
    if (this.stages[i].ch === b.ch && this.stages[i].dyn === this.dynNode(b)) {
      this.tune(this.stages[i], b);
      if (i === this.solo) this.applySolo();
    } else {
      const prev = this.stages[i];
      this.dropStages(prev);
      this.stages[i] = this.makeStages(b, prev);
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
    const out = this.outStage.shift();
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
      this.fillPanel();
      this.refresh(false);
    };
    addEventListener('webtools-tuning', this.onTuning);
    const a4Lab = lab('A4 =', a4);
    a4Lab.classList.add('tight');
    this.ui.out = this.buildOutput();
    // phase: zero latency, or linear phase at a resolution (its latency)
    const phase = el('select', 'eq-phase');
    const fs = this.ctx.sampleRate, ms = r => Math.round((linSizes(r, fs).latency / fs) * 1000);
    phase.append(el('option', null, '零延迟'), ...Object.entries(LIN_RES).map(([id, r]) => {
      const o = el('option', null, `线性 · ${r.label} ${ms(id)} ms`);
      o.value = id;
      return o;
    }));
    phase.options[0].value = 'min';
    phase.value = this.phase || 'min';
    phase.disabled = !hasWorklets;
    this.phaseTitle = '相位模式。零延迟：普通（最小相位）滤波器，没有延迟。线性相位：不改变相位，但有延迟、陡峭处会有前振铃；分辨率越高低频越准、延迟越大';
    phase.onchange = () => this.setPhase(phase.value);
    this.ui.phase = phase;
    const phaseLab = lab('相位', phase);
    phaseLab.classList.add('tight');
    top.append(lab('显示范围', range), a4Lab, phaseLab,
      this.ui.out.el);
    this.syncPhase();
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

    // console: a fold row under the keyboard, folded by default
    const con = el('div', 'eq-console' + (this.panelOpen ? ' open' : ''));
    const fold = el('button', 'eq-console-fold');
    const setFold = () => {
      fold.replaceChildren(icon(this.panelOpen ? 'expand' : 'right'), el('span', null, '控制台'));
      fold.title = this.panelOpen ? '收起控制台' : '展开控制台：用旋钮编辑所选频段';
    };
    setFold();
    fold.onclick = () => {
      this.panelOpen = !this.panelOpen;
      con.classList.toggle('open', this.panelOpen);
      setFold();
      this.changed();
    };
    const panel = el('div', 'eq-panel');
    con.append(fold, panel);
    box.appendChild(con);
    root.appendChild(box);
    // a press anywhere outside this EQ deselects its band
    this.onOutside = e => {
      // (its menus are on <body>: a pick there is not outside)
      if (this.selected >= 0 && !box.contains(e.target) && !e.target.closest?.('.eq-menu')) this.select(-1);
    };
    document.addEventListener('pointerdown', this.onOutside, true);

    Object.assign(this.ui, { canvas, wrap, keys, tip, panel });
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
  // curve at the cutoff, where a 2nd-order cut has gain Q (-3 dB at 0.707);
  // a tilt on its curve at the pivot (0 dB).
  nodePos(b) {
    const t = TYPES[b.type];
    // a cut's handle sits at its level at the cutoff: -3 dB, times the resonance
    const db = t.pivot ? 0 : t.gain ? b.gain
      : t.cut ? clamp(resonant(b) ? 20 * Math.log10(b.q * Math.SQRT1_2) : -3, -this.range, this.range) : 0;
    return { x: this.xf(b.freq), y: this.yg(db) };
  }

  // A dynamic band's range handle: on its vertical, range dB from its node.
  rangePos(b) {
    const p = this.nodePos(b), dy = this.yg(b.dyn.range) - this.yg(0);
    // at least 14 px from the node (so a range of 0 can still be grabbed: below it)
    return { x: p.x, y: p.y + (dy < 0 ? Math.min(dy, -14) : Math.max(dy, 14)) };
  }
  // The dynamic band whose range handle is at (x, y), nearer than its node.
  hitRange(x, y) {
    for (let i = this.bands.length - 1; i >= 0; i--) {
      const b = this.bands[i];
      if (!isDyn(b)) continue;
      const h = this.rangePos(b), p = this.nodePos(b);
      const dh = (h.x - x) ** 2 + (h.y - y) ** 2, dn = (p.x - x) ** 2 + (p.y - y) ** 2;
      if (dh <= 8 * 8 && dh < dn) return i;
    }
    return -1;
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
      const r = this.hitRange(p.x, p.y);
      if (r >= 0) {
        // a range handle: drag up or down for the range, Alt+click resets it
        const d = this.bands[r].dyn;
        this.selected = r;
        if (e.altKey) {
          d.range = DYN_DEF.range;
          this.updateBand(r);
          this.changed();
          return;
        }
        c.setPointerCapture(e.pointerId);
        drag = { range: true, i: r, y0: p.y, r0: d.range };
        this.dragging = r;
        this.refresh(false);
        return;
      }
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
      drag = { i, x0: p.x, y0: p.y, nx: np.x, ny: np.y, g0: this.bands[i].gain };
      this.dragging = i;
    });
    c.addEventListener('pointerleave', () => { this.hover = -1; this.ghost = null; });
    c.addEventListener('pointermove', e => {
      const p = pos(e);
      this.hover = this.hit(p.x, p.y);
      // near the 0 dB line on empty space: where a new band would start
      this.ghost = !drag && this.hover < 0 && Math.abs(p.y - this.yg(0)) <= 6 ? p.x : null;
      const onRange = !drag && this.hitRange(p.x, p.y) >= 0;
      if (onRange) this.ghost = null;
      c.style.cursor = onRange ? 'ns-resize' : this.hover >= 0 ? 'grab' : 'crosshair';
      if (!drag) return;
      c.style.cursor = drag.range ? 'ns-resize' : 'grabbing';
      const k = isFine(e) ? 0.1 : 1; // fine moves (DESIGN.md)
      if (drag.range) {
        const d = this.bands[drag.i].dyn;
        const v = drag.r0 + (this.gy(drag.y0 + (p.y - drag.y0) * k) - this.gy(drag.y0));
        d.range = !isFine(e) && Math.abs(this.yg(v) - this.yg(0)) < 6 ? 0 : clamp(v, -DYN_RANGE, DYN_RANGE);
        this.updateBand(drag.i);
        return;
      }
      const x = drag.nx + (p.x - drag.x0) * k;
      const y = drag.ny + (p.y - drag.y0) * k;
      const b = this.bands[drag.i];
      b.freq = clamp(this.fx(x), F_MIN, this.fHi);
      if (TYPES[b.type].pivot) {
        // the node stays on the 0 dB line; the drag changes the gain by
        // as much, snapping to 0 near it (not in fine moves)
        const g = drag.g0 + this.gy(y) - this.gy(drag.ny);
        b.gain = !isFine(e) && Math.abs(this.yg(g) - this.yg(0)) < 6 ? 0 : clamp(g, -GAIN_MAX, GAIN_MAX);
      } else if (TYPES[b.type].gain) {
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
      if (this.hit(p.x, p.y) >= 0 || this.hitRange(p.x, p.y) >= 0) return; // on a node or range handle: nothing (Alt+click resets)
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
      } else if (TYPES[b.type].noQ) {
        return; // nothing to turn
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

  // Phase mode: 'min' or a linear-phase resolution. The FIR node is made
  // or dropped and the chain rewired.
  setPhase(phase, save = true) {
    if (!hasWorklets) phase = 'min';
    else if (phase === 'min' && this.bands?.some(isSpectral)) phase = this.lin ? this.phase : 'mid';
    if (phase === this.phase && (phase === 'min') === !this.lin) {
      this.syncPhase();
      return;
    }
    this.phase = phase;
    if (this.lin) {
      this.lin.port.postMessage('stop');
      this.lin.disconnect();
      this.lin = null;
    }
    if (phase !== 'min') {
      this.lin = new AudioWorkletNode(this.ctx, 'eqlin', {
        outputChannelCount: [2], channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'speakers',
      });
      // the dynamic bands' stats, as their own nodes send them at zero latency
      this.lin.port.onmessage = e => {
        for (const d of e.data.stats || []) {
          const st = this.stages?.[d.i], b = this.bands[d.i];
          if (st && b && isDyn(b)) this.onDyn(st, d);
        }
      };
      this.linSent = this.dynSent = null;
    }
    if (this.stages) {
      // dynamic bands: their own nodes at zero latency, plain stages (the
      // sections) in linear phase
      this.stages.forEach((st, i) => {
        const b = this.bands[i];
        if (st.dyn === this.dynNode(b)) return;
        this.dropStages(st);
        this.stages[i] = this.makeStages(b, st);
      });
      for (const st of this.stages) st.spec = null;
      this.rewire();
      this.curveDirty = true;
    }
    this.syncPhase();
    if (save) this.changed();
  }

  // The phase select: its value; zero latency is off while a band is spectral.
  syncPhase() {
    const sel = this.ui?.phase;
    if (!sel) return;
    sel.value = this.phase || 'min';
    const spec = this.bands.some(isSpectral);
    sel.options[0].disabled = spec;
    sel.title = this.phaseTitle + (spec ? '。有频段开着「频谱」动态模式，只能用线性相位' : '');
  }

  // The FIR kernels from the static bands that are on (throttled: they are
  // redesigned at most every 40 ms while bands move).
  scheduleLin() {
    if (this.linTimer) return;
    this.linTimer = setTimeout(() => {
      this.linTimer = null;
      this.sendLin();
    }, 40);
  }
  // Everything is in it: the static curve of every band that is on (a
  // dynamic band's too), and the dynamic bands' parameters and shapes.
  sendLin() {
    if (!this.lin || !this.stages) return;
    const fs = this.ctx.sampleRate, sz = linSizes(this.phase, fs);
    const bands = this.bands.map((b, i) => ({ b, st: this.stages[i] }))
      .filter(x => x.b.on).map(x => ({ sections: x.st.sections, ch: x.b.ch }));
    const key = JSON.stringify([sz.L, bands]);
    if (key !== this.linSent) {
      this.linSent = key;
      this.lin.port.postMessage({ ...sz, paths: linKernels(bands, fs, sz.L) });
    }
    const k = this.scale / 100, dyn = [];
    this.bands.forEach((b, i) => {
      if (!b.on || !isDyn(b)) return;
      const { type, freq, q, slope } = b, d = b.dyn, gain = TYPES[type].gain ? b.gain * k : 0;
      const band = { type, freq: Math.min(freq, fs * 0.4999), gain, q, slope };
      dyn.push({
        i, ch: b.ch, spectral: !!d.spectral,
        p: { band, dyn: { range: d.range * k, thr: d.thr, auto: d.auto, atk: d.atk, rel: d.rel, fine: d.fine ?? DYN_DEF.fine }, seed: this.stages[i].avg },
      });
    });
    const dkey = JSON.stringify([sz.N, dyn.map(x => [x.i, x.ch, x.spectral, x.p.band, x.p.dyn])]);
    if (dkey === this.dynSent) return;
    this.dynSent = dkey;
    for (const x of dyn) x.shape = dynShape(x.p.band, x.p.dyn.range, fs, sz.N);
    this.lin.port.postMessage({ dyn });
  }

  // Band list or values changed: redraw the curve (the info box follows).
  refresh(_structural) {
    this.curveDirty = true;
    if (this.lin) this.scheduleLin();
    this.syncPhase();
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

  // Console (folded by default, under the keyboard): the selected band
  // with knobs: on/off, prev/next, type, slope, channel, knobs, listen,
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
    const setDyn = key => (v, final) => {
      const i = this.selected, d = this.bands[i]?.dyn;
      if (!d) return;
      d[key] = v;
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
      // dynamic: on/off, then its knobs (greyed while off)
      dyn: btn('eq-dyn-btn', '动态', '动态：增益随这个频段的电平变化（Bell、Shelf、Tilt Shelf）', () => this.toggleDyn(this.selected)),
      range: knob({ label: '范围', min: -DYN_RANGE, max: DYN_RANGE, def: DYN_DEF.range, bipolar: true, unit: 'dB', digits: 1, format: fmtDb, onChange: setDyn('range') }),
      thr: knob({ label: '阈值', min: THR_MIN, max: 0, def: DYN_DEF.thr, unit: 'dB', digits: 1, format: fmtDb, onChange: setDyn('thr') }),
      auto: btn('eq-dyn-btn', 'Auto', 'Auto：阈值自动跟随这个频段平时的电平（只在设定的阈值之上）', () => this.toggleAuto(this.selected)),
      spec: btn('eq-dyn-btn', '频谱', '频谱：只处理这个频段里超过阈值的频率（逐个频点检测），而不是整个频段一起变化；Auto 时阈值是每个频点周围频谱的平均电平，适合压共振峰、啸叫。只在线性相位下可用，打开会切到线性相位', () => this.toggleSpectral(this.selected)),
      atk: knob({ label: '启动', min: 0, max: 100, def: 50, unit: '%', digits: 0, format: v => Math.round(v) + ' %', onChange: setDyn('atk') }),
      rel: knob({ label: '释放', min: 0, max: 100, def: 50, unit: '%', digits: 0, format: v => Math.round(v) + ' %', onChange: setDyn('rel') }),
      fine: knob({ label: '精细', min: 0, max: 100, def: DYN_DEF.fine, unit: '%', digits: 0, format: v => Math.round(v) + ' %', onChange: setDyn('fine') }),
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
    const dynKnobs = el('div', 'eq-knobs eq-dyn-knobs');
    p.atkMs = el('span', 'knob-sub');
    p.relMs = el('span', 'knob-sub');
    p.atk.el.querySelector('.knob-val').after(p.atkMs);
    p.rel.el.querySelector('.knob-val').after(p.relMs);
    // spectral fineness, with the neighbourhood it comes to (only while spectral)
    p.fineOct = el('span', 'knob-sub');
    p.fine.el.querySelector('.knob-val').after(p.fineOct);
    p.fine.el.title = '精细：频谱模式每处压下（或提升）的宽度。越低越宽（0 % 约 2 个倍频程，像很小 Q 的钟形，大范围平滑地压）；越高越窄（100 % 约 1/24 个倍频程，像手术刀一样只动那几个频点）。下方显示宽度（倍频程）。拖动调整，双击输入，Alt+单击恢复 50 %';
    const dynBtns = el('div', 'eq-pgroup');
    dynBtns.append(p.dyn, p.auto, p.spec);
    dynKnobs.append(dynBtns, p.range.el, p.thr.el, p.atk.el, p.rel.el, p.fine.el);
    p.body.append(left, knobs, dynKnobs, right);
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
    p.slope.disabled = !!t.noSlope;
    p.ch.value = b.ch;
    p.freq.set(b.freq);
    p.note.textContent = noteText(b.freq);
    p.gain.set(b.gain);
    p.gain.setDisabled(!t.gain);
    p.q.set(b.q);
    p.q.setDef(Q_DEF);
    p.q.setDisabled(!resonant(b));
    // dynamic: the button only where the type can be; the knobs while on
    const canDyn = !!t.dyn && hasWorklets, dynOn = isDyn(b), d = b.dyn || DYN_DEF;
    p.dyn.disabled = !canDyn;
    p.dyn.classList.toggle('on', dynOn);
    p.range.set(d.range);
    p.thr.set(d.thr);
    p.auto.disabled = !dynOn;
    p.auto.classList.toggle('on', !!d.auto);
    p.spec.disabled = !dynOn;
    p.spec.classList.toggle('on', !!d.spectral);
    const fine = d.fine ?? DYN_DEF.fine;
    p.fine.el.hidden = !(dynOn && d.spectral);
    p.fine.set(fine);
    p.fineOct.textContent = octText(cutWidth(fine));
    p.atk.set(d.atk);
    p.rel.set(d.rel);
    for (const k of [p.range, p.thr, p.atk, p.rel]) k.setDisabled(!dynOn);
    p.atk.el.title = this.timeTitleFor(b.freq, d, 'atk');
    p.rel.el.title = this.timeTitleFor(b.freq, d, 'rel');
    // the times under the %, as the note under the frequency
    const t2 = dynTimes(b.freq, d);
    p.atkMs.textContent = fmtMsShort(t2.atk);
    p.relMs.textContent = fmtMsShort(t2.rel);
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

    // while listening: glow under the spectrum where the listen filter
    // passes, shade over it where it removes; both under the curves, so
    // they stay crisp (listenLayer)
    const nf = this.freqs.length;
    if (this.solo >= 0) {
      if (!this.soloMag || this.soloMag.length !== nf) this.soloMag = new Float32Array(nf);
      // 0..1 over LISTEN_FLOOR..0 dB
      this.soloMag.fill(0);
      addResponse(this.soloSections, this.freqs, this.ctx.sampleRate, this.soloMag);
      for (let k = 0; k < nf; k++) this.soloMag[k] = clamp(1 - this.soloMag[k] / LISTEN_FLOOR, 0, 1) || 0;
      g.drawImage(this.listenLayer('glow', nf, col), 0, 0, W, H);
    }

    // spectrum: input faint, output filled
    this.drawSpectrum(this.pre, dim, 0.18, false);
    this.drawSpectrum(this.post, beat, 0.22, true);

    if (this.solo >= 0) g.drawImage(this.listenLayer('shade', nf, col), 0, 0, W, H);

    // response curves
    if (this.curveDirty) {
      // One curve per channel: the white one is the stereo bands (what
      // every channel gets); each channel that has bands of its own gets a
      // colored curve, the stereo bands plus its own.
      const nf = this.freqs.length, shift = this.outStage.shift(), fs = this.ctx.sampleRate, k100 = this.scale / 100;
      const per = this.bands.map((b, i) => (b.on ? this.bandResponse(i, this.freqs, new Float32Array(nf)) : null));
      // dynamic bands: as they act now (live), and the area their range
      // spans (from the static curve to static + range)
      let moving = false;
      this.dynAreas = [];
      const live = per.map((r, i) => {
        const st = this.stages[i], b = this.bands[i];
        if (!r || !isDyn(b)) return r;
        const resp = g => addResponse(bandSections({ ...b, gain: b.gain * k100 + g }, fs), this.freqs, fs, new Float32Array(nf));
        this.dynAreas.push([i, r, resp(b.dyn.range * k100)]);
        st.drawn = st.live;
        if (Math.abs(st.live) < 0.05) return r;
        moving = true;
        if (b.dyn.spectral && st.spec) {
          // spectral: the dB it applies per bin, on top of the static curve
          const sp = st.spec, bin = linSizes(this.phase, fs).N / fs, out = Float32Array.from(r);
          for (let k = 0; k < nf; k++) {
            const x = Math.min(sp.length - 1, this.freqs[k] * bin), j = Math.min(sp.length - 2, Math.floor(x)), t = x - j;
            out[k] += sp[j] + (sp[j + 1] - sp[j]) * t;
          }
          return out;
        }
        return resp(st.live);
      });
      const sum = (ch, src) => {
        const t = new Float32Array(nf).fill(shift);
        src.forEach((r, i) => {
          if (r && (this.bands[i].ch === 'stereo' || this.bands[i].ch === ch)) for (let k = 0; k < nf; k++) t[k] += r[k];
        });
        return t;
      };
      // the curves as heard now; the static one too while dynamics move it
      this.curve = sum('stereo', live);
      this.staticCurve = moving ? sum('stereo', per) : null;
      this.chCurves = CH_IDS.filter(c => c !== 'stereo' && this.bands.some(b => b.on && b.ch === c)).map(c => [c, sum(c, live)]);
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
    // dynamic ranges: the band's color between its static curve and the
    // static curve + range
    for (const [i, r0, r1] of this.dynAreas) {
      const b = this.bands[i];
      g.beginPath();
      for (let k = 0; k < n; k++) {
        const y = clamp(this.yg(r1[k]), -2, H + 2);
        if (k) g.lineTo(px(k), y); else g.moveTo(0, y);
      }
      for (let k = n - 1; k >= 0; k--) g.lineTo(px(k), clamp(this.yg(r0[k]), -2, H + 2));
      g.closePath();
      g.fillStyle = b.ch !== 'stereo' ? col('--ch-' + b.ch) : beat;
      g.globalAlpha = 0.16;
      g.fill();
      g.globalAlpha = 1;
    }
    if (this.staticCurve) { // where the curve rests, faint, while dynamics move it
      g.globalAlpha = 0.35;
      stroke(this.staticCurve, text);
      g.globalAlpha = 1;
    }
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
      if (CH_MARK[b.ch]) {
        // channel letter under the node; above it while a dynamic band's
        // range handle sits just below (where the letter would be)
        const hy = isDyn(b) ? this.rangePos(b).y - p.y : 0;
        g.fillStyle = text;
        g.fillText(CH_MARK[b.ch], p.x, p.y + (hy > 0 && hy < 32 ? -17 : 17));
        g.fillStyle = col('--on-play') || '#000';
      }
      if (isDyn(b)) {
        // dynamic: a thin outer ring, and the range handle (a triangle
        // pointing the way the range goes) on the band's vertical
        g.beginPath();
        g.arc(p.x, p.y, 11.5, 0, Math.PI * 2);
        g.lineWidth = 1.5;
        g.strokeStyle = b.ch !== 'stereo' ? col('--ch-' + b.ch) : beat;
        g.stroke();
        const h = this.rangePos(b), tri = up => {
          g.beginPath();
          g.moveTo(h.x - 6, h.y - 4 * up); g.lineTo(h.x + 6, h.y - 4 * up); g.lineTo(h.x, h.y + 5 * up);
          g.closePath();
          g.fill();
        };
        g.fillStyle = text;
        if (Math.abs(b.dyn.range) < 0.05) { // no range yet: a small up / down pair
          g.save();
          g.translate(0, -3); g.scale(1, 1); tri(-0.55);
          g.translate(0, 6); tri(0.55);
          g.restore();
        } else tri(b.dyn.range > 0 ? -1 : 1);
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

  // Output control (shared/rack/output.js) with the EQ's gain scale.
  buildOutput() {
    const scaleRow = paramRow({ id: 'scale', label: '增益缩放', min: -200, max: 200, def: 100, step: 1, unit: '%' }, this.scale, v => {
      this.scale = clamp(Math.round(v), -200, 200);
      this.stages.forEach((st, i) => this.tune(st, this.bands[i]));
      this.curveDirty = true;
      this.changed();
    });
    scaleRow.title = '按比例缩放所有频段的增益（切除、陷波不受影响）；负值为反向';
    const out = outputControl(this.outStage, {
      extra: [scaleRow],
      onChange: () => { this.curveDirty = true; this.changed(); },
    });
    const sync = out.sync;
    out.sync = () => { sync(); scaleRow.setValue(this.scale); };
    return out;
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

  // Listen layers, cached images with dithering (random noise below one
  // 8-bit step), because a smooth gradient over such close colors shows
  // bands ("stripes"). 'glow' lights what the listen filter passes and goes
  // under the spectrum, so the spectrum stays readable in it (a light glow
  // over it would wash it out); 'shade' darkens what it removes and goes
  // over the spectrum, dimming it there. Rebuilt only when the filter, the
  // size or the theme changes.
  listenLayer(kind, n, col) {
    const W = Math.max(1, Math.round(this.W)), H = Math.max(1, Math.round(this.H));
    const glow = kind === 'glow';
    const color = col(glow ? '--glow' : '--shade');
    const max = +col(glow ? '--glow-max' : '--shade-max') || (glow ? 0.1 : 0.6);
    let key = [W, H, color, max];
    for (let k = 0; k < n; k += 8) key.push(this.soloMag[k].toFixed(4));
    key = key.join('|');
    this.layers = this.layers || {};
    const cache = this.layers[kind] || (this.layers[kind] = { canvas: document.createElement('canvas') });
    if (key === cache.key) return cache.canvas;
    cache.key = key;
    const m = color.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
    const [r0, g0, b0] = m ? [1, 2, 3].map(i => parseInt(m[i], 16)) : [0, 0, 0];
    const alpha = new Float32Array(W);
    for (let x = 0; x < W; x++) {
      const v = Math.min(1, this.soloMag[Math.min(n - 1, Math.round((x / (W - 1 || 1)) * (n - 1)))]);
      alpha[x] = 255 * max * (glow ? v : 1 - v);
    }
    const c = cache.canvas;
    c.width = W;
    c.height = H;
    const cg = c.getContext('2d');
    const img = cg.createImageData(W, H), d = img.data;
    for (let y = 0, i = 0; y < H; y++) {
      for (let x = 0; x < W; x++, i += 4) {
        const r = Math.random() - 0.5; // dither: one random offset per pixel
        d[i] = r0 + r;
        d[i + 1] = g0 + r;
        d[i + 2] = b0 + r;
        d[i + 3] = alpha[x] + r;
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
    const dyn = act('dynamic', '动态：增益随这个频段的电平变化', i => this.toggleDyn(i));
    const text = el('div', 'eq-tip-text');
    const solo = this.listenButton(() => this.tipBand);
    const del = act('close', '删除此频段', i => this.removeBand(i));
    // channel: shows the current one; click for the list
    const ch = el('button', 'eq-tip-ch');
    ch.onclick = () => {
      const i = this.tipBand;
      if (i >= 0) this.menu(ch, CHANNELS, this.bands[i].ch, id => this.setChannel(i, id));
    };
    // Layout: a bar of buttons (band on, type, slope, dynamic | listen,
    // channel, delete), the values in one line (frequency, note, gain, Q),
    // and for a dynamic band its values in a section underneath.
    const slope = el('button', 'eq-tip-slope');
    const bar = el('div', 'eq-tip-bar');
    bar.append(on, type, slope, dyn, el('span', 'eq-tip-gap'), solo, ch, del);
    const dynText = el('div', 'eq-tip-dyn');
    tip.append(bar, text, dynText);
    this.tipParts = { on, type, text, solo, ch, dyn, dynText, slope };
    // a dynamic band's threshold readout follows the auto threshold
    this.tipLive = () => {
      const i = this.tipBand, b = this.bands[i], chip = dynText.querySelector('[data-kind="auto"]');
      if (chip && b?.dyn?.auto) chip.textContent = this.autoText(i);
    };
    // the wheel works on the box as on its node
    tip.addEventListener('wheel', e => this.wheelBand(this.tipBand, e), { passive: false });
    // the slope: a button in the bar (a slash and the dB/oct), a menu of
    // the slopes this type has
    slope.onclick = () => {
      const i = this.tipBand;
      if (i < 0) return;
      const b = this.bands[i];
      this.tipEditing = i; // keep the box on this band while the menu is open
      this.menu(slope, TYPES[b.type].slopes.map(sl => [sl, slopeText(sl)]), b.slope, sl => {
        b.slope = sl;
        this.updateBand(i);
        this.changed();
      }, () => { this.tipEditing = null; });
    };
    // drag a value up or down (Shift for fine), Alt+click for its default
    const valueSpec = kind => {
      const i = this.tipBand, b = this.bands[i];
      if (!b) return null;
      const set = key => (v, final) => {
        b[key] = v;
        this.updateBand(i);
        if (final) this.changed();
      };
      if (kind === 'freq' || kind === 'note') {
        return { get: () => b.freq, set: set('freq'), min: F_MIN, max: this.fHi, log: true, per: 0.01 };
      }
      if (kind === 'gain') return { get: () => b.gain, set: set('gain'), min: -GAIN_MAX, max: GAIN_MAX, per: 0.1, def: 0 };
      if (kind === 'q') return { get: () => b.q, set: set('q'), min: Q_MIN, max: Q_MAX, log: true, per: 0.01, def: Q_DEF };
      if (b.dyn) {
        const setD = key => (v, final) => {
          b.dyn[key] = v;
          this.updateBand(i);
          if (final) this.changed();
        };
        if (kind === 'range') return { get: () => b.dyn.range, set: setD('range'), min: -DYN_RANGE, max: DYN_RANGE, per: 0.1, def: DYN_DEF.range };
        if (kind === 'atk' || kind === 'rel') return { get: () => b.dyn[kind], set: setD(kind), min: 0, max: 100, per: 0.5, def: 50 };
        if (kind === 'fine') return { get: () => b.dyn.fine ?? DYN_DEF.fine, set: setD('fine'), min: 0, max: 100, per: 0.5, def: DYN_DEF.fine };
        if (kind === 'thr') return { get: () => b.dyn.thr, set: setD('thr'), min: THR_MIN, max: 0, per: 0.1, def: DYN_DEF.thr };
      }
      return null;
    };
    const dragOpts = {
      onStart: () => { this.tipEditing = this.tipBand; },
      onEnd: () => { this.tipEditing = null; },
    };
    dragValues(text, valueSpec, dragOpts);
    dragValues(dynText, valueSpec, dragOpts);
    // double-click (or right-click) a value to type it
    const editValue = e => {
      const line = e.target.closest('[data-kind]'), i = this.tipBand;
      if (!line || i < 0 || line.dataset.kind === 'slope') return;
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
      } else if (b.dyn && (kind === 'range' || kind === 'atk' || kind === 'rel' || kind === 'thr' || kind === 'fine')) {
        const commitD = (key, v) => {
          if (i >= this.bands.length) return;
          b.dyn[key] = v;
          this.updateBand(i);
          this.changed();
        };
        if (kind === 'range') {
          promptNumber(line, +b.dyn.range.toFixed(1), { ...opts, step: 0.1, unit: 'dB', onCommit: v => commitD('range', clamp(v, -DYN_RANGE, DYN_RANGE)) });
        } else if (kind === 'thr') {
          promptNumber(line, +b.dyn.thr.toFixed(1), { ...opts, step: 0.1, unit: 'dB', onCommit: v => commitD('thr', clamp(v, THR_MIN, 0)) });
        } else {
          promptNumber(line, Math.round(b.dyn[kind] ?? DYN_DEF[kind]), { ...opts, step: 1, unit: '%', onCommit: v => commitD(kind, clamp(v, 0, 100)) });
        }
      } else done();
    };
    onEdit(text, editValue);
    onEdit(dynText, editValue);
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
    // (the slope is a button in the bar; a flat tilt has none, its gain as
    // a slope instead: it reaches the gain FLAT_TILT_OCT octaves away)
    if (t.noSlope) rows.push([(b.gain >= 0 ? '+' : '−') + Math.abs(b.gain / FLAT_TILT_OCT).toFixed(2) + ' dB/oct', 'tilt']);
    // the dynamic section: [label, value, kind]
    const dynRows = isDyn(b) ? [['范围', fmtDb(b.dyn.range), 'range'], ['阈值', fmtDb(b.dyn.thr), 'thr'],
      ['启动', Math.round(b.dyn.atk) + ' %', 'atk'], ['释放', Math.round(b.dyn.rel) + ' %', 'rel']] : [];
    // the times the % come to at this frequency, beside them
    const ms = isDyn(b) ? dynTimes(b.freq, b.dyn) : null;
    for (const r of dynRows) if (r[2] === 'atk' || r[2] === 'rel') r.push(fmtMsShort(ms[r[2]]));
    // spectral: its fineness, with the neighbourhood it comes to
    if (isSpectral(b)) {
      const fine = b.dyn.fine ?? DYN_DEF.fine;
      dynRows.push(['精细', Math.round(fine) + ' %', 'fine', octText(cutWidth(fine))]);
    }
    const lines = [...rows.map(r => r[0]), ...dynRows.map(r => r[1] + (r[3] || '')), isDyn(b) && b.dyn.auto, isDyn(b) && b.dyn.spectral];
    const key = [i, ...lines, b.slope, b.on, b.type, b.ch, this.solo === i, Math.round(p.x), Math.round(p.y), this.W, this.H].join('|');
    if (key === this.tipKey) return;
    this.tipKey = key;
    const { on, type, text, solo, ch, dyn, dynText, slope } = this.tipParts;
    slope.hidden = !!t.noSlope;
    slope.replaceChildren(el('span', 'eq-tip-slash', '/'), el('span', null, b.slope === BRICKWALL ? 'BW' : String(b.slope)));
    slope.title = '斜率：' + slopeText(b.slope) + '（点击选择）';
    dyn.hidden = !t.dyn || !hasWorklets;
    dyn.classList.toggle('on', isDyn(b));
    type.replaceChildren(icon(b.type));
    type.title = '滤波器类型：' + t.label + '（点击切换）';
    const chInfo = CHANNELS.find(c => c[0] === b.ch);
    ch.textContent = chInfo[1];
    ch.title = chInfo[2] + '（点击切换）';
    ch.classList.toggle('on', b.ch !== 'stereo');
    const item = ([l, kind], k) => {
      const d = el('span', k === 1 ? 'eq-tip-note' : null, l);
      d.dataset.kind = kind;
      d.title = kind === 'slope' ? '斜率（点击选择）'
        : kind === 'tilt' ? `每个倍频程的倾斜，由增益决定（增益是离中心 ${FLAT_TILT_OCT} 个倍频程处的电平）`
        : kind === 'freq' || kind === 'note' ? '上下拖动调整（Shift 精细）；双击输入频率或音名（如 G5+10）'
        : '上下拖动调整（Shift 精细）；双击输入；Alt+单击恢复默认';
      return d;
    };
    const line = items => {
      const d = el('div', 'eq-tip-line');
      d.append(...items);
      return d;
    };
    const spans = rows.map(item);
    text.replaceChildren(line(spans)); // frequency, note, gain, Q in one line
    dynText.hidden = !dynRows.length;
    dynText.replaceChildren(...dynRows.map(([label, v, kind, sub]) => {
      const d = el('div', 'eq-tip-dv');
      d.dataset.kind = kind;
      d.append(el('span', 'l', label), el('span', 'v', v));
      if (sub) d.append(el('span', 'ms', sub));
      d.title = this.valueTitle(i, kind);
      if (kind === 'range') {
        // the spectral switch beside the range
        const sp = el('button', 'eq-tip-auto' + (b.dyn.spectral ? ' on' : ''), '频谱');
        sp.dataset.kind = 'spec';
        sp.title = '点击开关' + '频谱：只处理这个频段里超过阈值的频率（逐个频点检测），而不是整个频段一起变化；Auto 时阈值是每个频点周围频谱的平均电平，适合压共振峰、啸叫。只在线性相位下可用，打开会切到线性相位';
        sp.onclick = () => this.toggleSpectral(i);
        d.append(sp);
      }
      if (kind === 'thr') {
        // the Auto switch beside the threshold (with the threshold it has now)
        const a = el('button', 'eq-tip-auto' + (b.dyn.auto ? ' on' : ''), this.autoText(i));
        a.dataset.kind = 'auto';
        a.title = '点击开关 Auto：阈值自动跟随这个频段平时的电平，只在上面设定的阈值之上工作（更轻的声音不触发，也不参与估计）';
        a.onclick = () => this.toggleAuto(i);
        d.append(a);
      }
      return d;
    }));
    on.classList.toggle('on', b.on);
    solo.classList.toggle('on', this.solo === i);
    tip.hidden = false;
    const w = tip.offsetWidth, h = tip.offsetHeight;
    // up and to the right of the node; near the right edge it stays at the
    // edge, so it slides on to above the node (it is above or below it,
    // never over it) instead of jumping to the other side
    let x = Math.min(p.x + 18, this.W - 4 - w), y = p.y - h - 12;
    if (y < 4) y = p.y + 18;
    y = Math.max(4, Math.min(y, this.H - h - 4));
    tip.style.left = Math.max(4, x) + 'px';
    tip.style.top = y + 'px';
  }

  // The Auto switch's text: with the threshold auto works at now, when on.
  autoText(i) {
    const d = this.bands[i].dyn, t = this.stages[i]?.thr;
    // (spectral: a threshold per frequency, relative to its neighbourhood)
    if (d.auto && d.spectral) return 'Auto 相对';
    return d.auto && Number.isFinite(t) ? 'Auto ' + fmtDb(t).replace(' dB', '') : 'Auto';
  }

  toggleAuto(i) {
    const d = this.bands[i]?.dyn;
    if (!d) return;
    d.auto = !d.auto;
    this.updateBand(i);
    this.changed();
  }
  valueTitle(i, kind) {
    if (kind === 'fine') return '精细：频谱模式每处压下（或提升）的宽度。越低越宽（0 % 约 2 个倍频程，像很小 Q 的钟形，大范围平滑地压）；越高越窄（100 % 约 1/24 个倍频程，像手术刀一样只动那几个频点）。下方显示宽度（倍频程）。拖动调整，双击输入，Alt+单击恢复 50 %';
    return kind === 'range' ? '动态范围：最多在静态增益上再变化多少；负值压缩，正值扩展（也可拖动图上的小三角）。拖动调整，双击输入，Alt+单击恢复默认'
      : kind === 'thr' ? '阈值：这个频段的电平超过它才开始动作；Auto 打开时是最低阈值，自动阈值只在它之上。拖动调整，双击输入，Alt+单击恢复默认'
      : this.timeTitle(i, kind);
  }
  timeTitle(i, kind) {
    return this.timeTitleFor(this.bands[i].freq, this.bands[i].dyn, kind);
  }
  timeTitleFor(freq, dyn, kind) {
    const ms = dynTimes(freq, dyn)[kind];
    return (kind === 'atk' ? '启动' : '释放') + `：50 % 为自动（随频率变化），0 % 为自动的 1/4，100 % 为 4 倍；现在约 ${ms < 10 ? ms.toFixed(1) : Math.round(ms)} ms。拖动调整，双击输入，Alt+单击恢复 50 %`;
  }

  // Small menu under `anchor`: items are [id, label, title, iconName?];
  // the current id is marked; onPick(id) on a click.
  menu(anchor, items, current, onPick, onClose = null) {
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
      if (onClose) onClose();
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
