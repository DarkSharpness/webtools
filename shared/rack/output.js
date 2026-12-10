// Output stage shared by the rack's plugins (as in FabFilter's plugins,
// each has its own output): two gains on L/R or M/S, optionally linked.
//
//   const out = new OutputStage(ctx);   // audio: out.input -> out.output
//   out.getState() / out.setState(s)    // { mode, gainA, gainB, link }
//   outputControl(out, { extra, onChange })  // button + floating panel
//
// The panel is folded by default: a button in the plugin's top row shows a
// summary and opens it as a floating panel over the plugin (click the
// button again, press Escape or click elsewhere to close).
import { el } from '../dom.js';
import { iconButton } from '../icons.js';
import { paramRow } from './param-plugin.js';
import { dbToGain } from './plugin.js';

export const OUT_MIN = -60, OUT_MAX = 24; // dB; OUT_MIN means silent
const outGain = db => (db <= OUT_MIN ? 0 : dbToGain(db));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const round1 = v => Math.round(v * 10) / 10;

export class OutputStage {
  constructor(ctx) {
    this.mode = 'lr';  // the two gains act on L/R or M/S
    this.gainA = 0;    // dB, L or M
    this.gainB = 0;    // dB, R or S
    this.link = true;  // the two gains move together (keeping their difference)
    // out = M * in on two channels, M = [[ll, rl], [lr, rr]]
    const input = ctx.createGain();
    input.channelCount = 2;
    input.channelCountMode = 'explicit';
    input.channelInterpretation = 'speakers'; // mono -> both channels
    const split = ctx.createChannelSplitter(2), output = ctx.createChannelMerger(2);
    input.connect(split);
    this.g = {};
    for (const [name, from, to] of [['ll', 0, 0], ['rl', 1, 0], ['lr', 0, 1], ['rr', 1, 1]]) {
      this.g[name] = ctx.createGain();
      split.connect(this.g[name], from);
      this.g[name].connect(output, 0, to);
    }
    this.input = input;
    this.output = output;
    this.apply();
  }

  apply() {
    const a = outGain(this.gainA), b = outGain(this.gainB); // L (M), R (S)
    // M/S: L = M + S, R = M - S with M = (L+R)/2, S = (L-R)/2
    const m = this.mode === 'lr'
      ? { ll: a, rl: 0, lr: 0, rr: b }
      : { ll: (a + b) / 2, rl: (a - b) / 2, lr: (a - b) / 2, rr: (a + b) / 2 };
    for (const k in m) this.g[k].gain.value = m[k];
  }

  // The louder of the two gains: how far a response curve moves (exact when
  // they are equal; a lowered or silenced side leaves it in place).
  shift() { return Math.max(this.gainA, this.gainB); }

  isDefault() { return !this.gainA && !this.gainB; }

  getState() {
    return { mode: this.mode, gainA: this.gainA, gainB: this.gainB, link: this.link };
  }

  setState(s = {}) {
    this.mode = s.mode === 'ms' ? 'ms' : 'lr';
    this.gainA = Number.isFinite(+s.gainA) && s.gainA !== null ? clamp(+s.gainA, OUT_MIN, OUT_MAX) : 0;
    this.gainB = Number.isFinite(+s.gainB) && s.gainB !== null ? clamp(+s.gainB, OUT_MIN, OUT_MAX) : 0;
    this.link = s.link !== false;
    this.apply();
  }
}

// short labels; the meaning is in the hover text
const NAMES = {
  lr: [['L', '左声道'], ['R', '右声道']],
  ms: [['M', '中（Mid）：M = (L + R) / 2，左右声道里都是 +M'], ['S', '侧（Side）：S = (L − R) / 2，左声道里是 +S、右声道里是 −S（L = M + S，R = M − S）']],
};
const fmt = db => (db <= OUT_MIN ? '−∞' : (db > 0 ? '+' : db < 0 ? '−' : '') + Math.abs(db).toFixed(1));

// Button with a summary of the output, opening the output panel: L/R or
// M/S, the two gains with their link, then `extra` elements (rows of the
// plugin's own, e.g. the EQ's gain scale). `onChange()` after every change.
// Returns { el, sync() } (sync: show the stage's current values).
export function outputControl(stage, { extra = [], onChange = () => {} } = {}) {
  const box = el('span', 'out-ctl');
  const btn = el('button', 'out-btn');
  btn.title = '输出：L/R 或 M/S 两路增益';
  const pop = el('div', 'out-pop');
  pop.hidden = true;

  const head = el('div', 'out-head');
  head.appendChild(el('span', 'out-title', '输出'));
  const spec = id => ({ id, label: '', min: OUT_MIN, max: OUT_MAX, def: 0, step: 0.1, unit: 'dB' });
  let rowA, rowB;
  const setGain = (which, v) => {
    v = clamp(round1(v), OUT_MIN, OUT_MAX);
    const key = which === 'A' ? 'gainA' : 'gainB', other = which === 'A' ? 'gainB' : 'gainA';
    const d = v - stage[key];
    stage[key] = v;
    if (stage.link) {
      stage[other] = clamp(round1(stage[other] + d), OUT_MIN, OUT_MAX);
      (which === 'A' ? rowB : rowA).setValue(stage[other]);
    }
    stage.apply();
    summary();
    onChange();
  };
  rowA = paramRow(spec('gainA'), stage.gainA, v => setGain('A', v));
  rowB = paramRow(spec('gainB'), stage.gainB, v => setGain('B', v));
  const names = () => {
    NAMES[stage.mode].forEach(([name, title], k) => {
      const row = k ? rowB : rowA;
      row.querySelector('.param-label').textContent = name;
      row.title = title;
    });
  };
  const link = iconButton('link', '关联：两边同步增减（保持差值）');
  link.classList.add('out-link');
  link.onclick = () => {
    stage.link = !stage.link;
    link.classList.toggle('on', stage.link);
    onChange();
  };
  const pair = el('div', 'out-pair');
  const rows = el('div', 'out-pair-rows');
  rows.append(rowA, rowB);
  pair.append(link, rows);

  const modes = el('div', 'seg');
  for (const [m, text] of [['lr', 'L/R'], ['ms', 'M/S']]) {
    const b = el('button', null, text);
    b.dataset.mode = m;
    b.title = m === 'lr' ? '两个增益分别作用于左、右声道' : '两个增益分别作用于中、侧（Mid/Side）';
    b.onclick = () => {
      stage.mode = m;
      sync();
      stage.apply();
      onChange();
    };
    modes.appendChild(b);
  }
  head.appendChild(modes);
  pop.append(head, pair, ...extra);

  const summary = () => {
    const [a, b] = NAMES[stage.mode].map(n => n[0]);
    btn.textContent = stage.gainA === stage.gainB
      ? `输出 ${fmt(stage.gainA)} dB`
      : `${a} ${fmt(stage.gainA)} · ${b} ${fmt(stage.gainB)}`;
    btn.classList.toggle('changed', !stage.isDefault());
  };
  function sync() {
    for (const b of modes.children) b.classList.toggle('on', b.dataset.mode === stage.mode);
    names();
    rowA.setValue(stage.gainA);
    rowB.setValue(stage.gainB);
    link.classList.toggle('on', stage.link);
    summary();
  }
  sync();

  const outside = e => {
    // menus and number boxes may sit on <body>
    if (!box.contains(e.target) && !e.target.closest?.('.eq-menu, .num-popup, .num-cover')) close();
  };
  const key = e => { if (e.key === 'Escape') close(); };
  function close() {
    pop.hidden = true;
    btn.classList.remove('on');
    removeEventListener('pointerdown', outside, true);
    removeEventListener('keydown', key);
  }
  btn.onclick = () => {
    if (!pop.hidden) return close();
    pop.hidden = false;
    btn.classList.add('on');
    addEventListener('pointerdown', outside, true);
    addEventListener('keydown', key);
  };
  box.append(btn, pop);
  return { el: box, sync, close };
}
