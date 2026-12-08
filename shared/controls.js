// Shared controls and the interaction conventions from DESIGN.md:
//   drag              change the value (relative: a click alone changes nothing),
//                     sliders included
//   Shift+drag        fine adjustment (a tenth of the speed)
//   double-click      type an exact value (right-click does the same for now;
//                     on a Mac, Ctrl+click is a right-click and does too)
//   Alt/Option+click  reset to the default
import { el } from './dom.js';

// True when a pointer event asks for fine adjustment.
export const isFine = e => e.shiftKey;
const FINE = 0.1; // speed of a fine drag

// Edit gesture: double-click, or right-click until right-click gets a menu.
// Range inputs also become relative (rangeConventions).
export function onEdit(target, fn) {
  if (target.type === 'range') rangeConventions(target);
  target.addEventListener('dblclick', e => fn(e));
  target.addEventListener('contextmenu', e => {
    e.preventDefault();
    fn(e);
  });
}

// Make a native range input follow the conventions instead of the browser's
// click-to-jump: every drag is relative (the value moves with the pointer
// from where it was; Shift for a tenth of the speed), and a click alone
// changes nothing, so the first click of a double-click never touches the
// value (or the sound). Listeners get changes through `input` events, as
// usual; arrow keys on a focused slider keep working.
function rangeConventions(slider) {
  if (slider.dataset.conventions) return;
  slider.dataset.conventions = '1';
  slider.classList.add('relative');
  const setValue = v => {
    const old = slider.value;
    slider.value = v;
    if (slider.value !== old) slider.dispatchEvent(new Event('input'));
  };

  slider.addEventListener('pointerdown', e => {
    if (e.button !== 0 || e.altKey) return;
    e.preventDefault(); // no jump to the pointer
    slider.focus();
    slider.setPointerCapture(e.pointerId);
    const min = +slider.min, max = +slider.max;
    let raw = +slider.value, x = e.clientX, moved = false;
    const move = ev => {
      // Fine while Shift is held; switching mid-drag never jumps.
      const k = isFine(ev) ? FINE : 1;
      raw = Math.max(min, Math.min(max, raw + ((ev.clientX - x) / slider.clientWidth) * (max - min) * k));
      x = ev.clientX;
      moved = true;
      setValue(raw);
    };
    const up = () => {
      slider.removeEventListener('pointermove', move);
      if (moved) slider.dispatchEvent(new Event('change'));
    };
    slider.addEventListener('pointermove', move);
    slider.addEventListener('pointerup', up, { once: true });
    slider.addEventListener('pointercancel', up, { once: true });
  });
}

// Reset gesture: Alt/Option+click. Runs on pointerdown and cancels it, so a
// slider does not also jump to the click position.
export function onReset(target, fn) {
  target.addEventListener('pointerdown', e => {
    if (e.button !== 0 || !e.altKey) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    fn(e);
  });
}

// Pop up a number box over `anchor`. Enter or leaving the box commits
// (onCommit(value) with a finite number), Escape cancels.
// By default the box is centered on the anchor (e.g. over a bar). With
// `cover`, the anchor is a piece of text (e.g. a readout): the box takes its
// exact place and type, and the text is hidden while editing, so the text
// itself appears to become editable.
// `unit` (with cover) stays shown after the number while editing.
// `parse(text)` makes it a text box that accepts more than plain numbers
// (e.g. note names); it returns the number, or NaN to ignore the input.
// `onDone()` runs when the box closes, committed or not.
export function promptNumber(anchor, value, { min, max, step = 'any', onCommit, onDone = null, cover = false, unit = '', parse = null }) {
  const r = anchor.getBoundingClientRect();
  const input = el('input', 'num-popup' + (cover ? ' cover' : '') + (parse ? ' text' : ''));
  input.type = parse ? 'text' : 'number';
  if (min != null) input.min = min;
  if (max != null) input.max = max;
  input.step = step;
  input.value = value;
  let box = input; // what gets placed and removed
  if (cover) {
    const cs = getComputedStyle(anchor);
    // Numbers keep their right edge; free text (parse) is centered, wider.
    const w = parse ? Math.max(r.width + 16, 88) : Math.max(r.width, 64);
    box = el('span', 'num-cover');
    box.style.font = cs.font;
    box.style.left = (parse ? r.left + r.width / 2 - w / 2 : r.right - w) + 'px';
    box.style.top = r.top - 2 + 'px';
    box.style.width = w + 'px';
    box.style.height = r.height + 4 + 'px';
    box.appendChild(input);
    if (unit) box.appendChild(el('span', 'num-cover-unit', unit));
    anchor.style.visibility = 'hidden';
  } else {
    input.style.left = r.left + r.width / 2 + 'px';
    input.style.top = r.top + r.height / 2 + 'px';
  }
  document.body.appendChild(box);
  input.select();

  let done = false;
  const finish = ok => {
    if (done) return;
    done = true;
    const v = parse ? parse(input.value) : parseFloat(input.value);
    box.remove();
    if (cover) anchor.style.visibility = '';
    if (ok && Number.isFinite(v)) onCommit(v);
    if (onDone) onDone();
  };
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') finish(true);
    else if (e.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(true));
}

// A text box over `anchor` (e.g. to name something): Enter or leaving it
// commits non-empty text, Escape cancels.
export function promptText(anchor, value, { onCommit, placeholder = '' }) {
  const r = anchor.getBoundingClientRect();
  const input = el('input', 'num-popup text');
  input.type = 'text';
  input.value = value;
  input.placeholder = placeholder;
  input.style.width = Math.max(180, r.width) + 'px';
  input.style.left = r.left + r.width / 2 + 'px';
  input.style.top = r.top + r.height / 2 + 'px';
  document.body.appendChild(input);
  input.select();
  let done = false;
  const finish = ok => {
    if (done) return;
    done = true;
    const v = input.value.trim();
    input.remove();
    if (ok && v) onCommit(v);
  };
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') finish(true);
    else if (e.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(true));
}

// Editing `control` (double-click / right-click) focuses the text input
// `target` and selects its text, e.g. a slider and its number box.
export function editFocus(control, target) {
  onEdit(control, () => {
    target.focus();
    target.select();
  });
}

const SILENT_DB = -60; // typing this or less means silence

export function gainToDbText(g) {
  if (g <= 0) return '−∞ dB';
  const db = 20 * Math.log10(g);
  if (Math.abs(db) < 0.05) return '0.0 dB';
  return (db > 0 ? '+' : '−') + Math.abs(db).toFixed(1) + ' dB';
}

// A gain fader: a range input with a dB readout in `out`. The markup's
// slider.max is the maximum gain (e.g. 2 = +6 dB); the slider itself runs
// 0..1 with a fader law, gain = max * pos^3, so 0 dB sits well right of the
// middle (about 79% for +6 dB max) and the range below it is wide (half way
// is -12 dB). Edit (double-click / right-click) the slider or readout to
// type a level in dB; Alt+click resets to `def`. onChange(gain) gets the
// exact gain; set(gain) updates the display.
export function gainSlider(slider, out, onChange, def = 1) {
  const max = +slider.max;
  slider.min = 0;
  slider.max = 1;
  slider.step = 0.001;
  const toPos = g => Math.cbrt(Math.max(0, g) / max);
  const fromPos = p => max * p * p * p;
  const set = g => {
    slider.value = toPos(g);
    out.textContent = gainToDbText(g);
  };
  slider.addEventListener('input', () => {
    const g = fromPos(+slider.value);
    out.textContent = gainToDbText(g);
    onChange(g);
  });
  const edit = () => {
    const g = fromPos(+slider.value);
    const db = g > 0 ? Math.round(20 * Math.log10(g) * 10) / 10 : SILENT_DB;
    promptNumber(out, db, {
      min: SILENT_DB, max: Math.round(20 * Math.log10(max) * 10) / 10, step: 0.1, cover: true, unit: 'dB',
      onCommit: v => {
        const gain = v <= SILENT_DB ? 0 : Math.min(max, Math.pow(10, v / 20));
        set(gain);
        onChange(gain);
      },
    });
  };
  const reset = () => {
    set(def);
    onChange(def);
  };
  for (const t of [slider, out]) {
    onEdit(t, edit);
    onReset(t, reset);
  }
  out.title = '双击输入 dB，Alt+单击恢复默认';
  return { set };
}

// A rotary knob: label, dial and an editable readout, following the
// conventions above (vertical drag, up = more). Options:
//   label, min, max, def      range and default (Alt+click resets to def)
//   log, bipolar              log mapping; arc drawn from the center
//   format(v)                 readout text (with unit)
//   unit, digits              what typing shows: the value in `unit`,
//                             rounded to `digits` decimals
//   parse, editText           or: typing is free text read by parse(text),
//                             starting from editText(v)
//   onChange(v, final)        on every change; final at the end of a gesture
// Returns { el, set(v), setDef(v), setDisabled(bool) }.
const KNOB_PX = 200; // drag distance for the full range
export function knob({ label, min, max, def, log = false, map = null, bipolar = false, format, unit = '', digits = 2, parse = null, editText = null, onChange }) {
  const NS = 'http://www.w3.org/2000/svg';
  const root = el('div', 'knob');
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 48 48');
  svg.setAttribute('class', 'knob-dial');
  const part = (tag, cls) => {
    const p = document.createElementNS(NS, tag);
    p.setAttribute('class', cls);
    svg.appendChild(p);
    return p;
  };
  const track = part('path', 'knob-track');
  const arc = part('path', 'knob-arc');
  const cap = part('circle', 'knob-cap');
  cap.setAttribute('cx', 24); cap.setAttribute('cy', 24); cap.setAttribute('r', 14);
  const ptr = part('path', 'knob-ptr');
  const out = el('span', 'knob-val');
  root.append(svg, out, el('span', 'knob-label', label));

  const clamp01 = n => Math.max(0, Math.min(1, n));
  // value <-> knob position 0..1: linear, log, or a custom map { toN, fromN }
  const toN = map ? map.toN : v => (log ? Math.log(v / min) / Math.log(max / min) : (v - min) / (max - min));
  const fromN = map ? map.fromN : n => (log ? min * Math.pow(max / min, n) : min + (max - min) * n);
  const A0 = -135, A1 = 135; // degrees, 0 = up, clockwise
  const pt = (a, r) => {
    const t = ((a - 90) * Math.PI) / 180;
    return [24 + r * Math.cos(t), 24 + r * Math.sin(t)];
  };
  const arcPath = (a, b, r) => {
    if (b < a) [a, b] = [b, a];
    const [x0, y0] = pt(a, r), [x1, y1] = pt(b, r);
    return `M${x0} ${y0}A${r} ${r} 0 ${b - a > 180 ? 1 : 0} 1 ${x1} ${y1}`;
  };
  track.setAttribute('d', arcPath(A0, A1, 20));

  let value = def;
  const draw = () => {
    const a = A0 + (A1 - A0) * clamp01(toN(value));
    const from = bipolar ? 0 : A0;
    arc.setAttribute('d', Math.abs(a - from) < 0.5 ? '' : arcPath(from, a, 20));
    const [x0, y0] = pt(a, 5), [x1, y1] = pt(a, 13);
    ptr.setAttribute('d', `M${x0} ${y0}L${x1} ${y1}`);
    out.textContent = format(value);
  };
  const set = v => {
    value = Math.max(min, Math.min(max, v));
    draw();
  };
  const commit = v => {
    set(v);
    onChange(value, true);
  };

  svg.addEventListener('pointerdown', e => {
    if (e.button !== 0 || e.altKey) return;
    e.preventDefault();
    svg.setPointerCapture(e.pointerId);
    let n = clamp01(toN(value)), y = e.clientY, moved = false;
    const move = ev => {
      n = clamp01(n + ((y - ev.clientY) / KNOB_PX) * (isFine(ev) ? FINE : 1));
      y = ev.clientY;
      moved = true;
      set(fromN(n));
      onChange(value, false);
    };
    const up = () => {
      svg.removeEventListener('pointermove', move);
      if (moved) onChange(value, true);
    };
    svg.addEventListener('pointermove', move);
    svg.addEventListener('pointerup', up, { once: true });
    svg.addEventListener('pointercancel', up, { once: true });
  });
  const shown = () => (editText ? editText(value) : +value.toFixed(digits));
  const opts = { min, max, step: 'any', onCommit: commit, parse, unit: parse ? '' : unit };
  onEdit(svg, () => promptNumber(svg, shown(), opts));
  onEdit(out, () => promptNumber(out, shown(), { ...opts, cover: true }));
  for (const t of [svg, out]) onReset(t, () => commit(def));
  out.title = '双击输入数值，Alt+单击恢复默认';
  draw();
  return {
    el: root,
    set,
    setDef: v => { def = v; },
    setDisabled: off => root.classList.toggle('disabled', off),
  };
}

// A resize handle following the conventions: drag (relative, Shift fine),
// double-click to type the size in px, Alt+click for the default.
//   axis: 'x' or 'y'; sign: -1 when dragging toward negative grows it;
//   rate: size change per pixel moved (2 for something centered)
//   get() current size; set(px) apply it (clamped to min..max)
//   commit(px) at the end of a gesture (save)
export function resizeHandle(handle, { axis, sign = 1, rate = 1, min, max, def, get, set, commit }) {
  const clampPx = v => Math.round(Math.max(min, Math.min(max(), v)));
  handle.addEventListener('pointerdown', e => {
    if (e.button !== 0 || e.altKey) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    let size = get(), pos = axis === 'x' ? e.clientX : e.clientY, moved = false;
    const move = ev => {
      const p = axis === 'x' ? ev.clientX : ev.clientY;
      size = Math.max(min, Math.min(max(), size + sign * rate * (p - pos) * (isFine(ev) ? FINE : 1)));
      pos = p;
      moved = true;
      set(Math.round(size));
    };
    const up = () => {
      handle.removeEventListener('pointermove', move);
      if (moved) commit(clampPx(size));
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up, { once: true });
    handle.addEventListener('pointercancel', up, { once: true });
  });
  onEdit(handle, () => promptNumber(handle, Math.round(get()), {
    min, max: max(), step: 1, onCommit: v => { set(clampPx(v)); commit(clampPx(v)); },
  }));
  onReset(handle, () => { set(clampPx(def)); commit(clampPx(def)); });
}
