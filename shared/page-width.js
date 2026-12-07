// Adjustable page width: handles on both edges of <main>. Drag one (Shift
// for fine), double-click to type a width in px, Alt+click for the default.
// The width is shared by all tools (`webtools.width`); each page's <head>
// applies it before first paint, as for the theme.
import { el } from './dom.js';
import { resizeHandle } from './controls.js';

const KEY = 'webtools.width';
const MIN = 720, MAX = 2400, DEF = 1200;

const main = document.querySelector('main');
const root = document.documentElement;
const set = w => root.style.setProperty('--page-width', w + 'px');
const commit = w => {
  set(w);
  if (w === DEF) localStorage.removeItem(KEY);
  else localStorage.setItem(KEY, w);
  dispatchEvent(new Event('resize'));
};

// Content is centered, so each edge moves half as far as the width grows.
for (const side of ['left', 'right']) {
  const handle = el('div', 'width-handle ' + side);
  handle.title = '拖动调整页面宽度；双击输入，Alt+单击恢复默认';
  main.appendChild(handle);
  resizeHandle(handle, {
    axis: 'x', sign: side === 'left' ? -1 : 1, rate: 2, min: MIN, max: () => MAX, def: DEF,
    get: () => main.getBoundingClientRect().width, set, commit,
  });
}
