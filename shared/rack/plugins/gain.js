// Utility: gain in dB. Kept to a pure gain: a stereo panner would apply its
// pan law (-3 dB per channel at center) to mono sources.
import { ParamPlugin } from '../param-plugin.js';
import { dbToGain } from '../plugin.js';

export class GainPlugin extends ParamPlugin {
  static id = 'gain';
  static label = '增益';
  static params = [
    { id: 'gain', label: '增益', min: -36, max: 24, def: 0, step: 0.1, unit: 'dB' },
  ];

  constructor(ctx) {
    super(ctx);
    this.amp = ctx.createGain();
    this.input.connect(this.amp).connect(this.output);
    this.init();
  }

  apply(_id, v) {
    this.amp.gain.setTargetAtTime(dbToGain(v), this.ctx.currentTime, 0.01);
  }
}
