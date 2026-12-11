// The corner widget on every page: dark/light switch, and a gear opening
// site-wide settings (output clip start, oversampling; see shared/audio.js). Each
// page's <head> applies the saved theme (or the system preference) before
// first paint.
import { el } from './dom.js';
import { iconButton } from './icons.js';
import { onEdit, onReset, promptNumber } from './controls.js';
import {
  CLIP_MIN, CLIP_DEF, clipStart, setClipStart, CEIL_DEF, ceiling, setCeiling, clipLinked, setClipLinked,
  GAIN_MIN, GAIN_MAX, GAIN_DEF, outGain, setOutGain,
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
// Both rows' sliders span the same dB range, so their positions compare.
const SLIDER_MIN = CLIP_MIN, SLIDER_MAX = 0;
function dbRow(label, { def, get, set, min = SLIDER_MIN, max = SLIDER_MAX }) {
  const row = el('label', 'settings-row');
  const slider = el('input');
  slider.type = 'range';
  slider.min = min;
  slider.max = max;
  slider.step = 0.1;
  const out = el('output', 'db-out');
  const show = () => {
    slider.value = get();
    out.textContent = dbText(get());
  };
  const commit = db => {
    set(Math.round(db * 10) / 10);
    showAll();
  };
  slider.addEventListener('input', () => commit(+slider.value));
  const edit = () => promptNumber(out, get(), { min, max, step: 0.1, cover: true, unit: 'dB', onCommit: commit });
  onEdit(slider, edit);
  onEdit(out, edit);
  for (const t of [slider, out]) onReset(t, () => commit(def));
  row.append(el('span', null, label), slider, out);
  return { row, show };
}
// A section title with an "i" button that shows or hides its explanation
// (hidden at first: the settings stay short).
function titled(text, hint, cls = '') {
  const t = el('div', 'settings-title' + (cls ? ' ' + cls : ''));
  const info = iconButton('info', '说明');
  info.classList.add('settings-info');
  hint.hidden = true;
  info.onclick = () => {
    hint.hidden = !hint.hidden;
    info.classList.toggle('on', !hint.hidden);
  };
  t.append(el('span', null, text), info);
  return t;
}
const dbText = db => (Math.abs(db) < 0.05 ? '0.0' : (db > 0 ? '+' : '−') + Math.abs(db).toFixed(1)) + ' dB';
const rows = [
  dbRow('峰值上限', { def: CEIL_DEF, get: ceiling, set: setCeiling }),
  dbRow('削波起点', { def: CLIP_DEF, get: clipStart, set: setClipStart }),
];
// link: the two move together (their difference fixed)
const link = iconButton('link', '联动：两者一起移动，保持差值');
link.classList.add('settings-link');
link.onclick = () => { setClipLinked(!clipLinked()); showAll(); };
const pair = el('div', 'settings-pair');
const pairRows = el('div', 'settings-pair-rows');
pairRows.append(...rows.map(r => r.row));
pair.append(link, pairRows);
const status = el('div', 'settings-status');
// the gain before the clip (its own range: it can boost)
const gainRow = dbRow('增益', { def: GAIN_DEF, get: outGain, set: setOutGain, min: GAIN_MIN, max: GAIN_MAX });
gainRow.row.title = '整体增益，在削波之前：调高会把信号推进削波（相当于简单的限幅、提高响度），调低则整体变小。所有页面共用。双击输入，Alt+单击恢复 0 dB';
function showAll() {
  rows.forEach(r => r.show());
  gainRow.show();
  link.classList.toggle('on', clipLinked());
  const c = ceiling(), st = clipStart();
  status.textContent = st >= c ? '硬削波（起点等于上限）' : `软削波：${dbText(st)} 起平滑压向 ${dbText(c)}`;
}
const outHint = el('div', 'settings-hint', '所有页面的最后一级：先经过增益，再削波，输出峰值永不超过上限（−12 dB 起）。削波起点以下信号完全不变，起点到上限之间平滑压向上限；起点等于上限时为硬削波。起点不会高于上限。');
pop.append(titled('输出', outHint), outHint, gainRow.row, pair, status);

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
const osStatus = el('div', 'settings-status');
const osHint = el('div', 'settings-hint', '整条处理链以声卡采样率的倍数运行，最后由浏览器转换回声卡采样率：EQ 可以调到 30 kHz，高频滤波更接近模拟形状；CPU 占用随倍数增加。');
const kHz = r => +(r / 1000).toFixed(1) + ' kHz';
function showOs() {
  const f = oversample();
  for (const b of seg.children) b.classList.toggle('on', +b.dataset.f === f);
  const rate = engineRate();
  // pending: the running engine differs from the saved choice
  const pending = rate !== null && rate !== deviceRate * f;
  reload.hidden = !pending;
  osStatus.textContent =
    (rate === null ? '' : `处理采样率 ${kHz(rate)}（声卡 ${kHz(deviceRate)}）`) + (pending ? '，刷新页面后生效' : '');
}
pop.append(titled('处理', osHint, 'sep'), osHint, osRow, osStatus);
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
