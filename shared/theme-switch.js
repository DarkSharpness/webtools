// The corner widget on every page: dark/light switch, and a gear opening
// site-wide settings (the output clip's start, see shared/audio.js). Each
// page's <head> applies the saved theme (or the system preference) before
// first paint.
import { el } from './dom.js';
import { iconButton } from './icons.js';
import { onEdit, onReset, promptNumber } from './controls.js';
import { CLIP_MIN, CLIP_MAX, CLIP_DEF, clipStart, setClipStart } from './audio.js';

const KEY = 'webtools.theme';
// 'auto' follows the system (no saved choice); the others are saved.
const THEMES = [['auto', '跟随系统'], ['nord-dark', '深色'], ['nord', '浅色']];
const sys = matchMedia('(prefers-color-scheme: light)');
const systemTheme = () => (sys.matches ? 'nord' : 'nord-dark');
const saved = () => {
  const t = localStorage.getItem(KEY);
  return t === 'nord' || t === 'nord-dark' ? t : 'auto';
};
const apply = choice => {
  document.documentElement.dataset.theme = choice === 'auto' ? systemTheme() : choice;
};
// following the system: change along with it
sys.addEventListener('change', () => { if (saved() === 'auto') apply('auto'); });

const box = el('div', 'theme-switch');
const gear = iconButton('gear', '设置');
gear.classList.add('corner-gear');
box.appendChild(gear);
for (const [id, name] of THEMES) {
  const b = el('button', null, name);
  b.dataset.theme = id;
  b.classList.toggle('on', saved() === id);
  if (id === 'auto') b.title = '跟随系统的深色/浅色设置';
  b.onclick = () => {
    if (id === 'auto') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, id);
    apply(id);
    for (const x of box.querySelectorAll('button[data-theme]')) x.classList.toggle('on', x === b);
  };
  box.appendChild(b);
}
document.body.appendChild(box);

// ---------- settings popover ----------
const pop = el('div', 'settings-pop');
pop.hidden = true;
const row = el('label', 'settings-row');
const slider = el('input');
slider.type = 'range';
slider.min = CLIP_MIN;
slider.max = CLIP_MAX;
slider.step = 0.1;
const out = el('output', 'db-out');
const show = db => {
  slider.value = db;
  out.textContent = db >= 0 ? '0.0 dB（硬削）' : '−' + Math.abs(db).toFixed(1) + ' dB';
};
const set = db => {
  db = Math.round(Math.max(CLIP_MIN, Math.min(CLIP_MAX, db)) * 10) / 10;
  setClipStart(db);
  show(db);
};
slider.addEventListener('input', () => set(+slider.value));
const edit = () => promptNumber(out, clipStart(), { min: CLIP_MIN, max: CLIP_MAX, step: 0.1, cover: true, unit: 'dB', onCommit: set });
onEdit(slider, edit);
onEdit(out, edit);
for (const t of [slider, out]) onReset(t, () => set(CLIP_DEF));
row.append(el('span', null, '削波起点'), slider, out);
pop.append(
  el('div', 'settings-title', '输出'),
  row,
  el('div', 'settings-hint', '所有页面最后一级：起点以下完全不变，以上平滑压向 0 dBFS，永不超过；0 dB 为硬削波。'),
);
document.body.appendChild(pop);
show(clipStart());

gear.onclick = () => {
  pop.hidden = !pop.hidden;
  gear.classList.toggle('on', !pop.hidden);
  if (!pop.hidden) show(clipStart());
};
addEventListener('pointerdown', e => {
  if (!pop.hidden && !pop.contains(e.target) && !gear.contains(e.target)) {
    pop.hidden = true;
    gear.classList.remove('on');
  }
}, true);
