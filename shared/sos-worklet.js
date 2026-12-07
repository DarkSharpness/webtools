// AudioWorklet processor 'sos': a cascade of biquad sections, any number of
// channels (the output follows the input's channel count).
//
// Coefficients come by message: a Float64Array of [b0, b1, b2, a1, a2] per
// section (a0 = 1); an empty array passes the signal through. New
// coefficients take effect at the next render quantum and keep the filter
// state when the number of sections stays the same, so a band can be moved
// while it plays without clicks (as with BiquadFilterNode). The message
// 'stop' ends the processor. Transposed direct form II, in double precision.
class SosProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.c = new Float64Array(0);
    this.state = []; // per channel: Float64Array, 2 per section
    this.alive = true;
    this.port.onmessage = e => {
      if (e.data === 'stop') this.alive = false;
      else {
        if (e.data.length !== this.c.length) this.state = [];
        this.c = e.data;
      }
    };
  }

  process(inputs, outputs) {
    const input = inputs[0], output = outputs[0], c = this.c, n = c.length / 5;
    for (let ch = 0; ch < output.length; ch++) {
      const x = input[ch], y = output[ch];
      if (!x) {
        y.fill(0);
        continue;
      }
      if (!n) {
        y.set(x);
        continue;
      }
      let s = this.state[ch];
      if (!s) s = this.state[ch] = new Float64Array(2 * n);
      for (let i = 0; i < y.length; i++) {
        let v = x[i];
        for (let k = 0, o = 0; k < n; k++, o += 5) {
          const z1 = s[2 * k], z2 = s[2 * k + 1];
          const out = c[o] * v + z1;
          s[2 * k] = c[o + 1] * v - c[o + 3] * out + z2;
          s[2 * k + 1] = c[o + 2] * v - c[o + 4] * out;
          v = out;
        }
        y[i] = v;
      }
      // flush denormals (slow on some CPUs) once the signal has died away
      for (let k = 0; k < s.length; k++) if (Math.abs(s[k]) < 1e-30) s[k] = 0;
    }
    return this.alive;
  }
}

registerProcessor('sos', SosProcessor);
