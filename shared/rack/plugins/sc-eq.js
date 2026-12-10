// Side-chain EQ of the compressor: a few simple bands shaping what the
// detector hears (the audio itself is not filtered), drawn over a small
// spectrum of the compressor's input.
//
//   state: [{ type, freq, gain, q, slope }]   (at most SC_MAX bands)
//   scSections(bands, fs)                     biquad sections for the worklet
//   new ScEq(host).mount(el)                  the panel; host: { ctx, sc, scAn,
//                                             scChanged(final) }
//
// Gestures, as on the EQ graph: double-click empty space adds a band (Low
// Cut at the low end, High Cut at the high end, Bell between), drag a node
// (Shift for fine; cuts move in frequency only), wheel over a node for Q
// (cuts: slope), Alt+click resets a bell's or shelf's gain, right-click
// deletes. The selected band's type is a menu in the row above.
import { el } from '../../dom.js';
import { isFine } from '../../controls.js';
import { bandSections, addResponse } from './eq-design.js';

export const SC_MAX = 6;
// labels in English on purpose, as in the EQ
export const SC_TYPES = {
  lowcut: { label: 'Low Cut', cut: true },
  highcut: { label: 'High Cut', cut: true },
  bell: { label: 'Bell', gain: true },
  lowshelf: { label: 'Low Shelf', gain: true },
  highshelf: { label: 'High Shelf', gain: true },
};
const CUT_SLOPES = [6, 12, 18, 24, 36, 48];
const F_MIN = 20, F_MAX = 20000, GAIN_MAX = 24, Q_MIN = 0.1, Q_MAX = 18;
const SPEC_TOP = 0, SPEC_BOTTOM = -90, SPEC_TILT = 4.5; // as the EQ's spectrum
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const fmtHz = f => (f >= 1000 ? (f / 1000).toFixed(f >= 10000 ? 1 : 2) + ' kHz' : Math.round(f) + ' Hz');
const fmtDb = d => (d > 0 ? '+' : d < 0 ? '−' : '') + Math.abs(d).toFixed(1) + ' dB';

// A band read from saved state (null if unusable).
export function scBand(b) {
  if (!b || !SC_TYPES[b.type]) return null;
  const cut = SC_TYPES[b.type].cut;
  return {
    type: b.type,
    freq: clamp(+b.freq || 1000, F_MIN, F_MAX),
    gain: cut ? 0 : clamp(+b.gain || 0, -GAIN_MAX, GAIN_MAX),
    q: clamp(+b.q || 1, Q_MIN, Q_MAX),
    slope: cut ? (CUT_SLOPES.includes(b.slope) ? b.slope : 12) : 12,
  };
}

export function scSections(bands, fs) {
  return bands.flatMap(b => bandSections({ ...b, freq: Math.min(b.freq, fs * 0.45) }, fs));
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
    const info = el('div', 'sc-eq-info');
    const type = el('select');
    for (const [id, t] of Object.entries(SC_TYPES)) {
      const o = el('option', null, t.label);
      o.value = id;
      type.appendChild(o);
    }
    type.title = '所选频段的类型';
    type.onchange = () => {
      const b = this.bands[this.selected];
      if (!b) return;
      Object.assign(b, scBand({ ...b, type: type.value }));
      this.update(true);
    };
    const text = el('span', 'sc-eq-text');
    info.append(type, text);
    const wrap = el('div', 'sc-eq-graph');
    const canvas = el('canvas');
    canvas.tabIndex = 0;
    wrap.appendChild(canvas);
    box.append(info, wrap);
    root.appendChild(box);
    Object.assign(this, { canvas, wrap, type, text, g: canvas.getContext('2d') });
    this.bind(canvas);
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(wrap);
    this.resize();
    this.curveDirty = true;
    this.fillInfo();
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

  nodeY(b) { return this.yg(SC_TYPES[b.type].cut ? -3 : b.gain); }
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
    this.fillInfo();
    this.host.scChanged(final);
  }

  select(i) {
    this.selected = i;
    this.fillInfo();
  }

  fillInfo() {
    if (!this.canvas) return;
    const b = this.bands[this.selected];
    this.type.hidden = !b;
    if (!b) {
      this.text.textContent = this.bands.length
        ? '点选频点来编辑'
        : '双击图上添加频点（低端 Low Cut、高端 High Cut、中间 Bell），右键删除';
      return;
    }
    this.type.value = b.type;
    const t = SC_TYPES[b.type];
    this.text.textContent = [fmtHz(b.freq), t.cut ? b.slope + ' dB/oct' : fmtDb(b.gain), t.cut ? null : 'Q ' + b.q.toFixed(2)]
      .filter(Boolean).join(' · ');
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
    });
    c.addEventListener('pointermove', e => {
      const p = pos(e);
      this.hover = this.hit(p.x, p.y);
      c.style.cursor = drag ? 'grabbing' : this.hover >= 0 ? 'grab' : 'crosshair';
      if (!drag) return;
      const k = isFine(e) ? 0.1 : 1, b = this.bands[drag.i];
      b.freq = clamp(this.fx(drag.nx + (p.x - drag.x0) * k), F_MIN, F_MAX);
      if (SC_TYPES[b.type].gain) {
        const y = drag.ny + (p.y - drag.y0) * k;
        b.gain = !isFine(e) && Math.abs(y - this.yg(0)) < 5 ? 0 : clamp(this.gy(y), -GAIN_MAX, GAIN_MAX);
      }
      drag.moved = true;
      this.update(false);
    });
    const end = () => {
      if (drag?.moved) this.host.scChanged(true);
      drag = null;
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
        this.wheelAcc = (this.wheelAcc || 0) + (e.deltaY || e.deltaX);
        if (Math.abs(this.wheelAcc) < 60) return;
        const k = CUT_SLOPES.indexOf(b.slope) + (this.wheelAcc < 0 ? 1 : -1);
        this.wheelAcc = 0;
        b.slope = CUT_SLOPES[clamp(k, 0, CUT_SLOPES.length - 1)];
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
      g.fill();
      if (sel) {
        g.lineWidth = 1.5;
        g.strokeStyle = col('--text');
        g.stroke();
      }
    });
    g.globalAlpha = 1;
  }
}
