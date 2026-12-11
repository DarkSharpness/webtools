// Compressor modelled on FabFilter Pro-C 2's controls, DSP in an AudioWorklet
// (compressor-worklet.js; curve math in comp-dsp.js).
//
// Display: the transfer curve on the left (input level -> output level,
// the knee shaded, a dot at the current level) and a scrolling history on
// the right (input level filled, output level as a line, gain reduction
// from the top, the threshold dashed). Drag a dashed threshold line (only
// near it, so stray presses change nothing) to move the threshold (Shift
// for fine), double-click to type it, Alt+click to reset it; the divider
// between the two parts moves them (Alt+click resets). The height is adjustable
// (handle underneath).
// Knobs: threshold, ratio, knee, range, attack, release, hold, lookahead
// (bipolar: right lookahead, left a detector delay),
// gain, dry. Side chain (folded below the knobs; applies only when on):
// a small EQ over the input spectrum (sc-eq.js), level, stereo link and a
// held listen button. Style (Clean / Classic / Opto), auto release and auto
// gain are buttons in the top row.
import { COMPRESSOR_MANUAL } from './compressor-manual.js';
import { Plugin } from '../plugin.js';
import { el } from '../../dom.js';
import { hasWorklets, registerWorklet, rateScale } from '../../audio.js';
import { isFine, knob, onEdit, promptNumber, resizeHandle } from '../../controls.js';
import { icon, iconButton } from '../../icons.js';
import { OutputStage, outputControl } from '../output.js';
import { paramRow } from '../param-plugin.js';
import { P, STYLES, RATIO_INF, DRY_OFF, transfer, autoGain, burstResponse } from './comp-dsp.js';
import { ScEq, SC_MAX, SC_H, scBand, scSections } from './sc-eq.js';

registerWorklet(new URL('./compressor-worklet.js', import.meta.url));

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const RANGES = [6, 12, 18, 24, 30, 48, 60, 90]; // dB shown (small ones for mastering)
const SPLIT = { min: 0.2, max: 0.7, def: 0.4 }; // transfer curve's share of the width
// Ratio knob: 1:1 at the left, 4:1 in the middle, ∞:1 at the right
// (ratio = 1 + 3n / (1 - n)).
// Range knob: 12 dB in the middle (6 dB at about a third), 60 at the
// right: range = 60 n^k with 60 * 0.5^k = 12.
const RANGE_K = Math.log(12 / 60) / Math.log(0.5);
const RANGE_MAP = {
  toN: r => Math.pow(Math.max(0, r) / 60, 1 / RANGE_K),
  fromN: n => 60 * Math.pow(n, RANGE_K),
};
const RATIO_MAP = {
  toN: r => (r >= RATIO_INF ? 1 : (r - 1) / (r + 2)),
  fromN: n => (n >= 1 ? RATIO_INF : Math.min(RATIO_INF, 1 + (3 * n) / (1 - n))),
};
// Times: logarithmic, bent so the knob's middle sits at `mid` (a plain log
// scale puts it at sqrt(min * max): 1.1 ms attack, 112 ms release, too
// short for the middle of the usual settings).
const timeMap = ({ min, max }, mid) => {
  const L = Math.log(max / min), k = Math.log(Math.log(mid / min) / L) / Math.log(0.5);
  return {
    toN: v => Math.pow(clamp(Math.log(v / min) / L, 0, 1), 1 / k),
    fromN: n => min * Math.exp(L * Math.pow(clamp(n, 0, 1), k)),
  };
};
const ATTACK_MAP = timeMap(P.attack, 10), RELEASE_MAP = timeMap(P.release, 250);
// From 0: a power curve with `mid` in the middle (hold, knee).
const powMap = (max, mid) => {
  const k = Math.log(mid / max) / Math.log(0.5);
  return {
    toN: v => Math.pow(clamp(v / max, 0, 1), 1 / k),
    fromN: n => max * Math.pow(clamp(n, 0, 1), k),
  };
};
const HOLD_MAP = powMap(P.hold.max, 50), KNEE_MAP = powMap(P.knee.max, 20);
const GRAPH_H = { min: 160, max: 900, def: 320 };
// test burst of the response view
const TEST = { level: { min: -60, max: 0 }, length: { min: 5, max: 3000 } };
const TEST_DEF = { level: -6, length: 300 };
const HISTORY = 500;             // points kept (100 per second: 5 s)
const DISPLAY_FALL = 0.4;        // dB per point the shown levels may fall

const fmtDb = v => (Math.abs(v) < 0.05 ? '0.0' : (v > 0 ? '+' : '−') + Math.abs(v).toFixed(1)) + ' dB';
const fmtMs = v => (v === 0 ? '0' : v < 1 ? v.toFixed(3) : v < 10 ? v.toFixed(2) : v < 100 ? v.toFixed(1) : v.toFixed(0)) + ' ms';
const fmtHz = v => (v >= 1000 ? +(v / 1000).toFixed(2) + ' kHz' : v.toFixed(0) + ' Hz');
const fmtRatio = v => (v >= RATIO_INF ? '∞:1' : (v < 10 ? v.toFixed(2) : v.toFixed(1)) + ':1');

// Knobs: [id, label, options for knob(), title]
const KNOBS = [
  ['threshold', '阈值', { format: fmtDb, unit: 'dB', digits: 1 }, '超过这个电平开始压缩'],
  ['ratio', '压缩比', { map: RATIO_MAP, format: fmtRatio, digits: 2 }, '超过阈值的部分压缩的比例；最大为 ∞:1（限制）'],
  ['knee', '拐点', { map: KNEE_MAP, format: v => v.toFixed(1) + ' dB', unit: 'dB', digits: 1 }, '软拐点的宽度：0 为硬拐点，越大过渡越平滑'],
  ['range', '范围', { map: RANGE_MAP, format: v => (v >= P.range.max ? '不限' : v.toFixed(1) + ' dB'), unit: 'dB', digits: 1 }, '增益衰减的上限'],
  ['attack', '启动', { map: ATTACK_MAP, format: fmtMs, unit: 'ms', digits: 3 }, '增益衰减建立的速度'],
  ['release', '释放', { map: RELEASE_MAP, format: fmtMs, unit: 'ms', digits: 1 }, '增益衰减恢复的速度'],
  ['hold', '保持', { map: HOLD_MAP, format: fmtMs, unit: 'ms', digits: 1 }, '释放开始前保持增益衰减的时间'],
  ['lookahead', '预读', { bipolar: true, format: v => (v < -0.005 ? '延迟 ' + fmtMs(-v) : fmtMs(Math.max(0, v))), unit: 'ms', digits: 2 },
    '向右：预读，把音频延后，让检测提前看到瞬态（会增加同样的延迟）；向左：检测延迟，检测晚听到信号，瞬态开头原样通过（释放也晚同样的时间，不增加延迟）'],
  ['gain', '增益', { bipolar: true, format: fmtDb, unit: 'dB', digits: 1 }, '压缩后信号的增益（自动增益之外）'],
  ['dry', '干声', { format: v => (v <= DRY_OFF ? '关' : fmtDb(v)), unit: 'dB', digits: 1 }, '混入未压缩的信号（并行压缩）'],
];
const SC_KNOBS = [
  ['scgain', '侧链电平', { bipolar: true, format: fmtDb, unit: 'dB', digits: 1 }, '检测器听到的电平（图上的电平也随之移动，阈值不动）：降低时压缩器"听到"的更小声，可把电平挪到舒适的位置；音频本身不变'],
  ['link', '立体声联动', { format: v => v.toFixed(0) + ' %', unit: '%', digits: 0 }, '0 % 左右声道各自压缩，100 % 两个声道一起压缩'],
];

export class CompressorPlugin extends Plugin {
  static id = 'compressor';
  static viewKeys = ['view', 'graphH', 'split', 'scOpen', 'scH', 'pane', 'test']; // not part of presets
  static label = '压缩器';
  static manual = COMPRESSOR_MANUAL; // the card's "i" button
  static liveState = true;   // setState updates the UI (undo keeps it)

  // Undo keeps the selected side-chain band (history.js).
  keepUi() { return { sc: this.scEq?.selected ?? -1 }; }
  restoreUi(k) {
    if (k && this.scEq && k.sc >= 0 && k.sc < this.sc.bands.length) this.scEq.select(k.sc);
  }

  constructor(ctx) {
    super(ctx);
    this.v = Object.fromEntries(Object.entries(P).map(([k, p]) => [k, p.def]));
    this.style = 'clean';
    this.autoRelease = false;
    this.autoGain = false;
    this.negRatio = false;
    this.listen = false;
    this.view = 60;
    this.graphH = null;
    this.split = SPLIT.def;
    this.hist = [];
    this.last = null;
    this.sc = { on: false, bands: [] }; // side chain: applies only when on
    this.scOpen = false; // side-chain panel shown
    this.pane = 'hist'; // right of the curve: 'hist' (history) or 'resp' (response to a test burst)
    this.test = { ...TEST_DEF }; // the test burst: level (dBFS peak), length (ms)
    this.scH = SC_H.def; // side-chain graph height, px
    // input spectrum for the side-chain EQ (read only while it is shown)
    this.scAn = ctx.createAnalyser();
    this.scAn.fftSize = Math.min(32768, 4096 * rateScale(ctx));
    this.scAn.smoothingTimeConstant = 0.8;
    this.input.connect(this.scAn);
    this.node = hasWorklets
      ? new AudioWorkletNode(ctx, 'comp', {
        numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2],
        channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'speakers',
      })
      : null;
    this.outStage = new OutputStage(ctx); // L/R or M/S output gains
    this.outStage.output.connect(this.output);
    if (this.node) {
      this.input.connect(this.node).connect(this.outStage.input);
      this.node.port.onmessage = e => this.onStats(e.data);
    } else {
      this.input.connect(this.outStage.input); // no AudioWorklet: passes through
    }
    this.send();
  }

  // Parameters in effect: the side chain's level and link only when it is on.
  eff() {
    return { ...this.v, negRatio: this.negRatio, ...(this.sc.on ? {} : { scgain: 0, link: 100 }) };
  }

  send() {
    this.node?.port.postMessage({
      ...this.eff(), style: this.style, autoRelease: this.autoRelease, autoGain: this.autoGain,
      scOn: this.sc.on, scSections: this.sc.on ? scSections(this.sc.bands, this.ctx.sampleRate).flat() : null,
      listen: this.listen, ui: !!this.ui,
    });
  }

  setScH(h) {
    this.scH = h;
    this.changed();
  }

  // The side-chain EQ changed (final: a finished edit, saved).
  scChanged(final) {
    this.send();
    this.refresh();
    if (final) this.changed();
  }

  // ---------- state ----------

  getState() {
    return {
      ...this.v, style: this.style, autoRelease: this.autoRelease, autoGain: this.autoGain, negRatio: this.negRatio,
      sc: { on: this.sc.on, bands: this.sc.bands.map(b => ({ ...b })) },
      out: this.outStage.getState(),
      view: this.view, graphH: this.graphH, split: this.split, scOpen: this.scOpen,
      scH: this.scH === SC_H.def ? null : this.scH, pane: this.pane, test: { ...this.test }, v: 2,
    };
  }

  setState(s) {
    // before v2 (DynamicsCompressorNode): "makeup" was the output gain and
    // "range" did not exist
    const old = !(s.v >= 2);
    for (const [k, p] of Object.entries(P)) {
      const x = old && k === 'gain' ? s.makeup : old && k === 'range' ? undefined : s[k];
      this.v[k] = Number.isFinite(+x) && x !== null ? clamp(+x, p.min, p.max) : p.def;
    }
    this.style = STYLES[s.style] ? s.style : 'clean';
    this.autoRelease = !!s.autoRelease;
    this.autoGain = !!s.autoGain;
    this.negRatio = !!s.negRatio; // reduction scale may make the curve fall
    this.view = RANGES.includes(s.view) ? s.view : 60;
    this.graphH = Number.isFinite(s.graphH) ? clamp(s.graphH, GRAPH_H.min, GRAPH_H.max) : null;
    this.split = Number.isFinite(s.split) ? clamp(s.split, SPLIT.min, SPLIT.max) : SPLIT.def;
    this.scOpen = !!s.scOpen; // side-chain panel shown (folded by default)
    this.pane = s.pane === 'resp' ? 'resp' : 'hist';
    this.test = {
      level: Number.isFinite(s.test?.level) ? clamp(s.test.level, TEST.level.min, TEST.level.max) : TEST_DEF.level,
      length: Number.isFinite(s.test?.length) ? clamp(s.test.length, TEST.length.min, TEST.length.max) : TEST_DEF.length,
    };
    this.scH = Number.isFinite(s.scH) ? clamp(s.scH, SC_H.min, SC_H.max) : SC_H.def; // its graph height
    if (s.sc) {
      this.sc = { on: !!s.sc.on, bands: (s.sc.bands || []).map(scBand).filter(Boolean).slice(0, SC_MAX) };
    } else {
      // before the side-chain EQ: high-pass (20 = off) and low-pass (20000
      // = off) knobs, always in effect; on if anything was set
      const bands = [];
      if (+s.hpf > 20) bands.push(scBand({ type: 'lowcut', freq: +s.hpf, slope: 12 }));
      if (+s.lpf > 0 && +s.lpf < 20000) bands.push(scBand({ type: 'highcut', freq: +s.lpf, slope: 12 }));
      this.sc = { on: bands.length > 0 || this.v.scgain !== P.scgain.def || this.v.link !== P.link.def, bands };
    }
    if (this.scEq) { this.scEq.curveDirty = true; this.scEq.select(-1); }
    this.outStage.setState(s.out);
    this.ui?.out?.sync();
    this.send();
    this.refresh();
  }

  setParam(k, v, final) {
    this.v[k] = clamp(v, P[k].min, P[k].max);
    this.send();
    this.refresh();
    if (final) this.changed();
  }

  dispose() {
    this.node?.port.postMessage('stop');
    this.node?.disconnect();
    super.dispose();
  }

  // Each point keeps its raw peaks (dB) plus display levels with meter
  // ballistics: rise at once, fall at most DISPLAY_FALL dB per point (40 dB/s),
  // which takes the noise-like dips out of the history lines.
  onStats(d) {
    this.last = d;
    const prev = this.hist[this.hist.length - 1];
    const fall = (x, p) => (p === undefined ? x : Math.max(x, p - DISPLAY_FALL));
    d.inS = fall(Math.max(d.inL, d.inR), prev?.inS);
    d.outS = fall(Math.max(d.outL, d.outR), prev?.outS);
    // Nothing playing: once every point in view is quiet (silence in and
    // out, no reduction, the shown levels fallen off the display), so the
    // tail has scrolled out entirely, the history stands still, time marks
    // too, until sound comes again.
    const quiet = d.inS < -120 && d.outS < -120 && d.gr > -0.01;
    this.quietRun = quiet ? (this.quietRun || 0) + 1 : 0;
    if (this.quietRun > HISTORY) return;
    this.hist.push(d);
    this.histN = (this.histN || 0) + 1; // points ever received: time marks scroll with them
    if (this.hist.length > HISTORY) this.hist.shift();
    this.dirty = true;
  }

  // ---------- UI ----------

  mount(root) {
    const ui = (this.ui = {});
    this.respKey = null; // the response (and its read-offs) is redone for this UI
    const box = el('div', 'comp');

    // top row: style, auto release, auto gain, display range
    const top = el('div', 'comp-top');
    const styles = el('div', 'seg');
    ui.styles = Object.entries(STYLES).map(([id, s]) => {
      const b = el('button', null, s.label);
      b.title = s.title;
      b.onclick = () => { this.style = id; this.send(); this.refresh(); this.changed(); };
      b.dataset.id = id;
      styles.appendChild(b);
      return b;
    });
    const toggle = (text, title, key) => {
      const b = el('button', 'comp-toggle', text);
      b.title = title;
      b.onclick = () => { this[key] = !this[key]; this.send(); this.refresh(); this.changed(); };
      return b;
    };
    ui.autoRelease = toggle('自动释放', '随节目变化的释放：短促的峰值恢复快，持续的压缩恢复慢（Opto 风格总是如此）', 'autoRelease');
    ui.autoGain = toggle('自动增益', '自动补偿压缩造成的音量下降（按 0 dBFS 信号衰减量的一半估算）', 'autoGain');
    const range = el('select');
    for (const r of RANGES) {
      const o = el('option', null, r + ' dB');
      o.value = r;
      range.appendChild(o);
    }
    range.title = '显示范围';
    range.onchange = () => { this.view = +range.value; this.refresh(); this.changed(); };
    ui.rangeSel = range;
    const lab = (text, ...kids) => {
      const l = el('label', 'eq-ctl');
      l.append(el('span', 'param-label', text), ...kids);
      return l;
    };
    // output panel: also the reduction scale (the reduction applied is
    // multiplied by it: 50 % half as deep, 0 % none)
    ui.grscale = paramRow({ id: 'grscale', label: '衰减缩放', min: P.grscale.min, max: P.grscale.max, def: P.grscale.def, step: 1, unit: '%' },
      this.v.grscale, v => this.setParam('grscale', Math.round(v), true));
    ui.grscale.title = '按比例缩放增益衰减：最终的衰减量（dB）乘以这个百分比；曲线、历史和响应图都随之变化';
    ui.negRatio = el('button', 'comp-toggle comp-neg', '允许负压缩比');
    ui.negRatio.title = '衰减缩放超过 100 % 时：默认最多压到相当于 ∞:1（曲线变平为止）；打开后可以继续加深，曲线会向下（输入越响输出越轻，"负压缩比"，一种特效）';
    ui.negRatio.onclick = () => {
      this.negRatio = !this.negRatio;
      this.send();
      this.refresh();
      this.changed();
    };
    ui.out = outputControl(this.outStage, { extra: [ui.grscale, ui.negRatio], onChange: () => this.changed() });
    const outSync = ui.out.sync;
    ui.out.sync = () => { outSync(); ui.grscale.setValue(this.v.grscale); ui.negRatio.classList.toggle('on', this.negRatio); };
    const panes = el('div', 'seg');
    ui.panes = [['hist', '历史', '右侧显示最近几秒的电平和增益衰减'], ['resp', '响应', '右侧显示压缩器对一个测试脉冲的响应（启动、保持、释放），随参数即时更新']].map(([id, text, title]) => {
      const b = el('button', null, text);
      b.title = title;
      b.dataset.id = id;
      b.onclick = () => { this.pane = id; this.refresh(); this.changed(); };
      panes.appendChild(b);
      return b;
    });
    top.append(lab('风格', styles), ui.autoRelease, ui.autoGain, lab('显示范围', range), panes,
      ui.out.el);
    if (!this.node) top.append(el('span', 'eq-help', '（此浏览器不支持 AudioWorklet：压缩器不工作）'));
    box.appendChild(top);

    // display
    const wrap = el('div', 'comp-graph');
    const canvas = el('canvas');
    wrap.appendChild(canvas);
    if (this.graphH) wrap.style.height = this.graphH + 'px';
    box.appendChild(wrap);
    const vres = el('div', 'eq-vresize');
    vres.title = '拖动调整高度（Alt+点击复位）';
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
    box.appendChild(vres);
    canvas.title = '拖动虚线（阈值）调整（Shift 精细）· 双击输入阈值 · Alt+单击恢复默认阈值 · 拖动中间分隔线调整左右比例（Alt+单击复位）';
    ui.canvas = canvas;
    ui.wrap = wrap;
    ui.g = canvas.getContext('2d');
    this.bindGraph(canvas);

    // knobs
    const mk = ([id, label, opt, title]) => {
      const p = P[id];
      const k = knob({ label, min: p.min, max: p.max, def: p.def, ...opt, onChange: (v, final) => this.setParam(id, v, final) });
      k.el.title = title;
      return k;
    };
    ui.knobs = {};
    const row = el('div', 'comp-knobs');
    KNOBS.forEach((d, i) => {
      ui.knobs[d[0]] = mk(d);
      if (i === 4 || i === 8) row.appendChild(el('span', 'comp-sep'));
      row.appendChild(ui.knobs[d[0]].el);
    });
    // test burst of the response view (shown with it): level, length, and
    // what the compressor does with it
    ui.test = el('div', 'comp-test');
    const testKnob = (kind, label, opt, title) => {
      const k = knob({ label, min: TEST[kind].min, max: TEST[kind].max, def: TEST_DEF[kind], ...opt,
        onChange: (v, final) => {
          this.test[kind] = kind === 'level' ? Math.round(v * 10) / 10 : Math.round(v);
          this.dirty = true;
          if (final) this.changed();
        } });
      k.el.title = title;
      return k;
    };
    ui.testLevel = testKnob('level', '脉冲电平', { format: fmtDb, unit: 'dB', digits: 1 }, '测试脉冲的电平（dBFS，峰值）；前后是比它低 24 dB 的信号');
    ui.testLength = testKnob('length', '脉冲长度', { log: true, format: fmtMs, unit: 'ms', digits: 0 }, '测试脉冲的长度');
    ui.test.append(el('span', 'comp-sep'), ui.testLevel.el, ui.testLength.el);
    row.appendChild(ui.test);
    const bottom = el('div', 'comp-bottom');
    bottom.append(row);
    box.appendChild(bottom);

    // side chain, below the knobs: folded by default (header only); its
    // settings apply only while it is on (启用), folded or not
    const sc = el('div', 'comp-sc' + (this.scOpen ? ' open' : ''));
    const head = el('div', 'comp-sc-head');
    const fold = el('button', 'comp-sc-fold');
    const setFold = () => {
      fold.replaceChildren(icon(this.scOpen ? 'expand' : 'right'), el('span', null, '侧链'));
      fold.title = this.scOpen ? '收起侧链' : '展开侧链（侧链 EQ、电平、立体声联动、监听）';
    };
    setFold();
    fold.onclick = () => {
      this.scOpen = !this.scOpen;
      sc.classList.toggle('open', this.scOpen);
      setFold();
      this.changed();
    };
    ui.scOn = el('button', 'comp-toggle', '启用');
    ui.scOn.title = '启用侧链：侧链 EQ、电平和立体声联动只在启用时生效（未启用：检测器听原始输入，两个声道完全联动）';
    ui.scOn.onclick = () => {
      this.sc.on = !this.sc.on;
      this.send();
      this.refresh();
      this.changed();
    };
    ui.scSummary = el('span', 'comp-sc-summary');
    head.append(fold, ui.scOn, ui.scSummary);
    const body = el('div', 'comp-sc-body');
    const eqBox = el('div', 'comp-sc-eq');
    this.scEq = new ScEq(this);
    this.scEq.mount(eqBox);
    const knobs = el('div', 'comp-sc-knobs');
    for (const d of SC_KNOBS) {
      ui.knobs[d[0]] = mk(d);
      knobs.appendChild(ui.knobs[d[0]].el);
    }
    const listen = iconButton('headphones', '按住监听侧链（检测器听到的信号）');
    listen.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      e.preventDefault();
      listen.setPointerCapture(e.pointerId);
      this.listen = true;
      listen.classList.add('on');
      this.send();
    });
    const stop = () => {
      if (!this.listen) return;
      this.listen = false;
      listen.classList.remove('on');
      this.send();
    };
    listen.addEventListener('pointerup', stop);
    listen.addEventListener('pointercancel', stop);
    knobs.appendChild(listen);
    body.append(eqBox, knobs);
    sc.append(head, body);
    box.appendChild(sc);
    root.appendChild(box);

    this.resizeObs = new ResizeObserver(() => this.resize());
    this.resizeObs.observe(wrap);
    this.resize();
    this.send(); // ui on: the worklet starts sending levels
    this.refresh();
    const loop = () => {
      if (this.dirty) this.draw();
      if (this.scOpen) this.scEq.draw(this.sc.on); // the spectrum moves: every frame
      this.raf = requestAnimationFrame(loop);
    };
    loop();
  }

  unmount() {
    cancelAnimationFrame(this.raf);
    this.resizeObs?.disconnect();
    this.scEq?.unmount();
    this.scEq = null;
    this.ui = null;
    this.send(); // ui off: no more level messages
  }

  resize() {
    const { canvas, wrap, g } = this.ui;
    const dpr = window.devicePixelRatio || 1;
    this.W = wrap.clientWidth;
    this.H = wrap.clientHeight;
    canvas.width = Math.round(this.W * dpr);
    canvas.height = Math.round(this.H * dpr);
    canvas.style.width = this.W + 'px';
    canvas.style.height = this.H + 'px';
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.dirty = true;
  }

  // Controls follow the values; the display redraws.
  refresh() {
    const ui = this.ui;
    this.dirty = true;
    if (!ui) return;
    for (const [k, kn] of Object.entries(ui.knobs)) kn.set(this.v[k]);
    for (const b of ui.styles) b.classList.toggle('on', b.dataset.id === this.style);
    ui.autoRelease.classList.toggle('on', this.autoRelease || this.style === 'opto');
    ui.autoRelease.disabled = this.style === 'opto';
    ui.autoGain.classList.toggle('on', this.autoGain);
    ui.rangeSel.value = this.view;
    for (const b of ui.panes) b.classList.toggle('on', b.dataset.id === this.pane);
    ui.negRatio.classList.toggle('on', this.negRatio);
    ui.test.hidden = this.pane !== 'resp';
    ui.testLevel.set(this.test.level);
    ui.testLength.set(this.test.length);
    ui.scOn.classList.toggle('on', this.sc.on);
    ui.scOn.parentNode.parentNode.classList.toggle('off', !this.sc.on);
    const n = this.sc.bands.length;
    ui.scSummary.textContent = this.sc.on
      ? [n ? n + ' 个频点' : '无 EQ', '电平 ' + fmtDb(this.v.scgain), '联动 ' + this.v.link.toFixed(0) + ' %'].join(' · ')
      : '未启用：检测器听原始输入';
  }

  // ---------- display ----------

  // Layout: transfer curve on the left (its share of the width: split),
  // history to its right; dB labels left of the curve and right of the
  // history; sx is the divider.
  // Response view: a test burst (comp-dsp.js burstResponse) through the
  // compressor as set without its side chain (level, link, EQ), drawn like
  // the history (input filled, output line,
  // gain reduction from the top, threshold dashed). The time axis has three
  // parts (before, during and after the burst; ticks count from the burst's
  // start and from its end). A plate at the top right has the legend and
  // the read-offs.
  drawResponse({ hx, hy, hw, hh, HY, R, t, dim, lineCol, grc, col, v }) {
    const g = this.ui.g, points = Math.max(2, Math.round(hw / 2));
    // without the side chain: its EQ would color the 1 kHz test tone and
    // its level move the threshold, which says little about the dynamics
    const rv = { ...v, scgain: 0, link: 100, style: this.style, autoRelease: this.autoRelease, autoGain: this.autoGain, scOn: false, scSections: null };
    const key = JSON.stringify([rv, this.test, points]);
    if (key !== this.respKey) {
      this.respKey = key;
      this.resp = burstResponse(rv, this.test, this.ctx.sampleRate, points);
    }
    const r = this.resp, n = points, px = k => hx + ((k + 0.5) / n) * hw;
    const [F0, F1] = r.F, x0 = hx + F0 * hw, x1 = hx + F1 * hw;
    g.save();
    g.beginPath(); g.rect(hx, hy, hw, hh); g.clip();
    // the burst: lighter, its edges marked
    g.fillStyle = col('--text');
    g.globalAlpha = 0.05;
    g.fillRect(x0, hy, x1 - x0, hh);
    g.globalAlpha = 0.35;
    g.strokeStyle = dim;
    g.lineWidth = 1;
    g.beginPath();
    for (const x of [x0, x1]) { g.moveTo(Math.round(x) + 0.5, hy); g.lineTo(Math.round(x) + 0.5, hy + hh); }
    g.stroke();
    g.globalAlpha = 1;
    // time ticks per part: from the burst's start, then from its end; none
    // on the squeezed rest of a long burst (it is steady there)
    const steps = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 2500, 5000];
    // labels: numbers, the unit only on the last of each part (ms below 1 s
    // steps, s from there); "+" counts from the burst's end
    const num = (ms, sec) => (sec ? +(ms / 1000).toFixed(2) : ms) + '';
    g.fillStyle = dim;
    g.textAlign = 'center';
    g.textBaseline = 'bottom';
    g.font = '500 11px ' + col('--font-num');
    for (const sgm of r.segs) {
      if (!sgm.f0 || sgm.brk) continue; // the lead-in and a squeezed part have none
      const xa = hx + sgm.f0 * hw, w = (sgm.f1 - sgm.f0) * hw, span = sgm.t1 - sgm.t0;
      const plus = sgm.from > r.pre ? '+' : '';
      // as dense as the labels allow: the widest number plus a gap apart
      const room = x => g.measureText(plus + num(Math.floor((sgm.t1 - sgm.from) / x) * x, x >= 1000)).width + 14;
      const st = steps.find(x => (x / span) * w >= room(x)) || 10000;
      const sec = st >= 1000, unit = sec ? ' s' : ' ms';
      const ts = [];
      for (let t = Math.ceil((sgm.t0 - sgm.from + 1e-9) / st) * st; t <= sgm.t1 - sgm.from; t += st) {
        const x = xa + ((t + sgm.from - sgm.t0) / span) * w;
        if (x - xa >= 14 && xa + w - x >= 22) ts.push([t, x]);
      }
      ts.forEach(([t, x], k) => g.fillText(plus + num(t, sec) + (k === ts.length - 1 ? unit : ''), x, hy + hh - 3));
    }
    // input: filled
    g.fillStyle = dim;
    g.globalAlpha = 0.25;
    g.beginPath();
    g.moveTo(hx, hy + hh);
    for (let k = 0; k < n; k++) g.lineTo(px(k), HY(Math.max(-R - 1, r.inp[k])));
    g.lineTo(hx + hw, hy + hh);
    g.fill();
    g.globalAlpha = 1;
    // input envelope: also a line, so it reads as the signal, not a backdrop
    g.strokeStyle = col('--text');
    g.globalAlpha = 0.55;
    g.lineWidth = 1.5;
    g.lineJoin = 'round';
    g.beginPath();
    for (let k = 0; k < n; k++) {
      const y = HY(Math.max(-R - 1, r.inp[k]));
      if (k) g.lineTo(px(k), y); else g.moveTo(px(k), y);
    }
    g.stroke();
    g.globalAlpha = 1;
    // output: line
    g.strokeStyle = lineCol;
    g.lineWidth = 2;
    g.beginPath();
    for (let k = 0; k < n; k++) {
      const y = HY(Math.max(-R - 1, r.out[k]));
      if (k) g.lineTo(px(k), y); else g.moveTo(px(k), y);
    }
    g.stroke();
    // gain reduction: from the top
    g.strokeStyle = grc;
    g.lineWidth = 2.5;
    g.beginPath();
    for (let k = 0; k < n; k++) {
      const y = Math.max(hy + 1.25, HY(Math.max(-R, r.gr[k])));
      if (k) g.lineTo(px(k), y); else g.moveTo(px(k), y);
    }
    g.stroke();
    // threshold
    g.setLineDash([4, 4]);
    g.strokeStyle = dim;
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(hx, Math.round(HY(t)) + 0.5); g.lineTo(hx + hw, Math.round(HY(t)) + 0.5);
    g.stroke();
    g.setLineDash([]);
    g.restore();

    // legend and read-offs: a plate at the top right
    const fmt = x => (x == null ? '超出显示' : x < 0 ? '提前 ' + fmtMs(-x) : fmtMs(x));
    const rows = r.change < -0.05
      ? [['衰减', fmtDb(r.peak), grc], ['启动到 90 %', fmt(r.attack)], ...(r.release == null ? [] : [['释放到 10 %', fmt(r.release)]])]
      : [['衰减', '未触发（低于阈值）']];
    const font = col('--font-num'), ui = col('--font'), text = col('--text');
    g.textBaseline = 'middle';
    g.font = '12px ' + ui;
    const lw = Math.max(...rows.map(x => g.measureText(x[0]).width)) + 10;
    g.font = '600 12px ' + font;
    const vw = Math.max(...rows.map(x => g.measureText(x[1]).width));
    const legend = [['输入', text, 0.55, 1.5], ['输出', lineCol, 1, 2], ['衰减', grc, 1, 2.5]];
    g.font = '12px ' + ui;
    const gw = legend.reduce((a, l) => a + 18 + g.measureText(l[0]).width + 10, -10);
    const pw = Math.max(lw + vw, gw) + 16, ph = 16 * (rows.length + 1) + 8;
    const px0 = hx + hw - pw - 8, py0 = hy + 10;
    g.fillStyle = col('--panel');
    g.globalAlpha = 0.88;
    g.beginPath();
    g.roundRect(px0, py0, pw, ph, 4);
    g.fill();
    g.globalAlpha = 1;
    let x = px0 + 8, y = py0 + 12;
    g.textAlign = 'left';
    for (const [name, c, a, w] of legend) {
      g.strokeStyle = c;
      g.globalAlpha = a;
      g.lineWidth = w;
      g.beginPath(); g.moveTo(x, y); g.lineTo(x + 14, y); g.stroke();
      g.globalAlpha = 1;
      g.fillStyle = dim;
      g.fillText(name, x + 18, y);
      x += 18 + g.measureText(name).width + 10;
    }
    rows.forEach(([label, value, c], i) => {
      const yy = py0 + 12 + 16 * (i + 1);
      g.font = '12px ' + ui;
      g.fillStyle = dim;
      g.fillText(label, px0 + 8, yy);
      g.font = '600 12px ' + font;
      g.fillStyle = c || text;
      g.fillText(value, px0 + 8 + lw, yy);
    });
  }

  // Is the pointer on a threshold line: the vertical one on the curve, the
  // horizontal one on the history / response (within 6 px)?
  nearThreshold(p, L) {
    const t = this.v.threshold, R = this.view;
    if (p.x < L.sx) return p.x >= L.tx && Math.abs(p.x - (L.tx + (1 + t / R) * L.tw)) <= 6;
    return p.x >= L.hx && Math.abs(p.y - this.yOf(t, L.ty, L.th)) <= 6;
  }

  layout() {
    const pad = 8, inner = this.W - pad - 26 - 30 - 16;
    const tw = Math.max(40, Math.round(inner * this.split));
    const tx = pad + 26, hx = tx + tw + 16;
    return { tx, ty: pad, tw, th: this.H - 2 * pad, hx, hw: Math.max(40, this.W - hx - 30), sx: tx + tw + 8 };
  }
  // level (dB) -> y in the display, 0 dB at the top
  yOf(db, y0, h) { return y0 + (-db / this.view) * h; }

  bindGraph(c) {
    let drag = null;
    const pos = e => {
      const r = c.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    c.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      c.setPointerCapture(e.pointerId);
      const p = pos(e), L = this.layout();
      const divider = Math.abs(p.x - L.sx) <= 6;
      if (e.altKey) {
        // Alt+click: the divider's default, elsewhere the threshold's
        if (divider) {
          this.split = SPLIT.def;
          this.dirty = true;
          this.changed();
        } else this.setParam('threshold', P.threshold.def, true);
        return;
      }
      // drags start only on the divider or near a threshold line (dashed),
      // so a stray press on the display changes nothing
      if (!divider && !this.nearThreshold(p, L)) return;
      drag = { x: p.x, y: p.y, t: this.v.threshold, split: divider ? this.split : null, curve: p.x < L.sx };
    });
    c.addEventListener('pointermove', e => {
      const p = pos(e), L = this.layout();
      c.style.cursor = (drag ? drag.split != null : Math.abs(p.x - L.sx) <= 6) ? 'col-resize'
        : drag || this.nearThreshold(p, L) ? (p.x < L.sx ? 'ew-resize' : 'ns-resize') : 'default';
      if (!drag) return;
      if (drag.split != null) {
        const inner = this.W - 8 - 26 - 30 - 16;
        this.split = clamp(drag.split + (p.x - drag.x) / inner, SPLIT.min, SPLIT.max);
        this.dirty = true;
        return;
      }
      // dB per pixel of the side being dragged
      const k = (this.view / (drag.curve ? L.tw : L.th)) * (isFine(e) ? 0.1 : 1);
      const d = drag.curve ? p.x - drag.x : drag.y - p.y;
      this.setParam('threshold', drag.t + d * k, false);
      if (isFine(e)) { drag.x = p.x; drag.y = p.y; drag.t = this.v.threshold; }
    });
    const end = () => {
      if (drag) this.changed();
      drag = null;
    };
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', end);
    // double-click: type the threshold (a box at the pointer)
    c.addEventListener('dblclick', e => {
      const p = pos(e);
      if (Math.abs(p.x - this.layout().sx) <= 6) return;
      const at = el('span', 'comp-at');
      at.style.left = p.x + 'px';
      at.style.top = p.y + 'px';
      this.ui.wrap.appendChild(at);
      promptNumber(at, +this.v.threshold.toFixed(1), {
        min: P.threshold.min, max: P.threshold.max, step: 0.1, unit: 'dB',
        onCommit: v => this.setParam('threshold', clamp(v, P.threshold.min, P.threshold.max), true),
        onDone: () => at.remove(),
      });
    });
  }

  draw() {
    this.dirty = false;
    const { g } = this.ui, W = this.W, H = this.H;
    if (!W || !H) return;
    const css = getComputedStyle(this.ui.canvas);
    const col = n => css.getPropertyValue(n).trim();
    const text = col('--text'), dim = col('--dim'), grid = col('--track-line');
    const accent = col('--accent'), lineCol = col('--level-line'), grc = col('--gr');
    const L = this.layout(), R = this.view, v = this.eff();
    g.clearRect(0, 0, W, H);
    g.font = '500 12px ' + col('--font-num'); // as the EQ's axis labels
    g.textBaseline = 'middle';

    // --- transfer curve ---
    const { tx, ty, tw, th } = L;
    const X = db => tx + (1 + db / R) * tw, Y = db => ty + (-db / R) * th;
    g.fillStyle = col('--track');
    g.fillRect(tx, ty, tw, th);
    g.strokeStyle = grid;
    g.lineWidth = 1;
    const step = R <= 6 ? 1 : R <= 12 ? 2 : R <= 24 ? 3 : R <= 48 ? 6 : 12;
    g.fillStyle = dim;
    g.textAlign = 'right';
    for (let d = 0; d >= -R; d -= step) {
      g.beginPath();
      g.moveTo(tx, Math.round(Y(d)) + 0.5); g.lineTo(tx + tw, Math.round(Y(d)) + 0.5);
      g.moveTo(Math.round(X(d)) + 0.5, ty); g.lineTo(Math.round(X(d)) + 0.5, ty + th);
      g.stroke();
      g.fillText(d ? '−' + -d : '0', tx - 4, Y(d));
    }
    // Levels are shown as the detector hears them: shifted by the side-chain
    // level (lower it to bring a loud signal to a comfortable spot), while
    // the threshold stays where it is set.
    const sg = v.scgain, vd = { ...v, scgain: 0 };
    const t = v.threshold, w = v.knee;
    g.fillStyle = accent;
    g.globalAlpha = 0.08;
    g.fillRect(X(Math.max(-R, t - w / 2)), ty, X(Math.min(0, t + w / 2)) - X(Math.max(-R, t - w / 2)), th);
    g.globalAlpha = 1;
    g.setLineDash([4, 4]);
    g.strokeStyle = dim;
    g.beginPath();
    g.moveTo(Math.round(X(t)) + 0.5, ty); g.lineTo(Math.round(X(t)) + 0.5, ty + th);
    g.stroke();
    g.setLineDash([]);
    // unity line and the curve
    g.strokeStyle = grid;
    g.beginPath(); g.moveTo(X(-R), Y(-R)); g.lineTo(X(0), Y(0)); g.stroke();
    g.save();
    g.beginPath(); g.rect(tx, ty, tw, th); g.clip();
    g.strokeStyle = accent;
    g.lineWidth = 2;
    g.beginPath();
    for (let i = 0; i <= 200; i++) {
      const x = -R + (R * i) / 200, y = transfer(x, vd);
      if (i) g.lineTo(X(x), Y(y)); else g.moveTo(X(x), Y(y));
    }
    g.stroke();
    // current level
    const last = this.last;
    if (last) {
      const lin = Math.max(last.inL, last.inR) + sg;
      if (lin > -R) {
        g.fillStyle = text;
        g.beginPath();
        g.arc(X(lin), Y(transfer(lin, vd)), 4, 0, 2 * Math.PI);
        g.fill();
      }
    }
    g.restore();

    // divider between the parts (draggable)
    g.fillStyle = col('--control-border');
    g.fillRect(Math.round(L.sx) - 1, ty + th / 2 - 24, 3, 48);

    // --- history ---
    const { hx, hw } = L, hy = ty, hh = H - 2 * ty;
    const HY = db => this.yOf(db, hy, hh);
    g.fillStyle = col('--track');
    g.fillRect(hx, hy, hw, hh);
    g.strokeStyle = grid;
    g.lineWidth = 1;
    g.textAlign = 'left';
    g.fillStyle = dim;
    for (let d = 0; d >= -R; d -= step) {
      const y = Math.round(HY(d)) + 0.5;
      g.beginPath(); g.moveTo(hx, y); g.lineTo(hx + hw, y); g.stroke();
      g.fillText(d ? '−' + -d : '0', hx + hw + 6, HY(d));
    }
    if (this.pane === 'resp') {
      this.drawResponse({ hx, hy, hw, hh, HY, R, t, dim, lineCol, grc, col, v });
      return;
    }
    const hist = this.hist, n = hist.length, dx = hw / (HISTORY - 1);
    const px = i => hx + hw - (n - 1 - i) * dx;
    g.save();
    g.beginPath(); g.rect(hx, hy, hw, hh); g.clip();
    // time marks under everything, moving with the history: a faint dotted
    // line every 100 ms (10 points), a clearer dashed one every second
    {
      const N = this.histN || 0;
      g.lineWidth = 1;
      for (let i = n - 1 - ((N - 1) % 10); i >= 0; i -= 10) {
        const sec = (N - n + i) % 100 === 0;
        g.strokeStyle = grid;
        g.globalAlpha = sec ? 1 : 0.8;
        g.setLineDash(sec ? [4, 3] : [1, 3]);
        const x = Math.round(px(i)) + 0.5;
        g.beginPath(); g.moveTo(x, hy); g.lineTo(x, hy + hh); g.stroke();
      }
      g.setLineDash([]);
      g.globalAlpha = 1;
    }
    if (n > 1) {
      // input: filled
      g.fillStyle = dim;
      g.globalAlpha = 0.25;
      g.beginPath();
      g.moveTo(px(0), hy + hh);
      for (let i = 0; i < n; i++) g.lineTo(px(i), HY(Math.max(-R - 1, hist[i].inS + sg)));
      g.lineTo(px(n - 1), hy + hh);
      g.fill();
      g.globalAlpha = 1;
      // output: line
      g.strokeStyle = lineCol;
      g.lineWidth = 2;
      g.lineJoin = 'round';
      g.beginPath();
      for (let i = 0; i < n; i++) {
        const y = HY(Math.max(-R - 1, hist[i].outS + sg));
        if (i) g.lineTo(px(i), y); else g.moveTo(px(i), y);
      }
      g.stroke();
      // gain reduction: from the top
      g.strokeStyle = grc;
      // 2.5 px, kept whole at 0 dB (the top edge would cut half of it)
      g.lineWidth = 2.5;
      g.beginPath();
      for (let i = 0; i < n; i++) {
        const y = Math.max(hy + 1.25, HY(Math.max(-R, hist[i].gr)));
        if (i) g.lineTo(px(i), y); else g.moveTo(px(i), y);
      }
      g.stroke();
    }
    // threshold
    g.setLineDash([4, 4]);
    g.strokeStyle = dim;
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(hx, Math.round(HY(t)) + 0.5); g.lineTo(hx + hw, Math.round(HY(t)) + 0.5);
    g.stroke();
    g.setLineDash([]);
    g.restore();
    // readouts: gain reduction now, auto gain
    // (on a plate, so the curves under them do not get in the way)
    const gr = last ? last.gr : 0;
    const lines = [['增益衰减 ' + (gr > -0.05 ? '0.0' : '−' + (-gr).toFixed(1)) + ' dB', grc]];
    if (this.autoGain) lines.push(['自动增益 ' + fmtDb(autoGain(v)), dim]);
    g.font = '600 12px ' + col('--font-num');
    const pw = Math.max(...lines.map(l => g.measureText(l[0]).width)) + 16;
    g.fillStyle = col('--panel');
    g.globalAlpha = 0.85;
    g.beginPath();
    g.roundRect(hx + 8, hy + hh - 10 - lines.length * 16, pw, lines.length * 16 + 4, 4);
    g.fill();
    g.globalAlpha = 1;
    g.textAlign = 'left';
    lines.forEach(([s, c], i) => {
      g.fillStyle = c;
      g.fillText(s, hx + 16, hy + hh - 8 - (lines.length - i) * 16 + 8);
    });
  }
}
