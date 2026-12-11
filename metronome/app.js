import { audio, setMasterGain, startTicker } from '../shared/audio.js';
import { CLICKS, playClick } from '../shared/clicks.js';
import { loadJSON, saveJSON } from '../shared/storage.js';
import { el, byIds } from '../shared/dom.js';
import { promptNumber, promptText, editFocus, onEdit, onReset, isFine, gainSlider } from '../shared/controls.js';

// ---------- state ----------
// A bar is a list of groups. A group spans `span` beats and splits them
// evenly into `n` notes; `vols[j]` (0..1) is the volume of note j and
// `acc[j]` marks it as an accent (the distinct high click).
const STORE = 'webtools.metronome.v1';
const LEGACY_STORE = 'metronome.v1'; // before the move to webtools
const MAX_N = 16;
const BPM_MIN = 10, BPM_MAX = 400, BPM_DEFAULT = 100;
const VOL_BAR = 1, VOL_BEAT = 0.7, VOL_SUB = 0.4;
const BAR_H = 120, BAR_H_MIN = 60, BAR_H_MAX = 480; // bar height in px

const defaultVols = (n, first) =>
  Array.from({ length: n }, (_, j) => (j === 0 ? (first ? VOL_BAR : VOL_BEAT) : VOL_SUB));
const defaultAcc = (n, first) => Array.from({ length: n }, (_, j) => first && j === 0);
const mkGroup = (span, n, first) => ({ span, n, vols: defaultVols(n, first), acc: defaultAcc(n, first) });

// Click pitch level of note j: accent, else beat start, else subdivision.
const kindOf = (g, j) => (g.acc[j] ? 'bar' : j === 0 ? 'beat' : 'sub');

// Practice options: a count-in bar, silent bars (play `play` bars, then
// `rest` silent ones, repeating), and a speed ramp (every `every` bars,
// `step` BPM more, up to `target`).
// Tap tempo: how many of the latest taps the tempo is fitted to (settable).
const TAP_WINDOW = 20, TAP_WIN_MIN = 4, TAP_WIN_MAX = 64;

const defaultPractice = () => ({
  countIn: false,
  mute: { on: false, play: 2, rest: 2 },
  ramp: { on: false, every: 4, step: 5, target: 160 },
});

function defaultState() {
  return {
    bpm: BPM_DEFAULT, master: 1, sound: 'woodblock', barH: BAR_H,
    groups: [0, 1, 2, 3].map(i => mkGroup(1, 1, i === 0)),
    practice: defaultPractice(), mine: [], tapWindow: TAP_WINDOW,
  };
}

function validState(s) {
  return Array.isArray(s.groups) && s.groups.length > 0 && s.groups.every(
    g => g.span >= 1 && g.n >= 1 && Array.isArray(g.vols) && g.vols.length === g.n);
}

function load() {
  const s = loadJSON(STORE, validState, LEGACY_STORE);
  if (!s) return null;
  // States saved before sounds existed used a quieter master level.
  if (!CLICKS[s.sound]) Object.assign(s, { sound: 'woodblock', master: 1 });
  if (!(s.barH >= BAR_H_MIN && s.barH <= BAR_H_MAX)) s.barH = BAR_H;
  if (!(s.tapWindow >= TAP_WIN_MIN && s.tapWindow <= TAP_WIN_MAX)) s.tapWindow = TAP_WINDOW;
  const d = defaultPractice(), p = s.practice || {};
  s.practice = {
    countIn: !!p.countIn,
    mute: { ...d.mute, ...p.mute },
    ramp: { ...d.ramp, ...p.ramp },
  };
  s.mine = Array.isArray(s.mine) ? s.mine.filter(m => m && m.name && validState(m)) : [];
  // States saved before accents were editable: the bar's first note only.
  s.groups.forEach((g, gi) => {
    if (!Array.isArray(g.acc) || g.acc.length !== g.n) g.acc = defaultAcc(g.n, gi === 0);
  });
  return s;
}

let state = load() || defaultState();
const save = () => saveJSON(STORE, state);
const totalBeats = () => state.groups.reduce((a, g) => a + g.span, 0);

// ---------- pattern editing ----------
function setBeats(k) {
  k = Math.max(1, Math.min(32, k));
  const gs = state.groups;
  while (totalBeats() > k) gs.pop();
  while (totalBeats() < k) {
    const last = gs[gs.length - 1];
    const n = last && last.span === 1 ? last.n : 1;
    gs.push(mkGroup(1, n, gs.length === 0));
  }
  changed(true);
}

function setN(gi, n) {
  const g = state.groups[gi];
  // Note positions all move, so keep only the first note's volume.
  g.vols = Array.from({ length: n }, (_, j) => (j === 0 ? g.vols[0] : VOL_SUB));
  g.acc = Array.from({ length: n }, (_, j) => j === 0 && g.acc[0]);
  g.n = n;
  changed(true);
}

function merge(gi) {
  const a = state.groups[gi], b = state.groups[gi + 1];
  if (!b) return;
  const n = Math.min(MAX_N, a.n + b.n);
  state.groups.splice(gi, 2, {
    span: a.span + b.span, n,
    vols: a.vols.concat(b.vols).slice(0, n),
    acc: a.acc.concat(b.acc).slice(0, n),
  });
  changed(true);
}

function split(gi) {
  const g = state.groups[gi];
  const n = Math.max(1, Math.round(g.n / g.span));
  const parts = Array.from({ length: g.span }, (_, i) => mkGroup(1, n, gi === 0 && i === 0));
  parts[0].vols[0] = g.vols[0];
  parts[0].acc[0] = g.acc[0];
  state.groups.splice(gi, 1, ...parts);
  changed(true);
}

function setAll(n) {
  const k = totalBeats();
  state.groups = Array.from({ length: k }, (_, i) => mkGroup(1, n, i === 0));
  changed(true);
}

function setBpm(v) {
  if (!Number.isFinite(v)) return;
  state.bpm = Math.round(Math.max(BPM_MIN, Math.min(BPM_MAX, v)) * 10) / 10;
  ui.bpm.value = state.bpm;
  ui.bpmSlider.value = state.bpm;
  save();
}

// ---------- playback ----------
let ctx = null, stopTicker = null;
let playing = false;
let seq = null;      // flattened notes of one bar
let idx = 0;         // index of the next note to schedule
let nextTime = 0;    // audio time of that note
const visQ = [];     // scheduled notes waiting to be shown
let countLeft = 0;   // count-in clicks still to schedule
let barNo = 0;       // bars scheduled since the start (after the count-in)
let startBpm = 0;    // tempo at the start (the speed ramp returns to it)
let rampBar = -1;    // bar where the ramp last stepped
const LOOKAHEAD = 0.12;

function flatten() {
  const notes = [];
  let pos = 0;
  state.groups.forEach((g, gi) => {
    for (let j = 0; j < g.n; j++) {
      notes.push({ pos: pos + (g.span * j) / g.n, gi, j });
    }
    pos += g.span;
  });
  return { notes, len: pos };
}

const click = (t, kind, vol) => playClick(state.sound, t, kind, vol);

// Whether bar b (from 0, after the count-in) is a silent one.
function silentBar(b) {
  const m = state.practice.mute;
  return m.on && b % (m.play + m.rest) >= m.play;
}

function tick() {
  if (!playing) return;
  while (nextTime < ctx.currentTime + LOOKAHEAD) {
    if (countLeft > 0) {
      const spb = 60 / state.bpm;
      // count-in: one click per beat, the first one high
      const k = totalBeats() - countLeft;
      click(nextTime, k === 0 ? 'bar' : 'beat', 0.8);
      visQ.push({ t: nextTime, count: totalBeats() - k });
      nextTime += spb;
      countLeft--;
      continue;
    }
    if (idx === 0 && barNo > 0) {
      // a new bar: the speed ramp steps every `every` bars
      const r = state.practice.ramp;
      if (r.on && barNo % r.every === 0 && rampBar !== barNo && state.bpm !== r.target) {
        rampBar = barNo;
        const up = r.target > state.bpm;
        setBpm(up ? Math.min(r.target, state.bpm + r.step) : Math.max(r.target, state.bpm - r.step));
      }
    }
    const spb = 60 / state.bpm;
    const nt = seq.notes[idx];
    const g = state.groups[nt.gi];
    const silent = silentBar(barNo);
    if (!silent) click(nextTime, kindOf(g, nt.j), g.vols[nt.j]);
    visQ.push({ t: nextTime, gi: nt.gi, j: nt.j, silent, bar: barNo });
    const nextPos = idx + 1 < seq.notes.length ? seq.notes[idx + 1].pos : seq.len;
    nextTime += (nextPos - nt.pos) * spb;
    idx = (idx + 1) % seq.notes.length;
    if (idx === 0) barNo++;
  }
}

// The pattern changed while playing: continue from the same spot in the bar.
function resync() {
  if (!playing) return;
  const curPos = seq.notes[idx].pos;
  seq = flatten();
  const spb = 60 / state.bpm;
  const k = seq.notes.findIndex(n => n.pos >= curPos - 1e-9);
  if (k < 0) {
    nextTime += (seq.len - curPos) * spb;
    idx = 0;
  } else {
    nextTime += (seq.notes[k].pos - curPos) * spb;
    idx = k;
  }
  nextTime = Math.max(nextTime, ctx.currentTime + 0.01);
  visQ.length = 0;
}

function ensureAudio() {
  ctx = audio();
  setMasterGain(state.master);
}

function start() {
  ensureAudio();
  seq = flatten();
  idx = 0;
  nextTime = ctx.currentTime + 0.08;
  visQ.length = 0;
  countLeft = state.practice.countIn ? totalBeats() : 0;
  barNo = 0;
  rampBar = -1;
  startBpm = state.bpm;
  playing = true;
  if (stopTicker) stopTicker();
  stopTicker = startTicker(tick);
  tick();
  requestAnimationFrame(draw);
  ui.play.textContent = '停止';
  ui.play.classList.add('on');
  ui.status.textContent = '播放中';
  ui.status.classList.add('on');
}

function stop() {
  // a speed ramp starts over from the starting tempo next time
  if (playing && state.practice.ramp.on && startBpm) setBpm(startBpm);
  playing = false;
  if (stopTicker) stopTicker();
  stopTicker = null;
  visQ.length = 0;
  highlight(null);
  ui.pattern.classList.remove('silent');
  ui.play.textContent = '开始';
  ui.play.classList.remove('on');
  ui.status.textContent = '就绪';
  ui.status.classList.remove('on');
}

// ---------- visuals ----------
let barEls = [];   // barEls[gi][j] -> .bar element
let cardEls = [];
let lit = null;

function highlight(cur) {
  if (lit) {
    lit.bar.classList.remove('hit');
    lit.card.classList.remove('now');
  }
  lit = null;
  if (!cur) return;
  const bar = barEls[cur.gi] && barEls[cur.gi][cur.j];
  if (!bar) return;
  lit = { bar, card: cardEls[cur.gi] };
  bar.classList.add('hit');
  lit.card.classList.add('now');
}

function draw() {
  if (!playing) return;
  const now = ctx.currentTime - (ctx.outputLatency || 0);
  let cur = null;
  while (visQ.length && visQ[0].t <= now) cur = visQ.shift();
  if (cur) {
    highlight(cur.count ? null : cur);
    ui.pattern.classList.toggle('silent', !!cur.silent);
    ui.status.textContent = cur.count ? `预备 ${cur.count}` : cur.silent ? '静音小节' : '播放中';
  }
  requestAnimationFrame(draw);
}

// ---------- rendering ----------
const ui = byIds(['bpm', 'bpmSlider', 'play', 'tap', 'tapWin', 'status', 'beats', 'beatsDec', 'beatsInc',
  'preset', 'saveMine', 'delMine', 'allSub', 'sound', 'master', 'masterDb', 'pattern', 'resize',
  'countIn', 'muteOn', 'mutePlay', 'muteRest', 'rampOn', 'rampEvery', 'rampStep', 'rampTarget']);

const masterCtl = gainSlider(ui.master, ui.masterDb, g => {
  state.master = g;
  setMasterGain(g);
  save();
});

function nSelect(value) {
  const s = el('select');
  for (let n = 1; n <= MAX_N; n++) {
    const o = el('option', null, '÷' + n);
    o.value = n;
    s.appendChild(o);
  }
  s.value = value;
  return s;
}

// Level of a note relative to full volume: playClick() plays vol^1.5, so
// 30 * log10(vol) dB.
function volDb(v) {
  if (v <= 0) return '−∞';
  const db = 30 * Math.log10(v);
  return Math.abs(db) < 0.05 ? '0' : '−' + Math.abs(db).toFixed(1);
}

// Show a note's volume: bar height, the dB label under it, the tooltip.
function paintBar(bar, v) {
  bar.firstChild.style.height = v * 100 + '%';
  bar.classList.toggle('mute', v === 0);
  bar.title = `${Math.round(v * 100)}% · ${volDb(v)} dB`;
  if (bar.dbLabel) bar.dbLabel.textContent = volDb(v);
}

function render() {
  const beats = totalBeats();
  ui.beats.value = beats;
  ui.bpm.value = state.bpm;
  ui.bpmSlider.value = state.bpm;
  masterCtl.set(state.master);
  ui.pattern.style.setProperty('--bar-h', state.barH + 'px');

  const maxSpan = Math.max(...state.groups.map(g => g.span));
  const fit = Math.max(1, Math.floor(ui.pattern.clientWidth / 110));
  // as many columns as fit, then balanced over the rows (4 beats in 3
  // columns would leave one alone: 2 + 2 instead)
  const rows = Math.ceil(beats / Math.max(maxSpan, fit));
  const cols = Math.min(beats, Math.max(maxSpan, Math.ceil(beats / rows)));
  ui.pattern.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
  ui.pattern.replaceChildren();
  barEls = [];
  cardEls = [];

  let beat = 1;
  state.groups.forEach((g, gi) => {
    const card = el('div', 'card');
    card.style.gridColumn = `span ${g.span}`;

    const head = el('div', 'card-head');
    head.appendChild(el('span', 'lbl', g.span > 1 ? `${beat}–${beat + g.span - 1}` : `${beat}`));
    const sel = nSelect(g.n);
    sel.title = '均分成几个音';
    sel.onchange = () => setN(gi, +sel.value);
    head.appendChild(sel);
    if (gi < state.groups.length - 1) {
      const b = el('button', null, '⇥');
      b.title = '与下一拍合并';
      b.onclick = () => merge(gi);
      head.appendChild(b);
    }
    if (g.span > 1) {
      const b = el('button', null, '✂');
      b.title = '拆分成单拍';
      b.onclick = () => split(gi);
      head.appendChild(b);
    }
    card.appendChild(head);

    // Accent dots: click to toggle the distinct accent click on that note.
    const dots = el('div', 'dots');
    for (let j = 0; j < g.n; j++) {
      const d = el('button', 'dot' + (g.acc[j] ? ' on' : ''));
      d.title = g.acc[j] ? '取消强拍' : '设为强拍';
      d.onclick = () => toggleAccent(gi, j);
      dots.appendChild(d);
    }
    card.appendChild(dots);

    const bars = el('div', 'bars');
    const dbs = el('div', 'dbs'); // dB label under each bar
    const els = [];
    for (let j = 0; j < g.n; j++) {
      const bar = el('div', 'bar k-' + kindOf(g, j));
      bar.appendChild(el('div', 'fill'));
      bar.dbLabel = dbs.appendChild(el('span'));
      paintBar(bar, g.vols[j]);
      bars.appendChild(bar);
      els.push(bar);
    }
    attachDrag(bars, gi, els);
    card.append(bars, dbs);

    ui.pattern.appendChild(card);
    // Too narrow for labels (e.g. 16 notes in one beat): tooltips only.
    const per = bars.clientWidth / g.n;
    dbs.classList.toggle('narrow', per < 30);
    dbs.classList.toggle('compact', per < 56);
    barEls.push(els);
    cardEls.push(card);
    beat += g.span;
  });
}

function toggleAccent(gi, j) {
  const g = state.groups[gi];
  g.acc[j] = !g.acc[j];
  save();
  render();
}

// Bars follow the shared conventions (DESIGN.md): drag a bar up or down to
// change its volume relative to where it was (steps of 10%; Shift for 1%
// steps at a tenth of the speed), double-click (or
// right-click) to type a value, Alt+click to reset it to its default.
function attachDrag(bars, gi, els) {
  const noteAt = e => {
    const r = bars.getBoundingClientRect();
    const n = state.groups[gi].n;
    return Math.max(0, Math.min(n - 1, Math.floor(((e.clientX - r.left) / r.width) * n)));
  };
  let drag = null; // { j, raw (unrounded volume), y (last pointer y) }
  bars.addEventListener('pointerdown', e => {
    if (e.button !== 0 || e.altKey) return;
    const j = noteAt(e);
    drag = { j, raw: state.groups[gi].vols[j], y: e.clientY, moved: false };
    bars.setPointerCapture(e.pointerId);
  });
  bars.addEventListener('pointermove', e => {
    if (!drag) return;
    const g = state.groups[gi], bar = els[drag.j];
    const fine = isFine(e);
    // Incremental, so pressing or releasing the modifier mid-drag never jumps.
    drag.raw = Math.max(0, Math.min(1, drag.raw + ((drag.y - e.clientY) / bars.clientHeight) * (fine ? 0.1 : 1)));
    drag.y = e.clientY;
    const steps = fine ? 100 : 10;
    const v = Math.round(drag.raw * steps) / steps;
    if (!drag.moved) {
      drag.moved = true;
      bar.classList.add('dragging');
    }
    if (v !== g.vols[drag.j]) {
      g.vols[drag.j] = v;
      paintBar(bar, v);
    }
    bar.dataset.v = Math.round(v * 100);
  });
  const end = () => {
    if (!drag) return;
    els[drag.j].classList.remove('dragging');
    if (drag.moved) save();
    drag = null;
  };
  bars.addEventListener('pointerup', end);
  bars.addEventListener('pointercancel', end);
  onEdit(bars, e => {
    const j = noteAt(e);
    editVolume(gi, j, els[j]);
  });
  onReset(bars, e => {
    const g = state.groups[gi], j = noteAt(e);
    g.vols[j] = g.acc[j] ? VOL_BAR : j === 0 ? VOL_BEAT : VOL_SUB;
    paintBar(els[j], g.vols[j]);
    save();
  });
}

// Typed volume: a percentage (0..100), or dB when negative or written
// with "dB" ("-6", "−4.5 dB", "0dB"; "-inf" or "−∞" is silence), on the
// same 30 * log10(vol) scale as the labels. NaN if neither.
function parseVolume(text) {
  const t = String(text).trim().replace(/[−–]/g, '-').replace(/\s+/g, '').toLowerCase();
  if (/^-(inf|∞)(db)?$/.test(t)) return 0;
  const m = t.match(/^(-?\d*\.?\d+)(db|%)?$/);
  if (!m) return NaN;
  const n = +m[1];
  if (m[2] === 'db' || (m[1][0] === '-' && m[2] !== '%')) return Math.min(1, Math.pow(10, n / 30));
  return Math.max(0, Math.min(100, n)) / 100;
}

// Type an exact volume (% or dB, see parseVolume) in a small box over the bar.
function editVolume(gi, j, bar) {
  const g = state.groups[gi];
  promptNumber(bar, Math.round(g.vols[j] * 100), {
    min: 0, max: 100, step: 1, parse: parseVolume,
    onCommit: v => {
      g.vols[j] = Math.max(0, Math.min(1, v));
      paintBar(bar, g.vols[j]);
      save();
    },
  });
}

function changed(structural) {
  save();
  if (structural) {
    resync();
    render();
  }
}

// ---------- wiring ----------
for (let n = 1; n <= MAX_N; n++) {
  const o = el('option', null, '÷' + n);
  o.value = n;
  ui.allSub.appendChild(o);
}
ui.allSub.onchange = () => {
  if (ui.allSub.value) setAll(+ui.allSub.value);
  ui.allSub.value = '';
};

ui.bpm.onchange = () => setBpm(parseFloat(ui.bpm.value));
ui.bpmSlider.min = BPM_MIN; // one source for the range of input and slider
ui.bpmSlider.max = BPM_MAX;
ui.bpmSlider.oninput = () => setBpm(+ui.bpmSlider.value);
document.querySelectorAll('.step').forEach(b => {
  b.onclick = () => setBpm(state.bpm + +b.dataset.d);
});
ui.beatsDec.onclick = () => setBeats(totalBeats() - 1);
ui.beatsInc.onclick = () => setBeats(totalBeats() + 1);
// Tempo: editing the slider (double-click / right-click) focuses the tempo
// box, as does right-clicking the box; Alt+click on either resets it.
editFocus(ui.bpmSlider, ui.bpm);
ui.bpm.addEventListener('contextmenu', e => {
  e.preventDefault();
  ui.bpm.focus();
  ui.bpm.select();
});
for (const t of [ui.bpm, ui.bpmSlider]) onReset(t, () => setBpm(BPM_DEFAULT));

for (const [key, s] of Object.entries(CLICKS)) {
  const o = el('option', null, s.name);
  o.value = key;
  ui.sound.appendChild(o);
}
ui.sound.value = state.sound;
ui.sound.onchange = () => {
  state.sound = ui.sound.value;
  save();
  ensureAudio(); // preview the new sound
  click(ctx.currentTime + 0.02, 'bar', 1);
};
ui.play.onclick = () => (playing ? stop() : start());

// ---------- tap tempo ----------
// The tempo is the least-squares slope of the last taps' times (up to
// state.tapWindow, set beside the button), which weighs every tap alike
// instead of trusting the first and last; a longer window evens out a shaky
// hand. A pause of 2 s starts over. Times come from the input events.
const TAP_GAP = 2000;
let taps = [], tapTimer = null;
function tap(t) {
  if (taps.length && t - taps[taps.length - 1] > TAP_GAP) taps = [];
  taps.push(t);
  while (taps.length > state.tapWindow) taps.shift();
  const n = taps.length;
  if (n >= 2) {
    const mx = (n - 1) / 2, my = taps.reduce((a, b) => a + b, 0) / n;
    let num = 0, den = 0;
    taps.forEach((y, i) => { num += (i - mx) * (y - my); den += (i - mx) * (i - mx); });
    setBpm(60000 / (num / den));
  }
  ui.tap.textContent = n >= 2 ? `敲击 ×${n}` : '再敲…';
  ui.tap.classList.add('on');
  clearTimeout(tapTimer);
  tapTimer = setTimeout(() => {
    taps = [];
    ui.tap.textContent = '敲击测速';
    ui.tap.classList.remove('on');
  }, TAP_GAP);
}
ui.tapWin.value = state.tapWindow;
ui.tapWin.onchange = () => {
  const v = Math.round(+ui.tapWin.value);
  state.tapWindow = v >= TAP_WIN_MIN ? Math.min(TAP_WIN_MAX, v) : v ? TAP_WIN_MIN : TAP_WINDOW;
  ui.tapWin.value = state.tapWindow;
  save();
};
ui.tap.addEventListener('pointerdown', e => {
  if (e.button === 0) tap(e.timeStamp);
});

// ---------- presets ----------
// Common patterns; they replace the bar and keep the tempo.
const pat = (beats, n, vols, acc = [0]) => Array.from({ length: beats }, (_, i) => ({
  span: 1, n,
  vols: vols(i),
  acc: Array.from({ length: n }, (_, j) => j === 0 && acc.includes(i)),
}));
const first = (i, rest = VOL_SUB) => j => (j === 0 ? (i === 0 ? VOL_BAR : VOL_BEAT) : rest);
const PRESETS = [
  ['4/4', '', () => pat(4, 1, i => [first(i)(0)])],
  ['3/4', '', () => pat(3, 1, i => [first(i)(0)])],
  ['2/4', '', () => pat(2, 1, i => [first(i)(0)])],
  ['5/4', '', () => pat(5, 1, i => [first(i)(0)])],
  ['6/8', '两拍，每拍三个八分音符', () => pat(2, 3, i => [0, 1, 2].map(first(i)))],
  ['7/8（2+2+3）', '每拍一个八分音符，分组 2+2+3', () => pat(7, 1, i => [i === 0 ? VOL_BAR : [2, 4].includes(i) ? VOL_BEAT : VOL_SUB])],
  ['八分', '每拍两个音', () => pat(4, 2, i => [0, 1].map(first(i)))],
  ['十六分', '每拍四个音', () => pat(4, 4, i => [0, 1, 2, 3].map(first(i)))],
  ['三连音', '每拍三个音（八分三连音）', () => pat(4, 3, i => [0, 1, 2].map(first(i)))],
  ['Shuffle', '每拍三连音，只响第 1、3 个', () => pat(4, 3, i => [0, 1, 2].map(j => (j === 1 ? 0 : first(i)(j))))],
  ['四分三连音', '两拍均分成三个音', () => [0, 1].map(i => ({
    span: 2, n: 3, vols: [0, 1, 2].map(first(i)), acc: [i === 0, false, false],
  }))],
];
// My presets (state.mine): a bar with its tempo and sound, by name. The
// menu keeps showing one of them after it is chosen, so it can be deleted.
const copy = x => JSON.parse(JSON.stringify(x));
function fillPresets(shown = '') {
  ui.preset.replaceChildren(el('option', null, '—'));
  ui.preset.firstChild.value = '';
  PRESETS.forEach(([name, title], k) => {
    const o = el('option', null, name);
    if (title) o.title = title;
    o.value = 'b' + k;
    ui.preset.appendChild(o);
  });
  if (state.mine.length) {
    const og = el('optgroup');
    og.label = '我的预设';
    state.mine.forEach((m, k) => {
      const o = el('option', null, m.name);
      o.title = `${m.bpm} BPM`;
      o.value = 'u' + k;
      og.appendChild(o);
    });
    ui.preset.appendChild(og);
  }
  ui.preset.value = shown;
  ui.delMine.hidden = !shown.startsWith('u');
}
ui.preset.onchange = () => {
  const v = ui.preset.value, k = +v.slice(1);
  if (v[0] === 'b') {
    state.groups = PRESETS[k][2]();
    changed(true);
    fillPresets();
  } else if (v[0] === 'u') {
    const m = state.mine[k];
    state.groups = copy(m.groups);
    if (CLICKS[m.sound]) state.sound = ui.sound.value = m.sound;
    setBpm(m.bpm);
    changed(true);
    fillPresets(v);
  }
};
ui.saveMine.onclick = () => promptText(ui.saveMine, '', {
  placeholder: '预设名称',
  onCommit: name => {
    const m = { name, bpm: state.bpm, sound: state.sound, groups: copy(state.groups) };
    const k = state.mine.findIndex(x => x.name === name); // same name: replace
    if (k >= 0) state.mine[k] = m; else state.mine.push(m);
    save();
    fillPresets('u' + (k >= 0 ? k : state.mine.length - 1));
  },
});
ui.delMine.onclick = () => {
  const k = +ui.preset.value.slice(1);
  if (!ui.preset.value.startsWith('u') || !state.mine[k]) return;
  state.mine.splice(k, 1);
  save();
  fillPresets();
};
fillPresets();

// ---------- practice ----------
const pr = state.practice;
const num = (input, obj, key, min, max, unit = 1) => {
  input.value = obj[key];
  input.onchange = () => {
    const v = parseFloat(input.value);
    if (Number.isFinite(v)) obj[key] = Math.round(Math.max(min, Math.min(max, v)) / unit) * unit;
    input.value = obj[key];
    save();
  };
};
const box = (input, obj, key) => {
  input.checked = obj[key];
  input.onchange = () => { obj[key] = input.checked; save(); };
};
box(ui.countIn, pr, 'countIn');
box(ui.muteOn, pr.mute, 'on');
num(ui.mutePlay, pr.mute, 'play', 1, 16);
num(ui.muteRest, pr.mute, 'rest', 1, 16);
box(ui.rampOn, pr.ramp, 'on');
num(ui.rampEvery, pr.ramp, 'every', 1, 64);
num(ui.rampStep, pr.ramp, 'step', 0.1, 50, 0.1);
num(ui.rampTarget, pr.ramp, 'target', BPM_MIN, BPM_MAX, 0.1);

document.addEventListener('keydown', e => {
  const t = e.target.tagName;
  if (t === 'SELECT' || (t === 'INPUT' && e.target.type !== 'range')) return;
  if (t === 'INPUT' && e.code !== 'Space') return; // let sliders use their arrow keys
  const plain = !e.ctrlKey && !e.metaKey && !e.altKey;
  if (plain && (e.code === 'KeyT' || (e.code === 'Space' && taps.length))) {
    // T taps; Space too while a tapping run is going (it otherwise starts
    // and stops)
    e.preventDefault();
    if (t === 'BUTTON') e.target.blur();
    if (!e.repeat) tap(e.timeStamp);
  } else if (e.code === 'Space') {
    e.preventDefault();
    if (t === 'BUTTON') e.target.blur();
    playing ? stop() : start();
  } else if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.code)) {
    // Up/Right raise the tempo (like the slider), Down/Left lower it.
    e.preventDefault();
    const up = e.code === 'ArrowUp' || e.code === 'ArrowRight';
    const d = (up ? 1 : -1) * (e.shiftKey ? 10 : 1);
    setBpm(state.bpm + d);
  }
});

// Drag the handle under the pattern to resize all bars; double-click (or
// right-click) to type a height, Alt+click to reset it.
const setBarH = h => {
  state.barH = Math.round(Math.max(BAR_H_MIN, Math.min(BAR_H_MAX, h)));
  ui.pattern.style.setProperty('--bar-h', state.barH + 'px');
};
ui.resize.addEventListener('pointerdown', e => {
  if (e.button !== 0 || e.altKey) return;
  ui.resize.setPointerCapture(e.pointerId);
  const y0 = e.clientY, h0 = state.barH;
  const move = ev => setBarH(h0 + ev.clientY - y0);
  const up = () => {
    ui.resize.removeEventListener('pointermove', move);
    save();
  };
  ui.resize.addEventListener('pointermove', move);
  ui.resize.addEventListener('pointerup', up, { once: true });
  ui.resize.addEventListener('pointercancel', up, { once: true });
});
onEdit(ui.resize, () => promptNumber(ui.resize, state.barH, {
  min: BAR_H_MIN, max: BAR_H_MAX, step: 1,
  onCommit: h => { setBarH(h); save(); },
}));
onReset(ui.resize, () => { setBarH(BAR_H); save(); });

let resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(render, 100);
});

render();
