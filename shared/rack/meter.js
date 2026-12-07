// Vertical stereo peak meter for a rack slot (Rack's slot.meter tap).
// Bars show the peak (falling back at DECAY dB/s) over the RMS level, a
// line holds the recent peak, and the number on top is the highest peak
// since the last click on it.
import { el } from '../dom.js';

const TOP = 6, BOTTOM = -60;           // dBFS shown
const TICKS = [0, -6, -12, -24, -36, -48];
const DECAY = 24, HOLD = 1.5;          // dB/s, seconds

export function meter(tap) {
  const root = el('div', 'meter');
  const max = el('button', 'meter-max', '−∞');
  max.title = '最高峰值（dBFS），点击清零';
  const canvas = el('canvas');
  root.append(max, canvas);
  const g = canvas.getContext('2d');
  const buf = new Float32Array(tap.channels[0].fftSize);
  const ch = tap.channels.map(() => ({ peak: BOTTOM, hold: BOTTOM, holdT: 0, rms: BOTTOM }));
  let maxDb = -Infinity, last = performance.now();
  max.onclick = () => { maxDb = -Infinity; max.textContent = '−∞'; max.classList.remove('over'); };

  const dbOf = x => (x > 0 ? 20 * Math.log10(x) : -Infinity);
  const fmt = db => (db >= 0 ? '+' : '−') + Math.abs(db).toFixed(1);

  function frame(now) {
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    tap.channels.forEach((an, i) => {
      an.getFloatTimeDomainData(buf);
      let pk = 0, sum = 0;
      for (let k = 0; k < buf.length; k++) {
        const v = Math.abs(buf[k]);
        if (v > pk) pk = v;
        sum += v * v;
      }
      const c = ch[i], p = dbOf(pk);
      c.peak = Math.max(p, c.peak - DECAY * dt, BOTTOM);
      c.rms = Math.max(dbOf(Math.sqrt(sum / buf.length)), c.rms - DECAY * dt, BOTTOM);
      if (p >= c.hold) { c.hold = p; c.holdT = now; }
      else if (now - c.holdT > HOLD * 1000) c.hold = Math.max(c.hold - DECAY * dt, BOTTOM);
      if (p > maxDb && p > BOTTOM) {
        maxDb = p;
        max.textContent = fmt(p);
        max.classList.toggle('over', p > 0);
      }
    });
    draw();
  }

  function draw() {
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
    const y = db => ((TOP - Math.max(BOTTOM, Math.min(TOP, db))) / (TOP - BOTTOM)) * H;
    g.clearRect(0, 0, W, H);
    // scale on the left, two bars on the right
    const barW = 13, gap = 4, x0 = W - 2 * barW - gap; // 30px, see rack.css
    g.font = '500 10px ' + col('--font-num');
    g.textAlign = 'right';
    g.textBaseline = 'middle';
    g.fillStyle = col('--dim');
    let lastY = -Infinity;
    for (const t of TICKS) { // skip labels that would overlap in a short meter
      const ty = Math.max(5, y(t));
      if (ty - lastY < 16) continue;
      g.fillText(t ? '−' + -t : '0', x0 - 3, ty);
      lastY = ty;
    }
    ch.forEach((c, i) => {
      const x = x0 + i * (barW + gap);
      g.fillStyle = col('--track');
      g.fillRect(x, 0, barW, H);
      g.fillStyle = col('--accent');
      g.globalAlpha = 0.45;
      g.fillRect(x, y(c.peak), barW, H - y(c.peak));
      g.globalAlpha = 1;
      g.fillRect(x, y(c.rms), barW, H - y(c.rms));
      if (c.peak > 0) { // over 0 dBFS
        g.fillStyle = col('--hit');
        g.fillRect(x, y(c.peak), barW, y(0) - y(c.peak));
      }
      if (c.hold > BOTTOM) {
        g.fillStyle = c.hold > 0 ? col('--hit') : col('--text');
        g.fillRect(x, Math.round(y(c.hold)), barW, 1);
      }
    });
    // texture: thin horizontal gaps every SEG px across both bars, lit or
    // not, like a segmented (LED) meter
    const SEG = 3;
    g.fillStyle = col('--panel');
    g.globalAlpha = 0.45;
    for (let yy = H - SEG; yy > 0; yy -= SEG) g.fillRect(x0, yy, 2 * barW + gap, 1);
    g.globalAlpha = 1;
    // 0 dBFS: a bold line across both bars, from the scale on
    g.fillStyle = col('--text');
    g.globalAlpha = 0.85;
    g.fillRect(x0 - 2, Math.round(y(0)) - 1, 2 * barW + gap + 2, 2);
    g.globalAlpha = 1;
  }

  return { el: root, frame };
}
