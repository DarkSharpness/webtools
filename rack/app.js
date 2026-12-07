import { audio, busInput, setInsert, setMasterGain, startTicker } from '../shared/audio.js';
import { playClick } from '../shared/clicks.js';
import { loadJSON, saveJSON } from '../shared/storage.js';
import { byIds } from '../shared/dom.js';
import { gainSlider } from '../shared/controls.js';
import { Rack } from '../shared/rack/rack.js';
import { PLUGINS } from '../shared/rack/plugins/index.js';
import { mountRack } from '../shared/rack/ui.js';

// ---------- state ----------
const STORE = 'webtools.rack.v1';
const DEFAULT_RACK = {
  slots: [{
    id: 'eq', bypass: false, state: {
      range: 12, output: 0, bands: [
        { type: 'lowcut', freq: 40, gain: 0, q: Math.SQRT1_2, on: true },
        { type: 'bell', freq: 300, gain: -3, q: 1.2, on: true },
        { type: 'highshelf', freq: 8000, gain: 2, q: 1, on: true },
      ],
    },
  }],
};
const state = loadJSON(STORE, s => typeof s === 'object' && s.rack) ||
  { source: 'pink', level: 0.4, master: 1, rack: DEFAULT_RACK };
const save = () => saveJSON(STORE, state);

const ui = byIds(['play', 'source', 'file', 'fileName', 'pickFile', 'level', 'levelDb', 'master', 'masterDb', 'rack', 'isolation']);

// ---------- audio graph ----------
// source -> level -> bus -> rack (insert) -> master -> speakers
// The context starts suspended until the first click; the rack and its
// graphs work before that.
const ctx = audio();
const level = ctx.createGain();
level.gain.value = state.level;
level.connect(busInput());
setMasterGain(state.master);

const rack = new Rack(ctx, PLUGINS);
rack.setState(state.rack);
rack.onchange = () => { state.rack = rack.getState(); save(); };
setInsert(rack);
mountRack(rack, ui.rack);

// ---------- sources ----------
const buffers = {};
let fileBuffer = null;
let player = null; // { stop() } for the running source

function noiseBuffer(kind) {
  if (buffers[kind]) return buffers[kind];
  const len = ctx.sampleRate * 4;
  const buf = ctx.createBuffer(2, len, ctx.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    // Pink noise: Paul Kellet's filter on white noise (-3 dB per octave).
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
    for (let i = 0; i < len; i++) {
      const w = Math.random() * 2 - 1;
      if (kind === 'white') { d[i] = w * 0.5; continue; }
      b0 = 0.99886 * b0 + w * 0.0555179;
      b1 = 0.99332 * b1 + w * 0.0750759;
      b2 = 0.96900 * b2 + w * 0.1538520;
      b3 = 0.86650 * b3 + w * 0.3104856;
      b4 = 0.55000 * b4 + w * 0.5329522;
      b5 = -0.7616 * b5 - w * 0.0168980;
      d[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
      b6 = w * 0.115926;
    }
  }
  return (buffers[kind] = buf);
}

function loop(buf) {
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.loop = true;
  src.connect(level);
  src.start();
  return { stop: () => src.stop() };
}

// Metronome clicks: 4/4 at 120 BPM in eighth notes, accent on the bar.
function clicks() {
  const step = 60 / 120 / 2;
  let i = 0, next = ctx.currentTime + 0.05;
  const tick = () => {
    while (next < ctx.currentTime + 0.12) {
      const kind = i % 8 === 0 ? 'bar' : i % 2 === 0 ? 'beat' : 'sub';
      playClick('woodblock', next, kind, kind === 'sub' ? 0.5 : 1, level);
      next += step;
      i++;
    }
  };
  tick();
  return { stop: startTicker(tick) };
}

function start() {
  stop();
  const s = state.source;
  if (s === 'file' && !fileBuffer) { ui.file.click(); return; }
  ctx.resume();
  player = s === 'clicks' ? clicks() : loop(s === 'file' ? fileBuffer : noiseBuffer(s));
  ui.play.textContent = '停止';
  ui.play.classList.add('on');
}

function stop() {
  if (player) player.stop();
  player = null;
  ui.play.textContent = '播放';
  ui.play.classList.remove('on');
}

// ---------- wiring ----------
// A file cannot be restored after a reload, so start from noise then.
ui.source.value = state.source === 'file' ? 'pink' : state.source;
state.source = ui.source.value;
showFileUi();
gainSlider(ui.level, ui.levelDb, g => {
  state.level = g;
  level.gain.setTargetAtTime(g, ctx.currentTime, 0.01);
  save();
}, 0.4).set(state.level);
gainSlider(ui.master, ui.masterDb, g => {
  state.master = g;
  setMasterGain(g);
  save();
}).set(state.master);

ui.play.onclick = () => (player ? stop() : start());
// The file name and the "change file" button show only for the file source.
function showFileUi() {
  const on = state.source === 'file';
  ui.fileName.hidden = !on;
  ui.pickFile.hidden = !on || !fileBuffer;
}

ui.source.onchange = () => {
  state.source = ui.source.value;
  save();
  showFileUi();
  if (state.source === 'file' && !fileBuffer) { stop(); ui.file.click(); return; }
  if (player) start();
};

// Load an audio file and play it. A file that fails to decode leaves the
// current one in place.
let fileLabel = ''; // name of the file that is loaded
async function loadFile(f) {
  try {
    fileBuffer = await ctx.decodeAudioData(await f.arrayBuffer());
    fileLabel = f.name;
    ui.fileName.textContent = f.name;
    ui.fileName.title = f.name + '（点击换文件）';
    state.source = ui.source.value = 'file';
    save();
    showFileUi();
    start();
  } catch (e) {
    // Show the error briefly, then the file that is still loaded (if any).
    ui.fileName.textContent = '无法解码：' + f.name;
    ui.fileName.hidden = false;
    setTimeout(() => {
      ui.fileName.textContent = fileLabel;
      showFileUi();
    }, 3000);
  }
}
ui.file.onchange = () => {
  const f = ui.file.files[0];
  ui.file.value = ''; // so picking the same file again still fires change
  if (f) loadFile(f);
};
ui.pickFile.onclick = () => ui.file.click();
ui.fileName.onclick = () => ui.file.click();

// Drop an audio file anywhere on the page to play it.
document.addEventListener('dragover', e => {
  if (![...e.dataTransfer.types].includes('Files')) return;
  e.preventDefault();
  document.body.classList.add('dropping');
});
document.addEventListener('dragleave', e => {
  if (!e.relatedTarget) document.body.classList.remove('dropping');
});
document.addEventListener('drop', e => {
  document.body.classList.remove('dropping');
  const f = [...e.dataTransfer.files][0];
  if (!f) return;
  e.preventDefault();
  loadFile(f);
});
document.addEventListener('keydown', e => {
  const t = e.target.tagName;
  if (e.code !== 'Space' || t === 'INPUT' || t === 'SELECT' || t === 'CANVAS') return;
  e.preventDefault();
  if (t === 'BUTTON') e.target.blur();
  player ? stop() : start();
});

ui.isolation.textContent = window.crossOriginIsolated ? '隔离：已开启' : '隔离：未开启';
ui.isolation.classList.toggle('ok', window.crossOriginIsolated);
