// Shared controls. Convention across tools: right-click a control to type an
// exact value.
import { el } from './dom.js';

// Pop up a number box centered on `anchor`. Enter or leaving the box commits
// (onCommit(value) with a finite number), Escape cancels.
export function promptNumber(anchor, value, { min, max, step = 'any', onCommit }) {
  const r = anchor.getBoundingClientRect();
  const input = el('input', 'num-popup');
  input.type = 'number';
  if (min != null) input.min = min;
  if (max != null) input.max = max;
  input.step = step;
  input.value = value;
  input.style.left = r.left + r.width / 2 + 'px';
  input.style.top = r.top + r.height / 2 + 'px';
  document.body.appendChild(input);
  input.select();

  let done = false;
  const finish = ok => {
    if (done) return;
    done = true;
    const v = parseFloat(input.value);
    input.remove();
    if (ok && Number.isFinite(v)) onCommit(v);
  };
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') finish(true);
    else if (e.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(true));
}

// Right-clicking `el` focuses the text input `target` and selects its text.
export function rightClickFocus(el, target) {
  el.addEventListener('contextmenu', e => {
    e.preventDefault();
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
// Right-click the slider or the readout to type a level in dB.
// onChange(gain) gets the exact gain; set(gain) updates the display.
export function gainSlider(slider, out, onChange) {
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
  const edit = e => {
    e.preventDefault();
    const g = +slider.value;
    const db = g > 0 ? Math.round(20 * Math.log10(g) * 10) / 10 : SILENT_DB;
    promptNumber(out, db, {
      min: SILENT_DB, max: Math.round(20 * Math.log10(max) * 10) / 10, step: 0.1,
      onCommit: v => {
        const gain = v <= SILENT_DB ? 0 : Math.min(max, Math.pow(10, v / 20));
        set(gain);
        onChange(gain);
      },
    });
  };
  slider.addEventListener('contextmenu', edit);
  out.addEventListener('contextmenu', edit);
  out.title = '右键输入 dB';
  return { set };
}
