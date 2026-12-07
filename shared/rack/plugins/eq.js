// Parametric EQ on BiquadFilterNodes (RBJ "Audio EQ Cookbook" filters).
//
// Signal: input -> enabled bands in order -> output gain -> output.
// While a band is listened to (solo), input -> that band's region -> output
// gain instead. Analysers tap the input (pre) and the output gain (post).
//
// Editing, on the graph:
//   double-click empty space   add a band there (cut filters near the edges)
//   drag a node                frequency and gain; Shift for fine moves
//   mouse wheel on a node      Q (bandwidth)
//   double-click a node        reset its gain to 0 dB
//   right-click a node, Delete remove it
// Listen (headphones, in the info box and the panel) works while held;
// dragging sideways while holding sweeps the frequency.
// The panel below edits the selected band (knobs, type, on/off, listen);
// the keyboard under the graph shows the notes, and clicking a key moves
// the selected band to that note.

import { Plugin, dbToGain } from '../plugin.js';
import { el } from '../../dom.js';
import { isFine, knob } from '../../controls.js';
import { iconButton } from '../../icons.js';

const F_MIN = 20, F_MAX = 20000;
const Q_MIN = 0.1, Q_MAX = 30;
const GAIN_MAX = 30;
const MAX_BANDS = 16;
const RANGES = [6, 12, 18, 30];
const SPEC_TOP = 0, SPEC_BOTTOM = -90;   // spectrum dB shown, top to bottom
const SPEC_TILT = 4.5;                   // dB per octave, pivot at 1 kHz

// Band types. `node` is the BiquadFilterNode type. Web Audio treats Q of
// lowpass/highpass as a resonance in dB, so those convert from plain Q.
export const TYPES = {
  bell:      { label: '钟形', node: 'peaking', gain: true, q: true },
  lowshelf:  { label: '低搁架', node: 'lowshelf', gain: true, q: false },
  highshelf: { label: '高搁架', node: 'highshelf', gain: true, q: false },
  lowcut:    { label: '低切', node: 'highpass', gain: false, q: true, qDb: true },
  highcut:   { label: '高切', node: 'lowpass', gain: false, q: true, qDb: true },
  notch:     { label: '陷波', node: 'notch', gain: false, q: true },
};

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
// Short form for labels: 50, 500, 1k, 1.5k, 10k (no trailing zeros).
const fmtFreq = f => (f >= 1000 ? +(f / 1000).toFixed(f >= 10000 ? 1 : 2) + 'k' : Math.round(f) + '');
// Readouts: 136.4 Hz, 1.25 kHz.
const fmtHz = f => (f >= 1000 ? (f / 1000).toFixed(f >= 10000 ? 1 : 2) + ' kHz' : f.toFixed(f >= 100 ? 1 : 2) + ' Hz');
const fmtDb = db => (Math.abs(db) < 0.05 ? '0.0' : (db > 0 ? '+' : '−') + Math.abs(db).toFixed(1)) + ' dB';

// Notes, A4 = 440 Hz, middle C = C4.
const NOTES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const BLACK = new Set([1, 3, 6, 8, 10]);
const midiOf = f => 69 + 12 * Math.log2(f / 440);
const freqOf = m => 440 * Math.pow(2, (m - 69) / 12);
const noteName = m => NOTES[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1);
// "C#3 −28": nearest note and the offset in cents.
export function noteText(f) {
  const m = midiOf(f), r = Math.round(m), c = Math.round((m - r) * 100);
  return noteName(r) + (c ? ` ${c > 0 ? '+' : '−'}${Math.abs(c)}` : '');
}

// What a band's listen (solo) filter passes: the region the band acts on.
const SOLO = {
  bell: 'bandpass', notch: 'bandpass',
  lowshelf: 'lowpass', lowcut: 'lowpass',
  highshelf: 'highpass', highcut: 'highpass',
};

export class EqPlugin extends Plugin {
  static id = 'eq';
  static label = '参数均衡器';

  constructor(ctx) {
    super(ctx);
    this.bands = [];          // { type, freq, gain, q, on }
    this.nodes = [];          // BiquadFilterNode per band
    this.out = ctx.createGain();
    this.outDb = 0;
    this.range = 12;
    this.selected = -1;
    this.solo = -1;           // band being listened to (not saved)
    this.soloNode = ctx.createBiquadFilter();
    this.pre = this.analyser();
    this.post = this.analyser();
    this.input.connect(this.pre);
    this.out.connect(this.post);
    this.out.connect(this.output);
    this.rewire();
  }

  analyser() {
    const a = this.ctx.createAnalyser();
    a.fftSize = 8192;
    a.smoothingTimeConstant = 0.8;
    return a;
  }

  // ---------- state ----------

  getState() {
    return { bands: this.bands.map(b => ({ ...b })), output: this.outDb, range: this.range };
  }

  setState(s) {
    this.bands = (s.bands || []).filter(b => TYPES[b.type]).slice(0, MAX_BANDS).map(b => ({
      type: b.type,
      freq: clamp(+b.freq || 1000, F_MIN, F_MAX),
      gain: clamp(+b.gain || 0, -GAIN_MAX, GAIN_MAX),
      q: clamp(+b.q || 1, Q_MIN, Q_MAX),
      on: b.on !== false,
    }));
    this.outDb = clamp(+s.output || 0, -24, 24);
    this.range = RANGES.includes(s.range) ? s.range : 12;
    this.selected = -1;
    this.solo = -1;
    this.rewire();
    this.refresh(true);
  }

  // ---------- audio ----------

  // Rebuild the filter chain after bands were added, removed or toggled.
  rewire() {
    this.input.disconnect();
    this.input.connect(this.pre);
    for (const n of this.nodes) n.disconnect();
    this.soloNode.disconnect();
    this.nodes = this.bands.map(b => {
      const n = this.ctx.createBiquadFilter();
      this.applyBand(n, b);
      return n;
    });
    this.out.gain.value = dbToGain(this.outDb);
    if (this.solo >= 0) {
      this.applySolo();
      this.input.connect(this.soloNode);
      this.soloNode.connect(this.out);
      return;
    }
    let node = this.input;
    this.bands.forEach((b, i) => {
      if (!b.on) return;
      node.connect(this.nodes[i]);
      node = this.nodes[i];
    });
    node.connect(this.out);
    this.out.gain.value = dbToGain(this.outDb);
  }

  applyBand(n, b) {
    const t = TYPES[b.type];
    n.type = t.node;
    n.frequency.value = b.freq;
    n.gain.value = t.gain ? b.gain : 0;
    n.Q.value = t.qDb ? 20 * Math.log10(b.q) : b.q;
  }

  applySolo() {
    const b = this.bands[this.solo], n = this.soloNode;
    n.type = SOLO[b.type];
    n.frequency.value = b.freq;
    // bandpass: the band's own width; the others a plain 2nd-order slope
    n.Q.value = n.type === 'bandpass' ? b.q : 0;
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
    this.applyBand(this.nodes[i], this.bands[i]);
    if (i === this.solo) this.applySolo();
    this.refresh(false);
  }

  addBand(type, freq, gain) {
    if (this.bands.length >= MAX_BANDS) return -1;
    const q = TYPES[type].qDb ? Math.SQRT1_2 : 1;
    this.bands.push({ type, freq: clamp(freq, F_MIN, F_MAX), gain: TYPES[type].gain ? gain : 0, q, on: true });
    this.selected = this.bands.length - 1;
    this.rewire();
    this.refresh(true);
    this.changed();
    return this.selected;
  }

  removeBand(i) {
    this.bands.splice(i, 1);
    if (this.selected === i) this.selected = -1;
    else if (this.selected > i) this.selected--;
    if (this.solo === i) this.solo = -1;
    else if (this.solo > i) this.solo--;
    this.recent = this.hover = -1;
    this.rewire();
    this.refresh(true);
    this.changed();
  }

  // Total response in dB at the given frequencies (bands that are on).
  response(freqs) {
    const total = new Float32Array(freqs.length);
    const mag = new Float32Array(freqs.length), phase = new Float32Array(freqs.length);
    this.bands.forEach((b, i) => {
      if (!b.on) return;
      this.nodes[i].getFrequencyResponse(freqs, mag, phase);
      for (let k = 0; k < freqs.length; k++) total[k] += 20 * Math.log10(mag[k]);
    });
    const out = this.outDb;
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
    const outNum = el('input', 'param-num');
    outNum.type = 'number';
    outNum.step = 0.1;
    outNum.value = this.outDb;
    outNum.onchange = () => {
      const v = parseFloat(outNum.value);
      if (Number.isFinite(v)) {
        this.outDb = clamp(v, -24, 24);
        this.out.gain.value = dbToGain(this.outDb);
        this.changed();
      }
      outNum.value = this.outDb;
    };
    const lab = (text, ...kids) => {
      const l = el('label', 'eq-ctl');
      l.append(el('span', 'param-label', text), ...kids);
      return l;
    };
    top.append(lab('显示范围', range), lab('输出', outNum, el('span', 'param-unit', 'dB')),
      el('span', 'eq-help', '双击添加频段 · 拖动调整 · 滚轮改 Q · 右键删除'));
    box.appendChild(top);

    const wrap = el('div', 'eq-graph');
    const canvas = el('canvas');
    canvas.tabIndex = 0;
    wrap.appendChild(canvas);
    box.appendChild(wrap);
    const tip = this.buildTip();
    wrap.appendChild(tip);
    const keys = el('canvas', 'eq-keys');
    box.appendChild(keys);

    const panel = el('div', 'eq-panel');
    box.appendChild(panel);
    root.appendChild(box);

    Object.assign(this.ui, { canvas, wrap, keys, panel, tip, outNum });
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
    for (let k = 0; k < n; k++) this.freqs[k] = this.fx((k / (n - 1)) * this.W);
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
    const db = t.gain ? b.gain : t.qDb ? clamp(20 * Math.log10(b.q), -this.range, this.range) : 0;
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
      this.selected = i;
      this.refresh(false);
      if (i < 0) return;
      c.setPointerCapture(e.pointerId);
      const np = this.nodePos(this.bands[i]);
      drag = { i, x0: p.x, y0: p.y, nx: np.x, ny: np.y };
      this.dragging = i;
    });
    c.addEventListener('pointerleave', () => { this.hover = -1; });
    c.addEventListener('pointermove', e => {
      const p = pos(e);
      this.hover = this.hit(p.x, p.y);
      c.style.cursor = this.hover >= 0 ? 'grab' : 'crosshair';
      if (!drag) return;
      c.style.cursor = 'grabbing';
      const k = isFine(e) ? 0.1 : 1; // fine moves (DESIGN.md)
      const x = drag.nx + (p.x - drag.x0) * k;
      const y = drag.ny + (p.y - drag.y0) * k;
      const b = this.bands[drag.i];
      b.freq = clamp(this.fx(x), F_MIN, F_MAX);
      if (TYPES[b.type].gain) b.gain = clamp(this.gy(y), -GAIN_MAX, GAIN_MAX);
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
      const i = this.hit(p.x, p.y);
      if (i >= 0) {
        this.bands[i].gain = 0;
        this.updateBand(i);
        this.changed();
        return;
      }
      const f = this.fx(p.x);
      const type = f < 30 ? 'lowcut' : f > 15000 ? 'highcut' : 'bell';
      this.addBand(type, f, clamp(this.gy(p.y), -this.range, this.range));
    });
    c.addEventListener('contextmenu', e => {
      e.preventDefault();
      const p = pos(e);
      const i = this.hit(p.x, p.y);
      if (i >= 0) this.removeBand(i);
    });
    c.addEventListener('wheel', e => {
      const p = pos(e);
      let i = this.hit(p.x, p.y);
      if (i < 0) i = this.selected;
      if (i < 0 || !TYPES[this.bands[i].type].q) return;
      e.preventDefault();
      const b = this.bands[i];
      b.q = clamp(b.q * Math.exp(-e.deltaY * 0.002), Q_MIN, Q_MAX);
      this.selected = i;
      this.updateBand(i);
      clearTimeout(this.wheelSave);
      this.wheelSave = setTimeout(() => this.changed(), 300);
    }, { passive: false });
    c.addEventListener('keydown', e => {
      if ((e.key === 'Delete' || e.key === 'Backspace') && this.selected >= 0) {
        e.preventDefault();
        this.removeBand(this.selected);
      }
    });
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

  // Keyboard under the graph: click a key to move the selected band there.
  bindKeys(k) {
    const keyAt = e => {
      const x = e.clientX - k.getBoundingClientRect().left;
      return Math.round(midiOf(this.fx(x)));
    };
    k.addEventListener('pointermove', e => { this.hoverKey = keyAt(e); });
    k.addEventListener('pointerleave', () => { this.hoverKey = null; });
    k.addEventListener('pointerdown', e => {
      const i = this.selected;
      if (e.button !== 0 || i < 0) return;
      this.bands[i].freq = clamp(freqOf(keyAt(e)), F_MIN, F_MAX);
      this.updateBand(i);
      this.changed();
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
      freq: knob({ label: '频率', min: F_MIN, max: F_MAX, def: 1000, log: true, unit: 'Hz', digits: 1, format: fmtHz, onChange: set('freq') }),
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
    p.type.onchange = () => {
      const b = this.bands[this.selected];
      b.type = p.type.value;
      if (TYPES[b.type].qDb) b.q = Math.SQRT1_2;
      if (!TYPES[b.type].gain) b.gain = 0;
      this.updateBand(this.selected);
      this.changed();
    };
    const nav = el('div', 'eq-nav');
    nav.append(btn('eq-step', '‹', '上一个频段', () => step(-1)), p.idx, btn('eq-step', '›', '下一个频段', () => step(1)));
    const left = el('div', 'eq-pgroup');
    const line = el('div', 'eq-pline');
    line.append(p.on, p.type);
    left.append(nav, line);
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
    p.empty.hidden = !!b;
    p.body.hidden = !b;
    if (!b) return;
    const t = TYPES[b.type];
    p.idx.textContent = `${i + 1} / ${this.bands.length}`;
    p.on.classList.toggle('on', b.on);
    p.type.value = b.type;
    p.freq.set(b.freq);
    p.gain.set(b.gain);
    p.gain.setDisabled(!t.gain);
    p.q.set(b.q);
    p.q.setDef(t.qDb ? Math.SQRT1_2 : 1);
    p.q.setDisabled(!t.q);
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
    g.font = '11px ' + col('--font-num');
    g.textBaseline = 'bottom';
    for (const f of [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000]) {
      const x = Math.round(this.xf(f)) + 0.5;
      g.strokeStyle = grid;
      g.globalAlpha = f === 100 || f === 1000 || f === 10000 ? 0.6 : 0.3;
      g.beginPath(); g.moveTo(x, 0); g.lineTo(x, H); g.stroke();
      g.globalAlpha = 1;
      g.fillStyle = dim;
      if (f > 20 && f < 20000) g.fillText(fmtFreq(f), x + 3, H - 2);
    }
    const step = this.range <= 6 ? 2 : this.range <= 12 ? 3 : 6;
    g.textBaseline = 'middle';
    for (let db = -this.range; db <= this.range; db += step) {
      const y = Math.round(this.yg(db)) + 0.5;
      g.strokeStyle = grid;
      g.globalAlpha = db === 0 ? 0.8 : 0.25;
      g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.stroke();
      g.globalAlpha = 1;
      g.fillStyle = dim;
      if (db !== -this.range && db !== this.range) g.fillText((db > 0 ? '+' : '') + db, 4, y);
    }

    // spectrum: input faint, output filled
    this.drawSpectrum(this.pre, dim, 0.18, false);
    this.drawSpectrum(this.post, beat, 0.22, true);

    // response curves
    if (this.curveDirty) {
      this.curve = this.response(this.freqs);
      this.curveSel = null;
      if (this.selected >= 0 && this.bands[this.selected].on) {
        const mag = new Float32Array(this.freqs.length), ph = new Float32Array(this.freqs.length);
        this.nodes[this.selected].getFrequencyResponse(this.freqs, mag, ph);
        this.curveSel = mag.map(m => 20 * Math.log10(m));
      }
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
      g.fillStyle = accent;
      g.globalAlpha = 0.18;
      g.fill();
      g.globalAlpha = 1;
    }
    g.beginPath();
    for (let k = 0; k < n; k++) {
      const y = clamp(this.yg(this.curve[k]), -2, H + 2);
      if (k) g.lineTo(px(k), y); else g.moveTo(0, y);
    }
    g.strokeStyle = text;
    g.lineWidth = 2;
    g.stroke();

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
      g.fillStyle = sel ? accent : beat;
      g.fill();
      if (sel) { g.lineWidth = 2; g.strokeStyle = text; g.stroke(); }
      g.fillStyle = col('--on-play') || '#000';
      g.fillText(String(i + 1), p.x, p.y + 0.5);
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
    this.updateTip();
    // note under the pointer on the keyboard
    if (this.hoverKey != null) {
      const f = freqOf(this.hoverKey);
      g.font = '12px ' + col('--font-num');
      g.fillStyle = text;
      g.textAlign = 'center';
      g.textBaseline = 'bottom';
      g.fillText(`${noteName(this.hoverKey)}  ${fmtFreq(f)} Hz`, clamp(this.xf(f), 50, W - 50), H - 16);
      g.textAlign = 'start';
    }
    this.drawKeys(col);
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
        band.freq = clamp(this.fx(bx), F_MIN, F_MAX);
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
    const text = el('div', 'eq-tip-text');
    const side = el('div', 'eq-tip-side');
    const solo = this.listenButton(() => this.tipBand);
    const del = act('close', '删除此频段', i => { this.tipLock = null; this.removeBand(i); });
    side.append(solo, del);
    tip.append(on, text, side);
    tip.addEventListener('pointerenter', () => { this.tipLock = this.tipBand; });
    tip.addEventListener('pointerleave', () => { this.tipLock = null; });
    this.tipParts = { on, text, solo };
    this.tipKey = '';
    return tip;
  }

  updateTip() {
    const { tip } = this.ui;
    const ok = i => i != null && i >= 0 && i < this.bands.length;
    // A hovered node keeps its box a moment after the pointer leaves it,
    // so the pointer can reach the box.
    const now = performance.now();
    if (this.hover >= 0) { this.recent = this.hover; this.recentT = now; }
    const recent = now - this.recentT < 600 ? this.recent : -1;
    const i = [this.sweeping, this.tipLock, this.dragging, this.hover, recent, this.selected].find(ok);
    this.tipBand = i ?? -1;
    if (i === undefined) {
      tip.hidden = true;
      this.tipKey = '';
      return;
    }
    const b = this.bands[i], t = TYPES[b.type], p = this.nodePos(b);
    const lines = [fmtHz(b.freq), noteText(b.freq)];
    if (t.gain) lines.push(fmtDb(b.gain));
    if (t.q) lines.push('Q ' + b.q.toFixed(2));
    const key = [i, ...lines, b.on, this.solo === i, Math.round(p.x), Math.round(p.y), this.W, this.H].join('|');
    if (key === this.tipKey) return;
    this.tipKey = key;
    const { on, text, solo } = this.tipParts;
    text.replaceChildren(...lines.map((l, k) => el('div', k === 1 ? 'eq-tip-note' : null, l)));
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
    const marked = new Map(); // midi -> 'sel' | 'band'
    this.bands.forEach((b, i) => {
      const m = Math.round(midiOf(b.freq));
      if (i === this.selected || !marked.has(m)) marked.set(m, i === this.selected ? 'sel' : 'band');
    });
    for (let m = m0 - 1; m <= m1 + 1; m++) {
      const x0 = edge(m), x1 = edge(m + 1), isBlack = BLACK.has(((m % 12) + 12) % 12);
      const mark = marked.get(m), hover = m === this.hoverKey;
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
      if (mark) {
        g.beginPath();
        g.arc((x0 + x1) / 2, isBlack ? bh - 5 : H - 6, 3.5, 0, Math.PI * 2);
        g.fillStyle = mark === 'sel' ? accent : beat;
        g.fill();
      }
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
