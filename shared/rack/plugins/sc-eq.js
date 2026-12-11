// Side-chain EQ of the compressor: a few simple bands shaping what the
// detector hears (the audio itself is not filtered), drawn over a small
// spectrum of the compressor's input.
//
//   state: [{ type, freq, gain, q, slope, on }]   (at most SC_MAX bands)
//   scSections(bands, fs)                     biquad sections for the worklet
//   new ScEq(host).mount(el)                  the panel; host: { ctx, sc, scAn,
//                                             scChanged(final), scH, setScH(h) }
//
// Gestures, as on the EQ graph: double-click empty space adds a band (Low
// Cut at the low end, High Cut at the high end, Bell between), drag a node
// (Shift for fine; a cut's node up or down sets its resonance), wheel over
// a node for Q (cuts: slope), Alt+click resets a bell's or shelf's gain, right-click
// deletes. A compact info box by the hovered or selected node edits the
// band as the EQ's does: on/off, type, values (drag up/down, Shift for
// fine, double-click to type, Alt+click for the default), slope, delete.
// The graph's height is adjustable (handle underneath).
import { el } from '../../dom.js';
import { isFine, onEdit, promptNumber, resizeHandle } from '../../controls.js';
import { iconButton } from '../../icons.js';
import { dragValues } from '../value-drag.js';
import { bandSections, addResponse } from './eq-design.js';

export const SC_MAX = 6;
// labels in English on purpose, as in the EQ
// slopes: dB/oct offered; Q is the width on a bell or band pass, a
// resonance on cuts and shelves (1 = none; not at 6 dB/oct), as in the EQ.
// The band pass keeps only its band (0 dB at the frequency): the detector
// hears just that part, e.g. sibilance for de-essing.
const CUT_SLOPES = [6, 12, 18, 24, 36, 48], BELL_SLOPES = [12, 24, 36, 48];
export const SC_TYPES = {
  lowcut: { label: 'Low Cut', cut: true, slopes: CUT_SLOPES },
  highcut: { label: 'High Cut', cut: true, slopes: CUT_SLOPES },
  bell: { label: 'Bell', gain: true, slopes: BELL_SLOPES },
  lowshelf: { label: 'Low Shelf', gain: true, slopes: CUT_SLOPES },
  highshelf: { label: 'High Shelf', gain: true, slopes: CUT_SLOPES },
  bandpass: { label: 'Band Pass', slopes: CUT_SLOPES },
};
const width = b => b.type === 'bell' || b.type === 'bandpass';
const hasQ = b => width(b) || b.slope > 6;
const F_MIN = 20, F_MAX = 20000, GAIN_MAX = 24, Q_MIN = 0.1, Q_MAX = 18;
export const SC_H = { min: 100, max: 500, def: 190 }; // graph height, px
const SPEC_TOP = 0, SPEC_BOTTOM = -90, SPEC_TILT = 4.5; // as the EQ's spectrum
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const fmtHz = f => (f >= 1000 ? (f / 1000).toFixed(f >= 10000 ? 1 : 2) + ' kHz' : Math.round(f) + ' Hz');
const fmtDb = d => (d > 0 ? '+' : d < 0 ? '−' : '') + Math.abs(d).toFixed(1) + ' dB';

// A band read from saved state (null if unusable).
export function scBand(b) {
  if (!b || !SC_TYPES[b.type]) return null;
  const t = SC_TYPES[b.type];
  return {
    type: b.type,
    freq: clamp(+b.freq || 1000, F_MIN, F_MAX),
    gain: t.gain ? clamp(+b.gain || 0, -GAIN_MAX, GAIN_MAX) : 0,
    q: clamp(+b.q || 1, Q_MIN, Q_MAX),
    slope: t.slopes.includes(+b.slope) ? +b.slope : 12,
    on: b.on !== false,
  };
}

export function scSections(bands, fs) {
  return bands.filter(b => b.on).flatMap(b => bandSections({ ...b, freq: Math.min(b.freq, fs * 0.45) }, fs));
}

export class ScEq {
  constructor(host) {
    this.host = host;
    this.selected = -1;
    this.hover = -1;
  }

  get bands() { return this.host.sc.bands; }

  mount(root) {
    const box = el('div', 'sc-eq');
    const wrap = el('div', 'sc-eq-graph');
    wrap.style.height = this.host.scH + 'px';
    const canvas = el('canvas');
    canvas.tabIndex = 0;
    const tip = this.buildTip();
    wrap.append(canvas, tip);
    const vres = el('div', 'eq-vresize');
    vres.title = '拖动调整高度（Alt+点击复位）';
    resizeHandle(vres, {
      axis: 'y', min: SC_H.min, max: () => SC_H.max, def: SC_H.def,
      get: () => wrap.clientHeight,
      set: h => { wrap.style.height = h + 'px'; },
      commit: h => { wrap.style.height = h + 'px'; this.host.setScH(h); },
    });
    box.append(wrap, vres);
    root.appendChild(box);
    Object.assign(this, { canvas, wrap, tip, g: canvas.getContext('2d') });
    this.bind(canvas);
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(wrap);
    this.resize();
    this.curveDirty = true;
  }

  // Compact info box: [on] [type] freq · gain or slope · Q [delete].
  buildTip() {
    const tip = el('div', 'eq-tip sc-tip');
    tip.hidden = true;
    const on = iconButton('power', '开/关此频点');
    on.onclick = () => {
      const b = this.bands[this.tipBand];
      if (!b) return;
      b.on = !b.on;
      this.update(true);
    };
    const type = el('select', 'sc-tip-type');
    for (const [id, t] of Object.entries(SC_TYPES)) {
      const o = el('option', null, t.label);
      o.value = id;
      type.appendChild(o);
    }
    type.title = '类型';
    const slope = el('select', 'sc-tip-slope');
    slope.title = '斜率';
    const vals = el('div', 'sc-tip-vals');
    const del = iconButton('close', '删除此频点');
    // menus keep the box on their band while open
    for (const s of [type, slope]) {
      s.addEventListener('focus', () => { this.tipEditing = this.tipBand; });
      s.addEventListener('blur', () => { this.tipEditing = null; });
    }
    type.onchange = () => {
      const b = this.bands[this.tipBand];
      if (!b) return;
      Object.assign(b, scBand({ ...b, type: type.value }));
      this.update(true);
    };
    slope.onchange = () => {
      const b = this.bands[this.tipBand];
      if (!b) return;
      b.slope = +slope.value;
      this.update(true);
    };
    del.onclick = () => {
      const i = this.tipBand;
      if (i < 0) return;
      this.bands.splice(i, 1);
      this.tipEditing = null;
      this.select(-1);
      this.update(true);
    };
    dragValues(vals, kind => {
      const b = this.bands[this.tipBand];
      if (!b) return null;
      const set = key => (v, final) => { b[key] = v; this.update(final); };
      if (kind === 'freq') return { get: () => b.freq, set: set('freq'), min: F_MIN, max: F_MAX, log: true, per: 0.01 };
      if (kind === 'gain') return { get: () => b.gain, set: set('gain'), min: -GAIN_MAX, max: GAIN_MAX, per: 0.1, def: 0 };
      if (kind === 'q') return { get: () => b.q, set: set('q'), min: Q_MIN, max: Q_MAX, log: true, per: 0.01, def: 1 };
      return null;
    }, {
      onStart: () => { this.tipEditing = this.tipBand; },
      onEnd: () => { this.tipEditing = null; },
    });
    onEdit(vals, e => {
      const line = e.target.closest('[data-kind]'), i = this.tipBand, b = this.bands[i];
      if (!line || !b) return;
      const kind = line.dataset.kind;
      this.tipEditing = i;
      const opts = { cover: true, onDone: () => { this.tipEditing = null; } };
      const commit = (key, lo, hi) => v => { b[key] = clamp(v, lo, hi); this.update(true); };
      if (kind === 'freq') {
        promptNumber(line, Math.round(b.freq), { ...opts, step: 1, unit: 'Hz', onCommit: commit('freq', F_MIN, F_MAX) });
      } else if (kind === 'gain') {
        promptNumber(line, +b.gain.toFixed(1), { ...opts, step: 0.1, unit: 'dB', onCommit: commit('gain', -GAIN_MAX, GAIN_MAX) });
      } else if (kind === 'q') {
        promptNumber(line, +b.q.toFixed(2), { ...opts, step: 0.01, onCommit: commit('q', Q_MIN, Q_MAX) });
      } else this.tipEditing = null;
    });
    tip.append(on, type, vals, slope, del);
    this.tipParts = { on, type, slope, vals };
    this.tipKey = '';
    return tip;
  }

  // Which band the box shows, and where: next to its node, kept inside.
  updateTip() {
    const tip = this.tip;
    const ok = i => i != null && i >= 0 && i < this.bands.length;
    const lock = !tip.hidden && tip.matches(':hover') ? this.tipBand : null;
    const i = [this.tipEditing, lock, this.dragging, this.selected, this.hover].find(ok);
    this.tipBand = i ?? -1;
    if (i === undefined) {
      tip.hidden = true;
      this.tipKey = '';
      return;
    }
    const b = this.bands[i], t = SC_TYPES[b.type];
    const rows = [[fmtHz(b.freq), 'freq']];
    if (t.gain) rows.push([fmtDb(b.gain), 'gain']);
    if (hasQ(b)) rows.push(['Q ' + b.q.toFixed(2), 'q']);
    const x = this.xf(b.freq), y = this.nodeY(b);
    const key = [i, ...rows.map(r => r[0]), b.type, b.slope, b.on, Math.round(x), Math.round(y), this.W, this.H].join('|');
    if (key === this.tipKey) return;
    this.tipKey = key;
    const { on, type, slope, vals } = this.tipParts;
    on.classList.toggle('on', b.on);
    if (document.activeElement !== type) type.value = b.type;
    if (slope.dataset.type !== b.type) {
      // the slopes this type offers
      slope.dataset.type = b.type;
      slope.replaceChildren(...t.slopes.map(v => {
        const o = el('option', null, v + ' dB/oct');
        o.value = v;
        return o;
      }));
    }
    if (document.activeElement !== slope) slope.value = b.slope;
    vals.replaceChildren(...rows.map(([text, kind]) => {
      const d = el('span', null, text);
      d.dataset.kind = kind;
      d.title = '上下拖动调整（Shift 精细）；双击输入' + (kind === 'freq' ? '' : '；Alt+单击恢复默认');
      return d;
    }));
    tip.hidden = false;
    const w = tip.offsetWidth, h = tip.offsetHeight;
    let ty = y - h - 12;
    if (ty < 2) ty = y + 12;
    tip.style.left = clamp(x - w / 2, 2, Math.max(2, this.W - w - 2)) + 'px';
    tip.style.top = clamp(ty, 2, Math.max(2, this.H - h - 2)) + 'px';
  }

  unmount() {
    this.ro?.disconnect();
    this.canvas = null;
  }

  resize() {
    const dpr = devicePixelRatio || 1, c = this.canvas;
    if (!c) return;
    this.W = this.wrap.clientWidth;
    this.H = this.wrap.clientHeight;
    c.width = Math.round(this.W * dpr);
    c.height = Math.round(this.H * dpr);
    c.style.width = this.W + 'px';
    c.style.height = this.H + 'px';
    this.g.setTransform(dpr, 0, 0, dpr, 0, 0);
    const n = Math.max(2, Math.round(this.W / 2));
    this.freqs = new Float32Array(n);
    for (let k = 0; k < n; k++) this.freqs[k] = this.fx((k / (n - 1)) * this.W);
    this.curveDirty = true;
  }

  // x <-> frequency (log), y <-> gain within ±GAIN_MAX
  xf(f) { return (Math.log(f / F_MIN) / Math.log(F_MAX / F_MIN)) * this.W; }
  fx(x) { return F_MIN * Math.pow(F_MAX / F_MIN, x / this.W); }
  yg(db) { return this.H / 2 - (db / GAIN_MAX) * (this.H / 2 - 6); }
  gy(y) { return ((this.H / 2 - y) / (this.H / 2 - 6)) * GAIN_MAX; }

  // a cut's node sits at its level at the cutoff: -3 dB, times the resonance
  nodeY(b) {
    if (!SC_TYPES[b.type].cut) return this.yg(b.gain);
    return this.yg(clamp(hasQ(b) ? 20 * Math.log10(b.q * Math.SQRT1_2) : -3, -GAIN_MAX, GAIN_MAX));
  }
  hit(x, y) {
    for (let i = this.bands.length - 1; i >= 0; i--) {
      const b = this.bands[i];
      if ((this.xf(b.freq) - x) ** 2 + (this.nodeY(b) - y) ** 2 <= 10 * 10) return i;
    }
    return -1;
  }

  // A change to the bands: tell the host (final: save as well).
  update(final) {
    this.curveDirty = true;
    this.host.scChanged(final);
  }

  select(i) {
    this.selected = i;
  }

  bind(c) {
    const pos = e => {
      const r = c.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    let drag = null;
    c.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      const p = pos(e), i = this.hit(p.x, p.y);
      if (e.altKey && i >= 0 && SC_TYPES[this.bands[i].type].gain) {
        this.bands[i].gain = 0;
        this.update(true);
      }
      this.select(i);
      if (i < 0) return;
      c.setPointerCapture(e.pointerId);
      const b = this.bands[i];
      drag = { i, x0: p.x, y0: p.y, nx: this.xf(b.freq), ny: this.nodeY(b), moved: false };
      this.dragging = i;
    });
    c.addEventListener('pointermove', e => {
      const p = pos(e);
      this.hover = this.hit(p.x, p.y);
      c.style.cursor = drag ? 'grabbing' : this.hover >= 0 ? 'grab' : 'crosshair';
      if (!drag) return;
      const k = isFine(e) ? 0.1 : 1, b = this.bands[drag.i];
      b.freq = clamp(this.fx(drag.nx + (p.x - drag.x0) * k), F_MIN, F_MAX);
      const y = drag.ny + (p.y - drag.y0) * k;
      if (SC_TYPES[b.type].gain) {
        b.gain = !isFine(e) && Math.abs(y - this.yg(0)) < 5 ? 0 : clamp(this.gy(y), -GAIN_MAX, GAIN_MAX);
      } else if (SC_TYPES[b.type].cut && hasQ(b)) {
        // a cut's node up or down: its resonance
        b.q = clamp(Math.pow(10, this.gy(y) / 20) * Math.SQRT2, Q_MIN, Q_MAX);
      }
      drag.moved = true;
      this.update(false);
    });
    const end = () => {
      if (drag?.moved) this.host.scChanged(true);
      drag = null;
      this.dragging = -1;
    };
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', end);
    c.addEventListener('pointerleave', () => { this.hover = -1; });
    c.addEventListener('dblclick', e => {
      const p = pos(e);
      if (this.hit(p.x, p.y) >= 0 || this.bands.length >= SC_MAX) return;
      const f = this.fx(p.x);
      const type = f < 60 ? 'lowcut' : f > 8000 ? 'highcut' : 'bell';
      this.bands.push(scBand({ type, freq: f, gain: type === 'bell' ? clamp(this.gy(p.y), -GAIN_MAX, GAIN_MAX) : 0 }));
      this.select(this.bands.length - 1);
      this.update(true);
    });
    c.addEventListener('contextmenu', e => {
      e.preventDefault();
      const p = pos(e), i = this.hit(p.x, p.y);
      if (i < 0) return;
      this.bands.splice(i, 1);
      this.select(-1);
      this.update(true);
    });
    c.addEventListener('wheel', e => {
      const p = pos(e), i = this.hit(p.x, p.y);
      if (i < 0) return;
      e.preventDefault();
      const b = this.bands[i];
      this.select(i);
      if (SC_TYPES[b.type].cut) {
        // cuts: the slope, one step per notch (as in the EQ)
        const list = SC_TYPES[b.type].slopes;
        this.wheelAcc = (this.wheelAcc || 0) + (e.deltaY || e.deltaX);
        if (Math.abs(this.wheelAcc) < 60) return;
        const k = list.indexOf(b.slope) + (this.wheelAcc < 0 ? 1 : -1);
        this.wheelAcc = 0;
        b.slope = list[clamp(k, 0, list.length - 1)];
      } else {
        b.q = clamp(b.q * Math.exp(-(e.deltaY || e.deltaX) * 0.002 * (isFine(e) ? 0.1 : 1)), Q_MIN, Q_MAX);
      }
      this.update(false);
      clearTimeout(this.wheelSave);
      this.wheelSave = setTimeout(() => this.host.scChanged(true), 300);
    }, { passive: false });
    c.addEventListener('keydown', e => {
      if ((e.key === 'Delete' || e.key === 'Backspace') && this.selected >= 0) {
        e.preventDefault();
        this.bands.splice(this.selected, 1);
        this.select(-1);
        this.update(true);
      }
    });
  }

  // Draw: the input spectrum faint, as the detector hears it (input +
  // filter) filled, the filter curve, the nodes. `on`: the side chain is
  // active (inactive, everything is dimmed).
  draw(on) {
    const { g, W, H } = this;
    if (!this.canvas || !W || !H) return;
    const css = getComputedStyle(this.canvas);
    const col = n => css.getPropertyValue(n).trim();
    g.clearRect(0, 0, W, H);
    g.globalAlpha = on ? 1 : 0.45;
    // grid: decades and 0 dB
    g.strokeStyle = col('--track-line');
    g.lineWidth = 1;
    g.beginPath();
    for (const f of [100, 1000, 10000]) {
      const x = Math.round(this.xf(f)) + 0.5;
      g.moveTo(x, 0); g.lineTo(x, H);
    }
    const y0 = Math.round(this.yg(0)) + 0.5;
    g.moveTo(0, y0); g.lineTo(W, y0);
    g.stroke();
    g.fillStyle = col('--dim');
    g.font = '500 11px ' + col('--font-num');
    g.textBaseline = 'bottom';
    g.textAlign = 'left';
    for (const [f, t] of [[100, '100'], [1000, '1k'], [10000, '10k']]) g.fillText(t, this.xf(f) + 3, H - 2);
    // gain scale on the left, sparse: +12, 0, -12 (faint lines at ±12)
    g.globalAlpha *= 0.5;
    g.beginPath();
    for (const d of [12, -12]) {
      const y = Math.round(this.yg(d)) + 0.5;
      g.moveTo(0, y); g.lineTo(W, y);
    }
    g.stroke();
    g.globalAlpha = on ? 1 : 0.45;
    g.textBaseline = 'middle';
    for (const d of [12, 0, -12]) g.fillText(d > 0 ? '+' + d : d < 0 ? '−' + -d : '0', 4, this.yg(d));

    if (this.curveDirty) {
      this.curve = new Float32Array(this.freqs.length);
      addResponse(scSections(this.bands, this.host.ctx.sampleRate), this.freqs, this.host.ctx.sampleRate, this.curve);
      this.curveDirty = false;
    }
    const an = this.host.scAn;
    if (!this.spec || this.spec.length !== an.frequencyBinCount) this.spec = new Float32Array(an.frequencyBinCount);
    an.getFloatFrequencyData(this.spec);
    const hz = this.host.ctx.sampleRate / an.fftSize, n = this.freqs.length;
    const spec = (filtered) => {
      g.beginPath();
      g.moveTo(0, H);
      for (let k = 0; k < n; k++) {
        const x = (k / (n - 1)) * W, f0 = this.freqs[k], f1 = this.fx(x + 2);
        let db = -Infinity;
        for (let b = Math.floor(f0 / hz); b <= Math.max(Math.floor(f0 / hz), Math.floor(f1 / hz)) && b < this.spec.length; b++) db = Math.max(db, this.spec[b]);
        db = Number.isFinite(db) ? db + SPEC_TILT * Math.log2(f0 / 1000) + (filtered ? this.curve[k] : 0) : SPEC_BOTTOM;
        g.lineTo(x, clamp(((SPEC_TOP - db) / (SPEC_TOP - SPEC_BOTTOM)) * H, 0, H));
      }
      g.lineTo(W, H);
      g.closePath();
    };
    const beat = col('--beat'), dim = col('--dim');
    spec(false);
    g.globalAlpha = on ? 0.18 : 0.1;
    g.strokeStyle = dim;
    g.stroke();
    spec(true);
    g.globalAlpha = on ? 0.3 : 0.12;
    g.fillStyle = beat;
    g.fill();
    g.globalAlpha = on ? 1 : 0.45;

    // filter curve
    if (this.bands.length) {
      g.beginPath();
      for (let k = 0; k < n; k++) {
        const y = clamp(this.yg(this.curve[k]), -2, H + 2);
        if (k) g.lineTo((k / (n - 1)) * W, y); else g.moveTo(0, y);
      }
      g.strokeStyle = col('--text');
      g.lineWidth = 1.5;
      g.stroke();
    }
    // nodes
    const accent = col('--accent');
    this.bands.forEach((b, i) => {
      const x = this.xf(b.freq), y = this.nodeY(b), sel = i === this.selected;
      g.beginPath();
      g.arc(x, y, sel || i === this.hover ? 6 : 5, 0, 2 * Math.PI);
      g.fillStyle = sel ? accent : col('--level-line');
      g.globalAlpha = (on ? 1 : 0.45) * (b.on ? 1 : 0.4);
      g.fill();
      if (sel) {
        g.lineWidth = 1.5;
        g.strokeStyle = col('--text');
        g.stroke();
      }
    });
    g.globalAlpha = 1;
    if (!this.bands.length) {
      g.fillStyle = col('--dim');
      g.font = '12px ' + col('--font');
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText('双击添加频点 · 拖动调整 · 滚轮改 Q（切除为斜率）· 右键删除', W / 2, H / 2 - 14);
    }
    this.updateTip();
  }
}
