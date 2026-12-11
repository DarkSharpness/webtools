// AudioWorklet processor 'eqdyn': one dynamic EQ band (eq-dyn.js DynCore),
// any number of channels (the output follows the input's channel count).
// Messages in: the parameters { band, dyn } (see DynCore.set), or 'stop'.
// Out, about 30 times a second: { g, env, thr } (dynamic gain, detector
// level and threshold, dB) for the graph.
import { DynCore } from './eq-dyn.js';

class EqDynProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.core = new DynCore(sampleRate);
    this.alive = true;
    this.n = 0;
    this.every = Math.round(sampleRate / 30);
    this.port.onmessage = e => {
      if (e.data === 'stop') this.alive = false;
      else this.core.set(e.data);
    };
  }

  process(inputs, outputs) {
    const x = inputs[0], y = outputs[0];
    if (!this.core.p || !x || !x.length) {
      for (const c of y) c.fill(0);
      return this.alive;
    }
    const len = y[0].length;
    this.core.process(x.slice(0, y.length), y, len);
    this.n += len;
    if (this.n >= this.every) {
      this.n = 0;
      const c = this.core;
      this.port.postMessage({ g: c.g, env: c.env, thr: c.thr });
    }
    return this.alive;
  }
}

registerProcessor('eqdyn', EqDynProcessor);
