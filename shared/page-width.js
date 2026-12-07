// Adjustable page width: a handle on the right edge of <main>. Drag it
// (Shift for fine), double-click to type a width in px, Alt+click for the
// default. The width is shared by all tools (`webtools.width`); each page's
// <head> applies it before first paint, as for the theme.
import { el } from './dom.js';
import { isFine, onEdit, onReset, promptNumber } from './controls.js';

const KEY = 'webtools.width';
const MIN = 720, MAX = 2400, DEF = 1200;

const main = document.querySelector('main');
const root = document.documentElement;
const current = () => main.getBoundingClientRect().width;
const apply = w => {
  w = Math.round(Math.max(MIN, Math.min(MAX, w)));
  root.style.setProperty('--page-width', w + 'px');
  return w;
};
const save = w => {
  if (w === DEF) localStorage.removeItem(KEY);
  else localStorage.setItem(KEY, w);
};

const handle = el('div', 'width-handle');
handle.title = '拖动调整页面宽度；双击输入，Alt+单击恢复默认';
main.appendChild(handle);

handle.addEventListener('pointerdown', e => {
  if (e.button !== 0 || e.altKey) return;
  e.preventDefault();
  handle.setPointerCapture(e.pointerId);
  // Content is centered, so the edge moves half as far as the width grows.
  let w = current(), x = e.clientX;
  const move = ev => {
    w += 2 * (ev.clientX - x) * (isFine(ev) ? 0.1 : 1);
    x = ev.clientX;
    w = Math.max(MIN, Math.min(MAX, w));
    apply(w);
  };
  const up = () => {
    handle.removeEventListener('pointermove', move);
    save(apply(w));
    dispatchEvent(new Event('resize'));
  };
  handle.addEventListener('pointermove', move);
  handle.addEventListener('pointerup', up, { once: true });
  handle.addEventListener('pointercancel', up, { once: true });
});
onEdit(handle, () => promptNumber(handle, Math.round(current()), {
  min: MIN, max: MAX, step: 10, onCommit: v => save(apply(v)),
}));
onReset(handle, () => save(apply(DEF)));
