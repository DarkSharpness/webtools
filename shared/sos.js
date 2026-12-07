// A cascade of biquad sections as one audio unit { input, output, set,
// stop }: set(sections) takes [[b0, b1, b2, a1, a2], ...] (a0 = 1).
//
// Runs on the 'sos' AudioWorklet (shared/sos-worklet.js), which retunes
// without clicks. Where AudioWorklet is missing it falls back to
// IIRFilterNodes, which cannot change their coefficients: those are rebuilt
// on every set() (a retune then restarts the filter state).
import { hasWorklets } from './audio.js';

export function createSos(ctx) {
  if (hasWorklets) {
    const node = new AudioWorkletNode(ctx, 'sos');
    return {
      input: node,
      output: node,
      set(sections) { node.port.postMessage(Float64Array.from(sections.flat())); },
      stop() {
        node.port.postMessage('stop');
        node.disconnect();
      },
    };
  }
  const input = ctx.createGain(), output = ctx.createGain();
  let nodes = [];
  return {
    input,
    output,
    set(sections) {
      input.disconnect();
      for (const n of nodes) n.disconnect();
      nodes = sections.map(([b0, b1, b2, a1, a2]) => ctx.createIIRFilter([b0, b1, b2], [1, a1, a2]));
      let x = input;
      for (const n of nodes) x = x.connect(n);
      x.connect(output);
    },
    stop() {
      input.disconnect();
      for (const n of nodes) n.disconnect();
      output.disconnect();
    },
  };
}
