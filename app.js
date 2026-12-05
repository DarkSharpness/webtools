'use strict';

// ---------- state ----------
// A bar is a list of groups. A group spans `span` beats and splits them
// evenly into `n` notes; `vols[j]` (0..1) is the volume of note j.
const STORE = 'metronome.v1';
const MAX_N = 16;
const BPM_MIN = 10, BPM_MAX = 400;
const VOL_BAR = 1, VOL_BEAT = 0.7, VOL_SUB = 0.4;

const defaultVols = (n, first) =>
  Array.from({ length: n }, (_, j) => (j === 0 ? (first ? VOL_BAR : VOL_BEAT) : VOL_SUB));
const mkGroup = (span, n, first) => ({ span, n, vols: defaultVols(n, first) });

function defaultState() {
  return { bpm: 100, master: 1, sound: 'woodblock', groups: [0, 1, 2, 3].map(i => mkGroup(1, 1, i === 0)) };
}

function load() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE));
    if (s && Array.isArray(s.groups) && s.groups.length && s.groups.every(
      g => g.span >= 1 && g.n >= 1 && Array.isArray(g.vols) && g.vols.length === g.n)) {
      // States saved before sounds existed used a quieter master level.
      if (!SOUNDS[s.sound]) Object.assign(s, { sound: 'woodblock', master: 1 });
      return s;
    }
  } catch (_) { /* ignore */ }
  return null;
}

let state = load() || defaultState();
const save = () => localStorage.setItem(STORE, JSON.stringify(state));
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
  g.n = n;
  changed(true);
}

function merge(gi) {
  const a = state.groups[gi], b = state.groups[gi + 1];
  if (!b) return;
  const n = Math.min(MAX_N, a.n + b.n);
  state.groups.splice(gi, 2, { span: a.span + b.span, n, vols: a.vols.concat(b.vols).slice(0, n) });
  changed(true);
}

function split(gi) {
  const g = state.groups[gi];
  const n = Math.max(1, Math.round(g.n / g.span));
  const parts = Array.from({ length: g.span }, (_, i) => mkGroup(1, n, gi === 0 && i === 0));
  parts[0].vols[0] = g.vols[0];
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

// ---------- audio ----------
let ctx = null, bus = null, worker = null;
let playing = false;
let seq = null;      // flattened notes of one bar
let idx = 0;         // index of the next note to schedule
let nextTime = 0;    // audio time of that note
const visQ = [];     // scheduled notes waiting to be shown
const LOOKAHEAD = 0.12;

function flatten() {
  const notes = [];
  let pos = 0;
  state.groups.forEach((g, gi) => {
    for (let j = 0; j < g.n; j++) {
      notes.push({ pos: pos + (g.span * j) / g.n, gi, j, kind: j > 0 ? 'sub' : gi === 0 ? 'bar' : 'beat' });
    }
    pos += g.span;
  });
  return { notes, len: pos };
}

// ---------- sounds ----------
// Every sound is synthesized. play(t, f, g): f is the pitch for this note
// kind (base * RATIO[kind]), g the peak gain. `gain` evens out loudness
// across sounds: each peaks near 0.8 at full volume (beep lower; it is long).
const RATIO = { bar: 1.6, beat: 1.3, sub: 1 };
let noiseBuf = null;

function env(t, peak, decay, hold = 0) {
  const e = ctx.createGain();
  e.gain.setValueAtTime(0, t);
  e.gain.linearRampToValueAtTime(peak, t + 0.001);
  if (hold) e.gain.setValueAtTime(peak, t + hold);
  e.gain.exponentialRampToValueAtTime(0.0001, t + hold + decay);
  e.connect(bus);
  return e;
}

function osc(t, type, f, dest, dur) {
  const o = ctx.createOscillator();
  o.type = type;
  o.frequency.value = f;
  o.connect(dest);
  o.start(t);
  o.stop(t + dur + 0.02);
  return o;
}

function filter(type, f, q, dest) {
  const b = ctx.createBiquadFilter();
  b.type = type;
  b.frequency.value = f;
  b.Q.value = q;
  b.connect(dest);
  return b;
}

function noise(t, dest, dur) {
  const n = ctx.createBufferSource();
  n.buffer = noiseBuf;
  n.connect(dest);
  n.start(t);
  n.stop(t + dur + 0.02);
}

const SOUNDS = {
  woodblock: {
    name: '木鱼', gain: 0.64, base: 820,
    play(t, f, g) {
      const o = osc(t, 'sine', f, env(t, g, 0.1), 0.1);
      o.frequency.setValueAtTime(f * 1.12, t);
      o.frequency.exponentialRampToValueAtTime(f, t + 0.012);
      osc(t, 'sine', f * 2.72, env(t, g * 0.3, 0.035), 0.035);
      noise(t, filter('bandpass', f * 3, 1.5, env(t, g * 0.9, 0.012)), 0.012);
    },
  },
  click: {
    name: '机械咔哒', gain: 0.75, base: 1600,
    play(t, f, g) {
      noise(t, filter('bandpass', f * 2, 1.2, env(t, g * 1.8, 0.02)), 0.02);
      osc(t, 'triangle', f, env(t, g * 0.6, 0.025), 0.025);
    },
  },
  beep: {
    name: '电子音', gain: 1, base: 880,
    play(t, f, g) {
      osc(t, 'square', f, filter('lowpass', f * 3, 0.7, env(t, g * 0.45, 0.03, 0.05)), 0.08);
    },
  },
  cowbell: {
    name: '牛铃', gain: 0.7, base: 560,
    play(t, f, g) {
      const bp = filter('bandpass', f * 1.9, 2, env(t, g * 0.9, 0.22));
      osc(t, 'square', f, bp, 0.22);
      osc(t, 'square', f * 1.48, bp, 0.22);
    },
  },
  hihat: {
    name: '踩镲', gain: 0.65, base: 6500,
    play(t, f, g) {
      noise(t, filter('highpass', f, 1, env(t, g * 1.2, 0.05)), 0.05);
    },
  },
  sine: {
    name: '纯音', gain: 0.82, base: 990,
    play(t, f, g) {
      osc(t, 'sine', f, env(t, g, 0.06), 0.06);
    },
  },
};

function click(t, kind, vol) {
  const g = Math.pow(vol, 1.5); // closer to perceived loudness than linear
  if (g <= 0) return;
  const s = SOUNDS[state.sound];
  s.play(t, s.base * RATIO[kind], g * s.gain);
}

function tick() {
  if (!playing) return;
  const spb = 60 / state.bpm;
  while (nextTime < ctx.currentTime + LOOKAHEAD) {
    const nt = seq.notes[idx];
    click(nextTime, nt.kind, state.groups[nt.gi].vols[nt.j]);
    visQ.push({ t: nextTime, gi: nt.gi, j: nt.j });
    const nextPos = idx + 1 < seq.notes.length ? seq.notes[idx + 1].pos : seq.len;
    nextTime += (nextPos - nt.pos) * spb;
    idx = (idx + 1) % seq.notes.length;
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
  if (!ctx) {
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    // master gain -> soft clipper: linear below 0.8, rounds off above,
    // so a high master level never hard-clips.
    const clip = ctx.createWaveShaper();
    const curve = new Float32Array(1025);
    for (let i = 0; i < curve.length; i++) {
      const x = (i / 512 - 1) * 2, ax = Math.abs(x);
      curve[i] = Math.sign(x) * (ax <= 0.8 ? ax : 0.8 + 0.2 * Math.tanh((ax - 0.8) / 0.2));
    }
    clip.curve = curve;
    clip.connect(ctx.destination);
    bus = ctx.createGain();
    bus.gain.value = state.master;
    bus.connect(clip);
    noiseBuf = ctx.createBuffer(1, ctx.sampleRate / 2, ctx.sampleRate);
    const d = noiseBuf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    // Worker timers are not throttled in background tabs.
    const src = 'let h;onmessage=e=>{clearInterval(h);if(e.data)h=setInterval(()=>postMessage(0),25)}';
    worker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
    worker.onmessage = tick;
  }
  ctx.resume();
}

function start() {
  ensureAudio();
  seq = flatten();
  idx = 0;
  nextTime = ctx.currentTime + 0.08;
  visQ.length = 0;
  playing = true;
  worker.postMessage(1);
  tick();
  requestAnimationFrame(draw);
  ui.play.textContent = '停止';
  ui.play.classList.add('on');
  ui.status.textContent = '播放中';
  ui.status.classList.add('on');
}

function stop() {
  playing = false;
  if (worker) worker.postMessage(0);
  visQ.length = 0;
  highlight(null);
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
  if (cur) highlight(cur);
  requestAnimationFrame(draw);
}

// ---------- rendering ----------
const ui = {};
for (const id of ['bpm', 'bpmSlider', 'play', 'status', 'beats', 'beatsDec', 'beatsInc', 'allSub', 'sound', 'master', 'pattern']) {
  ui[id] = document.getElementById(id);
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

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

function paintBar(bar, v) {
  bar.firstChild.style.height = v * 100 + '%';
  bar.classList.toggle('mute', v === 0);
  bar.title = Math.round(v * 100) + '%';
}

function render() {
  const beats = totalBeats();
  ui.beats.value = beats;
  ui.bpm.value = state.bpm;
  ui.bpmSlider.value = state.bpm;
  ui.master.value = state.master;

  const maxSpan = Math.max(...state.groups.map(g => g.span));
  const fit = Math.max(1, Math.floor(ui.pattern.clientWidth / 110));
  const cols = Math.min(beats, Math.max(maxSpan, fit));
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

    const bars = el('div', 'bars');
    const els = [];
    for (let j = 0; j < g.n; j++) {
      const kind = j > 0 ? 'sub' : gi === 0 ? 'bar' : 'beat';
      const bar = el('div', 'bar k-' + kind);
      bar.appendChild(el('div', 'fill'));
      paintBar(bar, g.vols[j]);
      bars.appendChild(bar);
      els.push(bar);
    }
    attachDrag(bars, gi, els);
    card.appendChild(bars);

    ui.pattern.appendChild(card);
    barEls.push(els);
    cardEls.push(card);
    beat += g.span;
  });
}

// Click or drag over the bars to set volumes.
function attachDrag(bars, gi, els) {
  const set = e => {
    const r = bars.getBoundingClientRect();
    const g = state.groups[gi];
    const j = Math.max(0, Math.min(g.n - 1, Math.floor(((e.clientX - r.left) / r.width) * g.n)));
    let v = 1 - (e.clientY - r.top) / r.height;
    v = Math.round(Math.max(0, Math.min(1, v)) * 20) / 20;
    g.vols[j] = v;
    paintBar(els[j], v);
  };
  bars.addEventListener('pointerdown', e => {
    bars.setPointerCapture(e.pointerId);
    set(e);
  });
  bars.addEventListener('pointermove', e => {
    if (bars.hasPointerCapture(e.pointerId)) set(e);
  });
  bars.addEventListener('pointerup', save);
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
ui.bpmSlider.oninput = () => setBpm(+ui.bpmSlider.value);
document.querySelectorAll('.step').forEach(b => {
  b.onclick = () => setBpm(state.bpm + +b.dataset.d);
});
ui.beatsDec.onclick = () => setBeats(totalBeats() - 1);
ui.beatsInc.onclick = () => setBeats(totalBeats() + 1);
ui.master.oninput = () => {
  state.master = +ui.master.value;
  if (bus) bus.gain.value = state.master;
  save();
};

for (const [key, s] of Object.entries(SOUNDS)) {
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

document.addEventListener('keydown', e => {
  const t = e.target.tagName;
  if (t === 'SELECT' || (t === 'INPUT' && e.target.type !== 'range')) return;
  if (t === 'INPUT' && e.code !== 'Space') return; // let sliders use their arrow keys
  if (e.code === 'Space') {
    e.preventDefault();
    if (t === 'BUTTON') e.target.blur();
    playing ? stop() : start();
  } else if (e.code === 'ArrowUp' || e.code === 'ArrowDown') {
    e.preventDefault();
    const d = (e.code === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 10 : 1);
    setBpm(state.bpm + d);
  }
});

let resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(render, 100);
});

render();
