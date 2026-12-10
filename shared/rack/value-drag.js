// Values in an info box (lines marked data-kind) adjusted by dragging, as
// the readouts elsewhere: drag up or down (Shift for fine), Alt+click for
// the default. A click alone changes nothing, so a double-click still types
// (each box wires that itself). The pointer is captured on the container,
// which stays while its lines are rebuilt during the drag.
//
// spec(kind) -> null (not draggable) or
//   { get(), set(v, final), min, max, log?, per?, def? }
// `per`: change per pixel (log: factor per pixel, as an exponent of e;
// linear: units per pixel). onStart / onEnd bracket a drag (e.g. to keep the
// box on its band meanwhile).
import { isFine } from '../controls.js';

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

export function dragValues(box, spec, { onStart = () => {}, onEnd = () => {} } = {}) {
  box.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    const line = e.target.closest('[data-kind]');
    const s = line && spec(line.dataset.kind);
    if (!s) return;
    if (e.altKey) {
      e.preventDefault();
      if (s.def != null) s.set(s.def, true);
      return;
    }
    let y = e.clientY, v = s.get(), moved = false;
    const pointer = e.pointerId;
    const move = ev => {
      if (ev.pointerId !== pointer) return;
      const dy = y - ev.clientY;
      if (!moved && Math.abs(dy) < 3) return; // not yet a drag
      if (!moved) {
        moved = true;
        box.setPointerCapture(pointer);
        onStart();
      }
      y = ev.clientY;
      const k = isFine(ev) ? 0.1 : 1;
      v = s.log ? v * Math.exp(dy * (s.per ?? 0.01) * k) : v + dy * (s.per ?? 0.1) * k;
      v = clamp(v, s.min, s.max);
      s.set(v, false);
    };
    const up = ev => {
      if (ev.pointerId !== pointer) return;
      box.removeEventListener('pointermove', move);
      box.removeEventListener('pointerup', up);
      box.removeEventListener('pointercancel', up);
      if (moved) {
        s.set(v, true);
        onEnd();
      }
    };
    box.addEventListener('pointermove', move);
    box.addEventListener('pointerup', up);
    box.addEventListener('pointercancel', up);
  });
}
