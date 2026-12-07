// Base class for rack plugins (effects).
//
// A plugin owns an audio subgraph from `input` to `output`. The rack makes
// every connection into `input` and out of `output`; a plugin must not
// connect `output` to anything itself (the rack disconnects it when
// rewiring). Taps such as analysers should hang off an internal node.
//
// Subclasses set `static id` (stable, saved in rack state) and
// `static label` (shown in the UI), and override what they need:
//   getState() / setState(s)  plain JSON-able settings
//   mount(el)                 build the UI into an element
//   unmount()                 stop UI work (animation loops, listeners)
//   dispose()                 release audio nodes
// The concepts follow Web Audio Modules (WAM 2.0) loosely, so plugins could
// later be adapted to that standard.

export class Plugin {
  static id = 'plugin';
  static label = 'Plugin';

  constructor(ctx) {
    this.ctx = ctx;
    this.input = ctx.createGain();
    this.output = ctx.createGain();
    this.onchange = null; // set by the rack: call after any settings change
  }

  getState() { return {}; }
  setState(_s) {}

  mount(_el) {}
  unmount() {}

  dispose() {
    this.unmount();
    this.input.disconnect();
    this.output.disconnect();
  }

  // Tell the rack that settings changed (so it can save them).
  changed() {
    if (this.onchange) this.onchange();
  }
}

export const dbToGain = db => Math.pow(10, db / 20);
export const gainToDb = g => 20 * Math.log10(g);
