// Parametric EQ on BiquadFilterNodes (RBJ "Audio EQ Cookbook" filters).
//
// Signal: input -> enabled bands in order -> output gain -> output.
// Analysers tap the input (pre) and the output gain (post) for the spectrum.
//
// Editing, on the graph:
//   double-click empty space   add a band there (cut filters near the edges)
//   drag a node                frequency and gain; Shift for fine moves
//   mouse wheel on a node      Q (bandwidth)
//   double-click a node        reset its gain to 0 dB
//   right-click a node, Delete remove it
// and every value can be typed in the band table below the graph.

import { Plugin, dbToGain } from '../plugin.js';
import { el } from '../../dom.js';
import { isFine } from '../../controls.js';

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
const fmtFreq = f => (f >= 1000 ? (f / 1000).toFixed(f >= 10000 ? 1 : 2) + 'k' : Math.round(f) + '');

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
    this.rewire();
    this.refresh(true);
  }

  // ---------- audio ----------

  // Rebuild the filter chain after bands were added, removed or toggled.
  rewire() {
    this.input.disconnect();
    this.input.connect(this.pre);
    for (const n of this.nodes) n.disconnect();
    this.nodes = this.bands.map(b => {
      const n = this.ctx.createBiquadFilter();
      this.applyBand(n, b);
      return n;
    });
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

  // A band's parameters changed (not its on/off or the band list).
  updateBand(i) {
    this.applyBand(this.nodes[i], this.bands[i]);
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

    const table = el('div', 'eq-bands');
    box.appendChild(table);
    root.appendChild(box);

    Object.assign(this.ui, { canvas, wrap, table, outNum });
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
    });
    c.addEventListener('pointermove', e => {
      const p = pos(e);
      c.style.cursor = this.hit(p.x, p.y) >= 0 ? 'grab' : 'crosshair';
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

  // Band list or values changed: redraw the curve, update the table.
  refresh(structural) {
    this.curveDirty = true;
    if (!this.ui) return;
    if (structural || !this.rows || this.rows.length !== this.bands.length) this.buildTable();
    else this.fillTable();
  }

  buildTable() {
    const { table } = this.ui;
    table.replaceChildren();
    this.rows = [];
    if (!this.bands.length) {
      table.appendChild(el('div', 'eq-empty', '还没有频段：在上方图上双击添加。'));
      return;
    }
    const head = el('div', 'eq-row eq-head');
    for (const t of ['#', '开', '类型', '频率 Hz', '增益 dB', 'Q', '']) head.appendChild(el('span', null, t));
    table.appendChild(head);
    this.bands.forEach((b, i) => {
      const row = el('div', 'eq-row');
      row.onpointerdown = () => {
        if (this.selected !== i) { this.selected = i; this.fillTable(); this.curveDirty = true; }
      };
      const on = el('input');
      on.type = 'checkbox';
      on.onchange = () => { b.on = on.checked; this.rewire(); this.refresh(false); this.changed(); };
      const type = el('select');
      for (const [k, t] of Object.entries(TYPES)) {
        const o = el('option', null, t.label);
        o.value = k;
        type.appendChild(o);
      }
      type.onchange = () => {
        b.type = type.value;
        if (TYPES[b.type].qDb) b.q = Math.SQRT1_2;
        this.updateBand(i);
        this.fillTable();
        this.changed();
      };
      const num = (key, min, max, step) => {
        const n = el('input', 'param-num');
        n.type = 'number';
        n.step = step;
        n.onchange = () => {
          const v = parseFloat(n.value);
          if (Number.isFinite(v)) { b[key] = clamp(v, min, max); this.updateBand(i); this.changed(); }
          this.fillTable();
        };
        return n;
      };
      const freq = num('freq', F_MIN, F_MAX, 1);
      const gain = num('gain', -GAIN_MAX, GAIN_MAX, 0.1);
      const q = num('q', Q_MIN, Q_MAX, 0.01);
      const del = el('button', 'eq-del', '✕');
      del.title = '删除频段';
      del.onclick = () => this.removeBand(i);
      row.append(el('span', 'eq-idx', String(i + 1)), on, type, freq, gain, q, del);
      table.appendChild(row);
      this.rows.push({ row, on, type, freq, gain, q });
    });
    this.fillTable();
  }

  fillTable() {
    if (!this.rows) return;
    const active = document.activeElement;
    const put = (input, v) => { if (input !== active) input.value = v; };
    this.bands.forEach((b, i) => {
      const r = this.rows[i];
      const t = TYPES[b.type];
      r.row.classList.toggle('sel', i === this.selected);
      r.on.checked = b.on;
      put(r.type, b.type);
      put(r.freq, Math.round(b.freq));
      put(r.gain, t.gain ? b.gain.toFixed(1) : '');
      put(r.q, t.q ? b.q.toFixed(2) : '');
      r.gain.disabled = !t.gain;
      r.q.disabled = !t.q;
    });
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
      if (sel) {
        g.fillStyle = text;
        const t = TYPES[b.type];
        const label = `${fmtFreq(b.freq)}Hz` + (t.gain ? `  ${b.gain > 0 ? '+' : ''}${b.gain.toFixed(1)}dB` : '') + (t.q ? `  Q ${b.q.toFixed(2)}` : '');
        const ly = p.y < 30 ? p.y + 22 : p.y - 20;
        g.fillText(label, clamp(p.x, 70, W - 70), ly);
      }
      g.globalAlpha = 1;
    });
    g.textAlign = 'start';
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
