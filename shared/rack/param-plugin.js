// Base for plugins whose settings are a fixed list of numeric parameters.
// Subclasses declare `static params` and implement apply(id, value); the
// generic UI is one slider + number box per parameter.
//
//   static params = [
//     { id: 'gain', label: '增益', min: -24, max: 24, def: 0, step: 0.1, unit: 'dB' },
//     { id: 'freq', label: '频率', min: 20, max: 20000, def: 1000, unit: 'Hz', log: true },
//   ];

import { Plugin } from './plugin.js';
import { el } from '../dom.js';
import { editFocus, onReset } from '../controls.js';

const SLIDER_STEPS = 1000;

export class ParamPlugin extends Plugin {
  static params = [];

  constructor(ctx) {
    super(ctx);
    this.values = {};
    for (const p of this.constructor.params) this.values[p.id] = p.def;
  }

  // Called once per parameter after construction and on every change.
  apply(_id, _value) {}

  init() {
    for (const p of this.constructor.params) this.apply(p.id, this.values[p.id]);
  }

  set(id, value) {
    const p = this.constructor.params.find(q => q.id === id);
    value = Math.max(p.min, Math.min(p.max, value));
    if (p.step) value = Math.round(value / p.step) * p.step;
    this.values[id] = value;
    this.apply(id, value);
    this.changed();
  }

  getState() { return { ...this.values }; }

  setState(s) {
    for (const p of this.constructor.params) {
      if (Number.isFinite(s[p.id])) this.values[p.id] = Math.max(p.min, Math.min(p.max, s[p.id]));
    }
    this.init();
  }

  mount(root) {
    const box = el('div', 'params');
    for (const p of this.constructor.params) box.appendChild(paramRow(p, this.values[p.id], v => this.set(p.id, v)));
    root.appendChild(box);
  }
}

// Slider position (0..SLIDER_STEPS) <-> value, linear or logarithmic.
const toPos = (p, v) => SLIDER_STEPS * (p.log
  ? Math.log(v / p.min) / Math.log(p.max / p.min)
  : (v - p.min) / (p.max - p.min));
const fromPos = (p, x) => (p.log
  ? p.min * Math.pow(p.max / p.min, x / SLIDER_STEPS)
  : p.min + (p.max - p.min) * x / SLIDER_STEPS);

export function formatValue(p, v) {
  const digits = p.digits ?? (p.step >= 1 ? 0 : p.step >= 0.1 ? 1 : 2);
  return v.toFixed(digits);
}

// One labelled parameter: slider + editable number. Double-click resets.
export function paramRow(p, value, onInput) {
  const row = el('label', 'param');
  row.appendChild(el('span', 'param-label', p.label));
  const slider = el('input');
  slider.type = 'range';
  slider.min = 0;
  slider.max = SLIDER_STEPS;
  const num = el('input', 'param-num');
  num.type = 'number';
  num.step = p.step || 'any';
  const unit = el('span', 'param-unit', p.unit || '');

  const show = v => {
    slider.value = toPos(p, v);
    num.value = formatValue(p, v);
  };
  slider.oninput = () => {
    const v = fromPos(p, +slider.value);
    onInput(v);
    num.value = formatValue(p, v);
  };
  num.onchange = () => {
    const v = parseFloat(num.value);
    if (Number.isFinite(v)) onInput(v);
    show(Math.max(p.min, Math.min(p.max, Number.isFinite(v) ? v : value)));
  };
  editFocus(slider, num);
  onReset(slider, () => {
    onInput(p.def);
    show(p.def);
  });
  onReset(num, () => {
    onInput(p.def);
    show(p.def);
  });
  show(value);
  row.append(slider, num, unit);
  row.setValue = show; // update the display without calling onInput
  return row;
}
