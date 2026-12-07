// The corner widget on every page: dark/light switch, and a gear opening
// site-wide settings (output clip start, oversampling; see shared/audio.js). Each
// page's <head> applies the saved theme (or the system preference) before
// first paint.
import { el } from './dom.js';
import { iconButton } from './icons.js';
import { onEdit, onReset, promptNumber } from './controls.js';
import {
  CLIP_MIN, CLIP_DEF, clipStart, setClipStart, CEIL_MIN, CEIL_MAX, CEIL_DEF, ceiling, setCeiling,
  OVERSAMPLE, oversample, setOversample, deviceRate, engineRate,
} from './audio.js';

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
// A row: label, slider, dB readout (double-click to type, Alt+click resets).
function dbRow(label, { min, max, def, get, set, text }) {
  const row = el('label', 'settings-row');
  const slider = el('input');
  slider.type = 'range';
  slider.min = min;
  slider.step = 0.1;
  const out = el('output', 'db-out');
  const show = () => {
    slider.max = max();
    slider.value = get();
    out.textContent = text(get());
  };
  const commit = db => {
    set(Math.round(Math.max(min, Math.min(max(), db)) * 10) / 10);
    showAll();
  };
  slider.addEventListener('input', () => commit(+slider.value));
  const edit = () => promptNumber(out, get(), { min, max: max(), step: 0.1, cover: true, unit: 'dB', onCommit: commit });
  onEdit(slider, edit);
  onEdit(out, edit);
  for (const t of [slider, out]) onReset(t, () => commit(def));
  row.append(el('span', null, label), slider, out);
  return { row, show };
}
const dbText = db => (db > -0.05 ? '0.0' : '−' + Math.abs(db).toFixed(1)) + ' dB';
const rows = [
  dbRow('峰值上限', {
    min: CEIL_MIN, max: () => CEIL_MAX, def: CEIL_DEF, get: ceiling, set: setCeiling,
    text: dbText,
  }),
  dbRow('削波起点', {
    min: CLIP_MIN, max: ceiling, def: CLIP_DEF, get: clipStart, set: setClipStart,
    text: db => dbText(db) + (db >= ceiling() ? '（硬削）' : ''),
  }),
];
const showAll = () => rows.forEach(r => r.show());
pop.append(
  el('div', 'settings-title', '输出'),
  ...rows.map(r => r.row),
  el('div', 'settings-hint', '所有页面的最后一级，输出峰值永不超过上限。削波起点以下信号完全不变，起点到上限之间平滑压向上限；起点等于上限时为硬削波。降低上限时，起点会随之降低。'),
);

// oversampling: read when the audio engine starts, so a change needs a reload
const osRow = el('div', 'settings-row');
const seg = el('div', 'settings-seg');
for (const f of OVERSAMPLE) {
  const b = el('button', null, f + '×');
  b.dataset.f = f;
  b.onclick = () => {
    setOversample(f);
    showOs();
  };
  seg.appendChild(b);
}
const reload = el('button', 'settings-reload', '刷新');
reload.title = '刷新页面，让新的超采样生效';
reload.onclick = () => location.reload();
osRow.append(el('span', null, '超采样'), seg, reload);
const osHint = el('div', 'settings-hint');
const kHz = r => +(r / 1000).toFixed(1) + ' kHz';
function showOs() {
  const f = oversample();
  for (const b of seg.children) b.classList.toggle('on', +b.dataset.f === f);
  const rate = engineRate();
  // pending: the running engine differs from the saved choice
  const pending = rate !== null && rate !== deviceRate * f;
  reload.hidden = !pending;
  osHint.textContent =
    (rate === null ? '' : `当前处理采样率 ${kHz(rate)}（声卡 ${kHz(deviceRate)}）。`) +
    (pending ? '刷新页面后生效。' : '') +
    '整条处理链以声卡采样率的倍数运行，最后由浏览器转换回声卡采样率：EQ 可以调到 30 kHz，高频滤波更接近模拟形状；CPU 占用随倍数增加。';
}
pop.append(el('div', 'settings-title sep', '处理'), osRow, osHint);
document.body.appendChild(pop);
showAll();
showOs();

gear.onclick = () => {
  pop.hidden = !pop.hidden;
  gear.classList.toggle('on', !pop.hidden);
  if (!pop.hidden) {
    showAll();
    showOs();
  }
};
addEventListener('pointerdown', e => {
  if (!pop.hidden && !pop.contains(e.target) && !gear.contains(e.target)) {
    pop.hidden = true;
    gear.classList.remove('on');
  }
}, true);
