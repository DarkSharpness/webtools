import { audio, busInput, deviceRate, setInsert, setMasterGain, startTicker, worklets } from '../shared/audio.js';
import { playClick } from '../shared/clicks.js';
import { loadJSON, saveJSON } from '../shared/storage.js';
import { byIds } from '../shared/dom.js';
import { idbGet, idbSet, idbDel } from '../shared/idb.js';
import { gainSlider } from '../shared/controls.js';
import { Rack } from '../shared/rack/rack.js';
import { PLUGINS } from '../shared/rack/plugins/index.js';
import { mountRack } from '../shared/rack/ui.js';

// ---------- state ----------
const STORE = 'webtools.rack.v1';
const DEFAULT_RACK = {
  slots: [{
    id: 'eq', bypass: false, state: {
      v: 3, range: 12, output: 0, bands: [
        { type: 'lowcut', freq: 40, gain: 0, q: 1, on: true },
        { type: 'bell', freq: 300, gain: -3, q: 1.2, on: true },
        { type: 'highshelf', freq: 8000, gain: 2, q: 1, on: true },
      ],
    },
  }],
};
const state = loadJSON(STORE, s => typeof s === 'object' && s.rack) ||
  { source: 'pink', level: 1, master: 1, rack: DEFAULT_RACK, v: 2 };
// v2: the level's default became 0 dB (was 0.4, -8 dB, with louder noise);
// a level still at the old default moves to the new one, once.
const save = () => saveJSON(STORE, state);
if (state.v !== 2) {
  if (state.level === 0.4) state.level = 1;
  state.v = 2;
  save();
}

const ui = byIds(['play', 'source', 'file', 'fileName', 'pickFile', 'resume', 'resumeName', 'resumeUse', 'resumePick', 'seek', 'seekTrack', 'seekFill', 'posText', 'durText', 'level', 'levelDb', 'master', 'masterDb', 'rack', 'isolation']);

// ---------- audio graph ----------
// source -> level -> bus -> rack (insert) -> master -> speakers
// The context starts suspended until the first click; the rack and its
// graphs work before that.
const ctx = audio();
await worklets(); // the EQ's filters run on an AudioWorklet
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
let player = null; // { stop(), pos()? } for the running source
let filePos = 0;    // file playback position in seconds, kept while paused
let fileLabel = ''; // name of the file that is loaded

// Test noise, made in the frequency domain: random phases, flat (white) or
// falling 3 dB per octave (pink) magnitudes from 10 Hz up to the sound card's
// Nyquist frequency, then one inverse FFT per channel. The spectrum is exact
// at any engine rate (with oversampling the noise has nothing above the
// card's range, like a recording), and the buffer is periodic, so the loop
// has no seam. Both noises at -18 dBFS RMS, the usual level of test signals,
// so the source level's 0 dB default is comfortable.
function noiseBuffer(kind) {
  if (buffers[kind]) return buffers[kind];
  const fs = ctx.sampleRate, top = Math.min(fs, deviceRate) / 2;
  const n = 2 ** Math.ceil(Math.log2(fs * 4)); // >= 4 s
  const buf = ctx.createBuffer(2, n, fs);
  const re = new Float64Array(n), im = new Float64Array(n);
  const k0 = Math.ceil((10 * n) / fs), k1 = Math.floor((top * n) / fs);
  for (let ch = 0; ch < 2; ch++) {
    re.fill(0);
    im.fill(0);
    for (let k = k0; k <= k1 && k < n / 2; k++) {
      const m = kind === 'pink' ? 1 / Math.sqrt(k) : 1, ph = 2 * Math.PI * Math.random();
      re[k] = m * Math.cos(ph);
      im[k] = m * Math.sin(ph);
      re[n - k] = re[k]; // Hermitian: real signal
      im[n - k] = -im[k];
    }
    fft(re, im);
    let sum = 0;
    for (let i = 0; i < n; i++) sum += re[i] * re[i];
    const g = Math.pow(10, -18 / 20) / Math.sqrt(sum / n), d = buf.getChannelData(ch);
    for (let i = 0; i < n; i++) d[i] = re[i] * g;
  }
  return (buffers[kind] = buf);
}

// In-place radix-2 FFT (length a power of two). Unnormalized; the sign of
// the exponent does not matter here (random phases).
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j |= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const a = (-2 * Math.PI) / len, wr = Math.cos(a), wi = Math.sin(a), h = len / 2;
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let j = 0; j < h; j++) {
        const p = i + j, q = p + h;
        const tr = re[q] * cr - im[q] * ci, ti = re[q] * ci + im[q] * cr;
        re[q] = re[p] - tr;
        im[q] = im[p] - ti;
        re[p] += tr;
        im[p] += ti;
        const t = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = t;
      }
    }
  }
}

// Play a buffer in a loop from `offset` seconds; pos() is the current
// position within the buffer.
function loop(buf, offset = 0) {
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.loop = true;
  src.connect(level);
  src.start(0, offset);
  const t0 = ctx.currentTime - offset;
  const pos = () => (ctx.currentTime - t0) % buf.duration;
  return { stop: () => src.stop(), pos, buf };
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

// Play the current source; a file resumes where it was paused.
function start() {
  pause();
  const s = state.source;
  if (s === 'file' && !fileBuffer) { lastFile.handle ? useLast(true) : pickFile(); return; }
  ctx.resume();
  player = s === 'clicks' ? clicks() : s === 'file' ? loop(fileBuffer, filePos) : loop(noiseBuffer(s));
  ui.play.textContent = '暂停';
  ui.play.classList.add('on');
  requestAnimationFrame(drawSeek);
}

// Pause; a file keeps its position.
function pause() {
  if (player) {
    if (filePlaying()) filePos = player.pos();
    player.stop();
  }
  savePos();
  player = null;
  ui.play.textContent = '播放';
  ui.play.classList.remove('on');
  drawSeek();
}

// ---------- file seek bar ----------
const fmtTime = t => {
  t = Math.max(0, Math.floor(t));
  const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, sec = String(t % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
};
const filePlaying = () => !!fileBuffer && player?.buf === fileBuffer;
let scrub = null; // position shown while the seek bar is dragged

function drawSeek() {
  if (!fileBuffer) return;
  const pos = scrub ?? (filePlaying() ? player.pos() : filePos);
  ui.seekFill.style.width = (pos / fileBuffer.duration) * 100 + '%';
  ui.posText.textContent = fmtTime(pos);
  ui.durText.textContent = fmtTime(fileBuffer.duration);
  if (filePlaying()) requestAnimationFrame(drawSeek);
}

// Jump to `t` seconds; keeps playing if it was.
function seek(t) {
  filePos = Math.max(0, Math.min(fileBuffer.duration - 0.01, t));
  if (filePlaying()) {
    player.stop();
    player = loop(fileBuffer, filePos);
  }
  drawSeek();
  savePos();
}

// The file position is saved (state.filePos, with the file's name and
// size), so a reload continues where it was: on pause and seek, every 5 s
// while playing, and when the page is hidden or closed.
function savePos() {
  if (!fileBuffer || fileLabel !== state.fileName) return;
  const pos = Math.round((filePlaying() ? player.pos() : filePos) * 100) / 100;
  if (pos === state.filePos) return;
  state.filePos = pos;
  save();
}
setInterval(() => { if (filePlaying()) savePos(); }, 5000);
addEventListener('pagehide', savePos);
document.addEventListener('visibilitychange', () => { if (document.hidden) savePos(); });

// The seek bar is a timeline, not a value control (DESIGN.md): a click jumps
// there and a drag scrubs, the audio following at most every 80 ms.
ui.seekTrack.addEventListener('pointerdown', e => {
  if (e.button !== 0 || !fileBuffer) return;
  ui.seekTrack.setPointerCapture(e.pointerId);
  const at = ev => {
    const r = ui.seekTrack.getBoundingClientRect();
    return Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width)) * fileBuffer.duration;
  };
  let last = performance.now();
  scrub = at(e);
  seek(scrub);
  const move = ev => {
    scrub = at(ev);
    if (performance.now() - last > 80) { last = performance.now(); seek(scrub); }
    drawSeek();
  };
  const up = ev => {
    ui.seekTrack.removeEventListener('pointermove', move);
    scrub = null;
    seek(at(ev));
  };
  ui.seekTrack.addEventListener('pointermove', move);
  ui.seekTrack.addEventListener('pointerup', up, { once: true });
  ui.seekTrack.addEventListener('pointercancel', up, { once: true });
});

// ---------- wiring ----------
// A file itself cannot come back after a reload; where the browser can
// (File System Access API: Chrome, Edge) we keep its handle and offer to
// reopen it ("使用上次的文件"), else just its name. Without either, start
// from noise.
if (state.source === 'file' && !state.fileName) state.source = 'pink';
ui.source.value = state.source;
showFileUi();
gainSlider(ui.level, ui.levelDb, g => {
  state.level = g;
  level.gain.setTargetAtTime(g, ctx.currentTime, 0.01);
  save();
}, 1).set(state.level);
gainSlider(ui.master, ui.masterDb, g => {
  state.master = g;
  setMasterGain(g);
  save();
}).set(state.master);

ui.play.onclick = () => (player ? pause() : start());
// The file name, "change file" button and seek bar show only for the file
// source.
function showFileUi() {
  const on = state.source === 'file';
  // before a file is loaded this session: the "last file" prompt instead
  ui.resume.hidden = !on || !!fileBuffer || !state.fileName;
  ui.fileName.hidden = !on || !ui.resume.hidden;
  ui.pickFile.hidden = !on || !fileBuffer;
  ui.seek.hidden = !on || !fileBuffer;
  drawSeek();
}

ui.source.onchange = () => {
  state.source = ui.source.value;
  save();
  showFileUi();
  if (state.source === 'file' && !fileBuffer) { pause(); if (!state.fileName) pickFile(); return; }
  if (player) start();
};

// ---------- local files ----------
// Pick a file. With the File System Access API the handle is kept (in
// IndexedDB) so the file can be reopened after a reload; else the plain
// file input.
const HANDLE_KEY = 'rack.lastFile';
const canReopen = 'showOpenFilePicker' in window;
const lastFile = { handle: null }; // FileSystemFileHandle of the last file
async function pickFile() {
  if (!canReopen) { ui.file.click(); return; }
  try {
    const [h] = await showOpenFilePicker({
      id: 'rack-audio',
      types: [{ description: '音频文件', accept: { 'audio/*': ['.wav', '.mp3', '.flac', '.ogg', '.m4a', '.aac', '.opus', '.webm'] } }],
    });
    await openHandle(h, true);
  } catch (e) {
    if (e.name !== 'AbortError') ui.file.click(); // picker refused: fall back
  }
}
async function openHandle(h, play) {
  const ok = await loadFile(await h.getFile(), play);
  if (ok) {
    lastFile.handle = h;
    idbSet(HANDLE_KEY, h);
  }
}
// Reopen the last file (from a click: the read permission prompt, if
// any, needs that user gesture).
async function useLast(play) {
  const h = lastFile.handle;
  if (!h) { pickFile(); return; }
  try {
    if ((await h.queryPermission({ mode: 'read' })) !== 'granted' &&
      (await h.requestPermission({ mode: 'read' })) !== 'granted') return;
    await openHandle(h, play);
  } catch {
    // moved or deleted since
    ui.resumeName.textContent = '找不到上次的文件：' + state.fileName;
    ui.resumeUse.hidden = true;
    lastFile.handle = null;
    idbDel(HANDLE_KEY);
  }
}
ui.resumeUse.onclick = () => useLast(false);
ui.resumePick.onclick = () => pickFile();
// On load: the last file's name, and its handle where supported.
if (state.fileName) {
  ui.resumeName.textContent = '上次的文件：' + state.fileName + (state.filePos > 0 ? `（播放到 ${fmtTime(state.filePos)}）` : '');
  ui.resumeName.title = state.fileName;
  ui.resumeUse.hidden = true;
  if (canReopen) {
    idbGet(HANDLE_KEY).then(h => {
      if (h && h.name === state.fileName) {
        lastFile.handle = h;
        ui.resumeUse.hidden = false;
      }
    });
  }
}

// Load an audio file, and play it unless `play` is false. A file that
// fails to decode leaves the current one in place. Resolves to success.
let loadSeq = 0;    // the latest load wins if another starts meanwhile
async function loadFile(f, play = true) {
  const seq = ++loadSeq;
  // reading and decoding a large file takes a while: say so
  ui.resume.hidden = true;
  ui.fileName.hidden = false;
  ui.fileName.classList.add('loading');
  ui.fileName.textContent = `正在加载：${f.name}（${(f.size / 1048576).toFixed(1)} MB）…`;
  try {
    const buf = await ctx.decodeAudioData(await f.arrayBuffer());
    if (seq !== loadSeq) return false;
    ui.fileName.classList.remove('loading');
    pause();
    fileBuffer = buf;
    // the same file as last time continues where it was; another starts
    // from the beginning
    const same = f.name === state.fileName && (state.fileSize == null || state.fileSize === f.size);
    filePos = same && state.filePos > 0 && state.filePos < buf.duration ? state.filePos : 0;
    fileLabel = f.name;
    ui.fileName.textContent = f.name;
    ui.fileName.title = f.name + '（点击换文件）';
    state.source = ui.source.value = 'file';
    state.fileName = f.name;
    state.fileSize = f.size;
    state.filePos = filePos;
    save();
    showFileUi();
    if (play) start();
    return true;
  } catch (e) {
    if (seq !== loadSeq) return false;
    ui.fileName.classList.remove('loading');
    // Show the error briefly, then the file that is still loaded (if any).
    console.error('decodeAudioData failed', f.name, f.type, f.size, ctx.sampleRate, e);
    // The whole file is decoded to 32-bit float at the engine rate, so with
    // oversampling a long file needs 2-4 times the memory.
    const big = ctx.sampleRate > deviceRate ? '；超采样下整段解码占用的内存成倍增加，长文件可能放不下，可改用 1×' : '';
    ui.fileName.textContent = `无法解码：${f.name}（${e?.name || 'Error'}: ${e?.message || e}${big}）`;
    ui.fileName.hidden = false;
    setTimeout(() => {
      ui.fileName.textContent = fileLabel;
      showFileUi();
    }, 8000);
    return false;
  }
}
ui.file.onchange = () => {
  const f = ui.file.files[0];
  ui.file.value = ''; // so picking the same file again still fires change
  if (f) {
    // no handle from a file input: the name only
    lastFile.handle = null;
    idbDel(HANDLE_KEY);
    loadFile(f);
  }
};
ui.pickFile.onclick = () => pickFile();
ui.fileName.onclick = () => pickFile();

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
  // Chrome/Edge give a handle for a dropped file too (ask during the event)
  const item = [...e.dataTransfer.items].find(i => i.kind === 'file');
  const hp = item && item.getAsFileSystemHandle ? item.getAsFileSystemHandle() : null;
  if (hp) hp.then(h => (h && h.kind === 'file' ? openHandle(h, true) : loadFile(f))).catch(() => loadFile(f));
  else {
    lastFile.handle = null;
    idbDel(HANDLE_KEY);
    loadFile(f);
  }
});
document.addEventListener('keydown', e => {
  const t = e.target.tagName;
  if (e.code !== 'Space' || t === 'INPUT' || t === 'SELECT' || t === 'CANVAS') return;
  e.preventDefault();
  if (t === 'BUTTON') e.target.blur();
  player ? pause() : start();
});

ui.isolation.textContent = window.crossOriginIsolated ? '隔离：已开启' : '隔离：未开启';
ui.isolation.classList.toggle('ok', window.crossOriginIsolated);
