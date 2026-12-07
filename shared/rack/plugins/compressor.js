// Compressor on the browser's DynamicsCompressorNode, plus makeup gain and
// a gain-reduction readout.
//
// The node adds a makeup gain of its own, derived from threshold, ratio and
// knee (Web Audio spec: "makeup gain"), so a compressor that does not
// compress would still make things louder. We measure that gain (a quiet
// tone through an offline copy of the node, below the threshold) and divide
// it out: with "补偿增益" at 0 dB, unity gain below the threshold.
import { ParamPlugin } from '../param-plugin.js';
import { dbToGain } from '../plugin.js';
import { el } from '../../dom.js';

export class CompressorPlugin extends ParamPlugin {
  static id = 'compressor';
  static label = '压缩器';
  static params = [
    { id: 'threshold', label: '阈值', min: -60, max: 0, def: -24, step: 0.1, unit: 'dB' },
    { id: 'ratio', label: '压缩比', min: 1, max: 20, def: 4, step: 0.1, unit: ':1' },
    { id: 'knee', label: '拐点', min: 0, max: 40, def: 6, step: 0.1, unit: 'dB' },
    { id: 'attack', label: '启动', min: 0.1, max: 1000, def: 10, step: 0.1, unit: 'ms', log: true },
    { id: 'release', label: '释放', min: 10, max: 1000, def: 150, step: 1, unit: 'ms', log: true },
    { id: 'makeup', label: '补偿增益', min: 0, max: 24, def: 0, step: 0.1, unit: 'dB' },
  ];

  constructor(ctx) {
    super(ctx);
    this.comp = ctx.createDynamicsCompressor();
    this.makeup = ctx.createGain();
    this.input.connect(this.comp).connect(this.makeup).connect(this.output);
    this.autoGain = 1; // the node's own makeup gain, divided out
    this.init();
  }

  // Re-measure the node's own makeup gain after threshold/ratio/knee change.
  async measureAutoGain() {
    const { threshold, ratio, knee } = this.values;
    const key = `${threshold}/${ratio}/${knee}`;
    if (key === this.autoKey) return;
    this.autoKey = key;
    // -80 dBFS, far below any threshold; the node's gain settles within
    // about half a second (default release), so read the last 0.1 s of 1 s
    const fs = 44100, n = fs, amp = 1e-4;
    const oc = new OfflineAudioContext(1, n, fs);
    const c = oc.createDynamicsCompressor();
    c.threshold.value = threshold;
    c.ratio.value = ratio;
    c.knee.value = knee;
    const osc = oc.createOscillator(), g = oc.createGain();
    g.gain.value = amp;
    osc.connect(g).connect(c).connect(oc.destination);
    osc.start();
    const d = (await oc.startRendering()).getChannelData(0);
    let pk = 0;
    for (let i = n - fs / 10; i < n; i++) pk = Math.max(pk, Math.abs(d[i]));
    if (key !== this.autoKey || !(pk > 0)) return; // a newer measurement is under way
    this.autoGain = pk / amp;
    this.apply('makeup', this.values.makeup);
  }

  apply(id, v) {
    const c = this.comp, t = this.ctx.currentTime;
    if (id === 'threshold') c.threshold.setValueAtTime(v, t);
    else if (id === 'ratio') c.ratio.setValueAtTime(v, t);
    else if (id === 'knee') c.knee.setValueAtTime(v, t);
    else if (id === 'attack') c.attack.setValueAtTime(v / 1000, t);
    else if (id === 'release') c.release.setValueAtTime(v / 1000, t);
    else if (id === 'makeup') this.makeup.gain.setTargetAtTime(dbToGain(v) / this.autoGain, t, 0.01);
    if (id === 'threshold' || id === 'ratio' || id === 'knee') this.measureAutoGain();
  }

  mount(root) {
    super.mount(root);
    const meter = el('div', 'gr-meter');
    const bar = el('div', 'gr-bar');
    const text = el('span', 'gr-text');
    meter.append(el('span', 'param-label', '增益衰减'), el('div', 'gr-track'), text);
    meter.children[1].appendChild(bar);
    root.appendChild(meter);
    const draw = () => {
      const gr = -this.comp.reduction; // dB, >= 0
      bar.style.width = Math.min(100, (gr / 24) * 100) + '%';
      text.textContent = gr.toFixed(1) + ' dB';
      this.raf = requestAnimationFrame(draw);
    };
    draw();
  }

  unmount() {
    cancelAnimationFrame(this.raf);
  }
}
