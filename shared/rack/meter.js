// Vertical stereo meter for a rack slot (Rack's slot.meter tap). Right-click
// opens its settings, shared by every meter on the page and kept across
// visits:
//   模式 (mode):
//     peak  sample peak (bright, falling back at DECAY dB/s) over the RMS
//           level (solid); the number is the highest peak (dBFS)
//     tp    the same with the true peak: 4× oversampled, so it sees peaks
//           between the samples (dBTP)
//     vu    VU ballistics (300 ms integration) on a VU scale, 0 VU at
//           VU_REF dBFS; the number is the highest VU reading
//     lufs  the peak + RMS bars, with loudness after ITU-R BS.1770
//           (K-weighted, both channels summed) over them on the same dB
//           scale, so the meter keeps its width: momentary (400 ms) as a
//           colored line across both bars, short-term (3 s) as a colored
//           marker left of them; the number is the integrated loudness
//           (gated), since the last click on it
//   刻度范围 (range): 60, 48 or 24 dB shown (peak, tp, lufs; VU is fixed)
//   峰值保持 (hold): the line over each bar holds the highest reading for
//           1.5 s, until the next click on the number, or not at all
// A click on the number clears it (in lufs: restarts the integration).
import { el } from '../dom.js';
import { loadJSON, saveJSON } from '../storage.js';

const KEY = 'webtools.meter.v1';
const MODES = [
  ['peak', '峰值 + RMS'],
  ['tp', '真峰值 + RMS'],
  ['vu', 'VU'],
  ['lufs', '响度 LUFS'],
];
const RANGES = [60, 48, 24];
const HOLDS = [['1.5', '1.5 s'], ['inf', '直到清零'], ['off', '关']];
const DECAY = 24;            // dB/s, how fast bars and released holds fall
const VU_REF = -18;          // dBFS sine RMS at 0 VU
const VU_TAU = 0.065;        // s, 99 % of a step in 300 ms

const settings = Object.assign({ mode: 'peak', range: 60, hold: '1.5' },
  loadJSON(KEY, v => v && typeof v === 'object') || {});
if (!MODES.some(m => m[0] === settings.mode)) settings.mode = 'peak';
if (!RANGES.includes(settings.range)) settings.range = 60;
if (!HOLDS.some(h => h[0] === settings.hold)) settings.hold = '1.5';

// Scale of a mode: dB at the top and bottom, labeled ticks, the reference
// line drawn bold (null: none) and the level above which a bar turns red.
function scaleOf(mode, range) {
  if (mode === 'vu') return { top: 3, bottom: -20, ticks: [3, 0, -3, -6, -10, -20], ref: 0, over: 0 };
  const ticks = { 60: [0, -6, -12, -24, -36, -48], 48: [0, -6, -12, -18, -24, -36], 24: [0, -3, -6, -9, -12, -18] }[range];
  return { top: 6, bottom: -range, ticks, ref: 0, over: 0 };
}

// 4× true-peak interpolation (ITU-R BS.1770 annex 2 style): the values at
// n + k/4 (k = 1..3) from 12 samples around, Hann-windowed sinc.
const TP_TAPS = 12;
const TP_COEF = [1, 2, 3].map(k => {
  const c = new Float64Array(TP_TAPS);
  for (let m = 0; m < TP_TAPS; m++) {
    const t = k / 4 - (m - TP_TAPS / 2 + 1); // distance to sample n + m - 5
    const sinc = Math.sin(Math.PI * t) / (Math.PI * t);
    const w = 0.5 + 0.5 * Math.cos((Math.PI * t) / (TP_TAPS / 2)); // Hann over ±6
    c[m] = sinc * w;
  }
  return c;
});
function truePeak(buf) {
  let pk = 0;
  for (let i = 0; i < buf.length; i++) { const v = Math.abs(buf[i]); if (v > pk) pk = v; }
  for (let n = TP_TAPS / 2 - 1; n < buf.length - TP_TAPS / 2; n++) {
    for (const c of TP_COEF) {
      let s = 0;
      for (let m = 0; m < TP_TAPS; m++) s += buf[n + m - TP_TAPS / 2 + 1] * c[m];
      if (s > pk) pk = s; else if (-s > pk) pk = -s;
    }
  }
  return pk;
}

// K-weighted analysers for loudness, made on first use and kept on the tap:
// the BS.1770 pre-filter (a high shelf, +4 dB above ~1.7 kHz: the head) and
// RLB high-pass (~38 Hz), their coefficients for any sample rate from the
// analog prototypes (as libebur128 does; at 48 kHz they are the
// standard's), then one analyser per channel holding 400 ms if it can.
function kFilters(fs) {
  let K = Math.tan((Math.PI * 1681.974450955533) / fs), Q = 0.7071752369554196;
  const Vh = Math.pow(10, 3.999843853973347 / 20), Vb = Math.pow(Vh, 0.4996667741545416);
  let a0 = 1 + K / Q + K * K;
  const shelf = {
    b: [(Vh + (Vb * K) / Q + K * K) / a0, (2 * (K * K - Vh)) / a0, (Vh - (Vb * K) / Q + K * K) / a0],
    a: [1, (2 * (K * K - 1)) / a0, (1 - K / Q + K * K) / a0],
  };
  K = Math.tan((Math.PI * 38.13547087602444) / fs);
  Q = 0.5003270373238773;
  a0 = 1 + K / Q + K * K;
  const hp = { b: [1, -2, 1], a: [1, (2 * (K * K - 1)) / a0, (1 - K / Q + K * K) / a0] };
  return [shelf, hp];
}
function kTap(tap) {
  if (tap.k) return tap.k;
  const ctx = tap.input.context;
  const [f1, f2] = kFilters(ctx.sampleRate);
  const shelf = ctx.createIIRFilter(f1.b, f1.a), hp = ctx.createIIRFilter(f2.b, f2.a);
  const split = ctx.createChannelSplitter(2);
  tap.input.connect(shelf);
  shelf.connect(hp).connect(split);
  const n = Math.round(0.4 * ctx.sampleRate);
  let size = 2048;
  while (size < n && size < 32768) size *= 2;
  const channels = [0, 1].map(ch => {
    const a = ctx.createAnalyser();
    a.fftSize = size;
    split.connect(a, ch);
    return a;
  });
  tap.k = { channels, n: Math.min(n, size), buf: new Float32Array(size) };
  return tap.k;
}

// Integrated loudness: 400 ms blocks every 100 ms, gated at −70 LUFS and
// then 10 LU under the mean of what passed; kept as a histogram of 0.1 dB
// bins (count and summed power) so it never grows.
const H0 = -70, H1 = 10, HB = 10; // LUFS range and bins per dB
function newIntegrator() {
  return { n: new Float64Array((H1 - H0) * HB), p: new Float64Array((H1 - H0) * HB), last: 0 };
}
const lufsOf = p => -0.691 + 10 * Math.log10(p);
function addBlock(I, p) {
  const l = lufsOf(p);
  if (!(l > H0)) return;
  const b = Math.min(I.n.length - 1, Math.floor((l - H0) * HB));
  I.n[b]++;
  I.p[b] += p;
}
function integrated(I) {
  const mean = from => {
    let n = 0, p = 0;
    for (let b = from; b < I.n.length; b++) { n += I.n[b]; p += I.p[b]; }
    return n ? p / n : 0;
  };
  const abs = mean(0);
  if (!abs) return -Infinity;
  const gate = lufsOf(abs) - 10;
  const p = mean(Math.max(0, Math.floor((gate - H0) * HB)));
  return p ? lufsOf(p) : -Infinity;
}

export function meter(tap) {
  const root = el('div', 'meter');
  const max = el('button', 'meter-max', '−∞');
  const canvas = el('canvas');
  root.append(max, canvas);
  const g = canvas.getContext('2d');
  const buf = new Float32Array(tap.channels[0].fftSize);
  // State that outlives this view (the card is redrawn on many changes):
  // the highest reading and the loudness history, on the tap.
  const st = tap.state || (tap.state = { mode: null, max: -Infinity, I: newIntegrator(), short: [], bars: [] });
  let last = performance.now();

  const reset = () => {
    st.max = -Infinity;
    st.I = newIntegrator();
    st.short = [];
    for (const b of st.bars) b.hold = -Infinity;
  };
  max.onclick = () => { reset(); show(); };
  root.addEventListener('contextmenu', e => {
    e.preventDefault();
    openMenu(e.clientX, e.clientY);
  });

  const dbOf = x => (x > 0 ? 20 * Math.log10(x) : -Infinity);
  const fmt = db => (db >= 0 ? '+' : '−') + Math.abs(db).toFixed(1);
  function show() {
    const m = settings.mode, v = m === 'lufs' ? integrated(st.I) : st.max;
    const text = v > -Infinity ? (m === 'lufs' ? fmt(v).replace('+', '') : fmt(v)) : '−∞';
    if (max.textContent !== text) max.textContent = text;
    max.classList.toggle('over', m !== 'lufs' && v > 0);
    max.title = m === 'lufs' ? '整合响度（LUFS），点击重新开始 · 右键：表头设置'
      : { peak: '最高峰值（dBFS）', tp: '最高真峰值（dBTP）', vu: '最高 VU 读数' }[m] + '，点击清零 · 右键：表头设置';
    canvas.title = {
      peak: '亮色：峰值 · 实色：RMS · 横线：峰值保持（dBFS）',
      tp: '亮色：真峰值（4 倍过采样）· 实色：RMS · 横线：峰值保持（dBTP）',
      vu: `VU（300 ms 积分，0 VU = ${VU_REF} dBFS）· 横线：峰值保持`,
      lufs: '亮色：峰值 · 实色：RMS（dBFS）· 彩色横线：瞬时响度（400 ms）· 左侧彩色三角：短期响度（3 s）（LUFS）',
    }[m] + ' · 右键：表头设置';
  }

  function frame(now) {
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    const mode = settings.mode;
    if (st.mode !== mode) { // a new mode: start over
      st.mode = mode;
      st.bars = [];
      reset();
    }
    if (!st.bars.length) st.bars = [0, 1].map(() => ({ a: -Infinity, b: -Infinity, hold: -Infinity, holdT: 0 }));
    const bars = st.bars, sc = scaleOf(mode, settings.range);
    const tops = [];
    st.loud = null;
    if (mode === 'lufs') {
      const k = kTap(tap);
      let p = 0;
      for (const an of k.channels) {
        an.getFloatTimeDomainData(k.buf);
        let s = 0;
        for (let i = k.buf.length - k.n; i < k.buf.length; i++) s += k.buf[i] * k.buf[i];
        p += s / k.n;
      }
      if (now - st.I.last >= 100) { // a gating block (overlapping by 75 %)
        st.I.last = now;
        addBlock(st.I, p);
        st.short.push(p);
        if (st.short.length > 30) st.short.shift(); // 3 s of blocks
      }
      const sp = st.short.length ? st.short.reduce((x, y) => x + y, 0) / st.short.length : 0;
      const M = p > 0 ? lufsOf(p) : -Infinity, S = sp > 0 ? lufsOf(sp) : -Infinity;
      st.loud = { M, S };
    }
    {
      tap.channels.forEach((an, i) => {
        an.getFloatTimeDomainData(buf);
        let pk = 0, sum = 0;
        for (let k = 0; k < buf.length; k++) {
          const v = Math.abs(buf[k]);
          if (v > pk) pk = v;
          sum += v * v;
        }
        const c = bars[i], rms = dbOf(Math.sqrt(sum / buf.length));
        if (mode === 'vu') {
          // a one-pole on the power, read as a sine's RMS against VU_REF
          const cur = c.b > -Infinity ? Math.pow(10, c.b / 10) : 0;
          const next = cur + (Math.pow(10, (rms - VU_REF) / 10) - cur) * (1 - Math.exp(-dt / VU_TAU));
          c.b = next > 1e-12 ? 10 * Math.log10(next) : -Infinity;
          tops[i] = c.b;
        } else {
          const p = dbOf(mode === 'tp' ? truePeak(buf) : pk);
          c.a = Math.max(p, c.a - DECAY * dt);
          c.b = Math.max(rms, c.b - DECAY * dt);
          tops[i] = p;
        }
      });
    }
    const holdS = settings.hold === 'inf' ? Infinity : settings.hold === 'off' ? 0 : 1.5;
    bars.forEach((c, i) => {
      const t = tops[i];
      if (t >= c.hold) { c.hold = t; c.holdT = now; }
      else if (now - c.holdT > holdS * 1000) c.hold -= DECAY * dt;
      if (mode !== 'lufs' && t > st.max && t > sc.bottom) st.max = t;
    });
    show();
    draw(bars, sc, holdS > 0, st.loud);
  }

  function draw(bars, sc, holdOn, loud) {
    const dpr = window.devicePixelRatio || 1;
    const W = canvas.clientWidth, H = canvas.clientHeight;
    if (!W || !H) return;
    if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
    }
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    const css = getComputedStyle(root);
    const col = n => css.getPropertyValue(n).trim();
    const { top, bottom } = sc;
    const y = db => ((top - Math.max(bottom, Math.min(top, db))) / (top - bottom)) * H;
    g.clearRect(0, 0, W, H);
    // scale on the left, two bars of 13 px on the right (30 px, see rack.css)
    const xs = [[0, 13], [17, 13]], x0 = W - 30;
    g.font = '500 10px ' + col('--font-num');
    g.textAlign = 'right';
    g.textBaseline = 'middle';
    g.fillStyle = col('--dim');
    let lastY = -Infinity;
    for (const t of sc.ticks) { // skip labels that would overlap in a short meter
      const ty = Math.max(5, y(t));
      if (ty - lastY < 16) continue;
      g.fillText(t > 0 ? '+' + t : t ? '−' + -t : '0', x0 - 3, ty);
      lastY = ty;
    }
    bars.forEach((c, i) => {
      const x = x0 + xs[i][0], barW = xs[i][1];
      const over = sc.over;
      g.fillStyle = col('--track');
      g.fillRect(x, 0, barW, H);
      g.fillStyle = col('--accent');
      if (c.a > bottom) {
        g.globalAlpha = 0.45;
        g.fillRect(x, y(c.a), barW, H - y(c.a));
        g.globalAlpha = 1;
      }
      if (c.b > bottom) g.fillRect(x, y(c.b), barW, H - y(c.b));
      const lvl = Math.max(c.a, c.b);
      if (lvl > over) { // over the red line
        g.fillStyle = col('--hit');
        g.fillRect(x, y(lvl), barW, y(over) - y(lvl));
      }
      if (holdOn && c.hold > bottom) {
        g.fillStyle = c.hold > over ? col('--hit') : col('--text');
        g.fillRect(x, Math.round(y(c.hold)), barW, 1);
      }
    });
    // texture: thin horizontal gaps every SEG px across both bars, lit or
    // not, like a segmented (LED) meter
    const SEG = 3;
    g.fillStyle = col('--panel');
    g.globalAlpha = 0.45;
    for (let yy = H - SEG; yy > 0; yy -= SEG) g.fillRect(x0, yy, 30, 1);
    g.globalAlpha = 1;
    // the reference (0 dBFS, 0 VU): a bold line across both bars, from the scale on
    if (sc.ref != null) {
      g.fillStyle = col('--text');
      g.globalAlpha = 0.85;
      g.fillRect(x0 - 2, Math.round(y(sc.ref)) - 1, 32, 2);
      g.globalAlpha = 1;
    }
    // loudness (lufs): momentary as a line across both bars, short-term as
    // a triangle pointing at the bars from the left, in the loudness color
    if (loud) {
      const lc = col('--beat'), edge = col('--panel');
      if (loud.M > bottom) {
        const ym = Math.round(y(loud.M));
        g.fillStyle = edge; // a dark rim keeps it apart from the bars
        g.fillRect(x0, ym - 2, 30, 5);
        g.fillStyle = lc;
        g.fillRect(x0, ym - 1, 30, 3);
      }
      if (loud.S > bottom) {
        const ys = y(loud.S);
        g.fillStyle = lc;
        g.beginPath();
        g.moveTo(x0 - 1, ys); g.lineTo(x0 - 8, ys - 5); g.lineTo(x0 - 8, ys + 5); g.closePath();
        g.fill();
      }
    }
  }

  show();
  return { el: root, frame };
}

// The settings menu at the pointer: three groups, the current choice marked.
function openMenu(x, y) {
  document.querySelector('.meter-menu')?.remove();
  const menu = el('div', 'eq-menu meter-menu');
  const group = (title, items, key, conv = v => v) => {
    menu.appendChild(el('div', 'meter-menu-sec', title));
    for (const [id, label] of items) {
      const item = el('button', conv(id) === settings[key] ? 'on' : '', label);
      item.onclick = () => {
        settings[key] = conv(id);
        saveJSON(KEY, settings);
        close();
      };
      menu.appendChild(item);
    }
  };
  group('模式', MODES, 'mode');
  group('刻度范围', RANGES.map(r => [String(r), r + ' dB']), 'range', Number);
  group('峰值保持', HOLDS, 'hold');
  document.body.appendChild(menu);
  // at the pointer, kept on screen
  const r = menu.getBoundingClientRect();
  menu.style.left = Math.max(4, Math.min(x, innerWidth - r.width - 4)) + 'px';
  menu.style.top = Math.max(4, Math.min(y, innerHeight - r.height - 4)) + 'px';
  const close = () => {
    menu.remove();
    removeEventListener('pointerdown', outside, true);
    removeEventListener('keydown', esc, true);
  };
  const outside = e => { if (!menu.contains(e.target)) close(); };
  const esc = e => { if (e.key === 'Escape') close(); };
  setTimeout(() => {
    addEventListener('pointerdown', outside, true);
    addEventListener('keydown', esc, true);
  });
}
