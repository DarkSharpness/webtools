// Shared controls and the interaction conventions from DESIGN.md:
//   drag              change the value (relative: a click alone changes nothing)
//   Shift+drag        fine adjustment (a tenth of the speed)
//   double-click      type an exact value (right-click does the same for now;
//                     on a Mac, Ctrl+click is a right-click and does too)
//   Alt/Option+click  reset to the default
import { el } from './dom.js';

// True when a pointer event asks for fine adjustment.
export const isFine = e => e.shiftKey;
const FINE = 0.1; // speed of a fine drag

// Edit gesture: double-click, or right-click until right-click gets a menu.
// Range inputs also get the slider conventions (rangeConventions).
export function onEdit(target, fn) {
  if (target.type === 'range') rangeConventions(target);
  target.addEventListener('dblclick', e => fn(e));
  target.addEventListener('contextmenu', e => {
    e.preventDefault();
    fn(e);
  });
}

// Make a native range input follow the conventions where the browser does
// not (listeners get the changes through `input` events, as usual):
// - Shift+drag is a relative drag at a tenth of the speed, instead of the
//   thumb jumping to the pointer.
// - It jumps to the click position, so the first click of a double-click
//   would change the value; the value from before that click is put back
//   before editing.
function rangeConventions(slider) {
  if (slider.dataset.conventions) return;
  slider.dataset.conventions = '1';
  const setValue = v => {
    const old = slider.value;
    slider.value = v;
    if (slider.value !== old) slider.dispatchEvent(new Event('input'));
  };

  slider.addEventListener('pointerdown', e => {
    if (e.button !== 0 || e.altKey || !isFine(e)) return;
    e.preventDefault(); // no jump to the pointer
    slider.setPointerCapture(e.pointerId);
    const min = +slider.min, max = +slider.max;
    let raw = +slider.value, x = e.clientX;
    const move = ev => {
      // Fine while Shift is held; letting go mid-drag continues at full speed.
      const k = isFine(ev) ? FINE : 1;
      raw = Math.max(min, Math.min(max, raw + ((ev.clientX - x) / slider.clientWidth) * (max - min) * k));
      x = ev.clientX;
      setValue(raw);
    };
    const up = () => {
      slider.removeEventListener('pointermove', move);
      slider.dispatchEvent(new Event('change'));
    };
    slider.addEventListener('pointermove', move);
    slider.addEventListener('pointerup', up, { once: true });
    slider.addEventListener('pointercancel', up, { once: true });
  });

  let before = null;
  slider.addEventListener('mousedown', e => {
    if (e.detail === 1) before = slider.value;
  });
  slider.addEventListener('dblclick', () => {
    if (before !== null) setValue(before);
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
export function promptNumber(anchor, value, { min, max, step = 'any', onCommit, cover = false, unit = '' }) {
  const r = anchor.getBoundingClientRect();
  const input = el('input', 'num-popup' + (cover ? ' cover' : ''));
  input.type = 'number';
  if (min != null) input.min = min;
  if (max != null) input.max = max;
  input.step = step;
  input.value = value;
  let box = input; // what gets placed and removed
  if (cover) {
    const cs = getComputedStyle(anchor);
    const w = Math.max(r.width, 64);
    box = el('span', 'num-cover');
    box.style.font = cs.font;
    box.style.left = r.right - w + 'px';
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
    const v = parseFloat(input.value);
    box.remove();
    if (cover) anchor.style.visibility = '';
    if (ok && Number.isFinite(v)) onCommit(v);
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

// A linear-gain range input (0..slider.max) with a dB readout in `out`.
// Edit (double-click / right-click) the slider or readout to type a level in
// dB; Alt+click resets to `def`. onChange(gain) gets the exact gain;
// set(gain) updates the display.
export function gainSlider(slider, out, onChange, def = 1) {
  const max = +slider.max;
  const set = g => {
    slider.value = g;
    out.textContent = gainToDbText(g);
  };
  slider.addEventListener('input', () => {
    const g = +slider.value;
    out.textContent = gainToDbText(g);
    onChange(g);
  });
  const edit = () => {
    const g = +slider.value;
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
