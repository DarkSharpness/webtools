// An effects rack: plugins in series between `input` and `output`.
//
// Each slot holds a plugin, a bypass flag and a collapsed flag (UI only:
// a collapsed slot shows just its header and draws nothing); a bypassed plugin is left out
// of the chain entirely. Each slot also has a meter tap (`slot.meter`, two
// analysers, L and R) on what the slot puts out: the plugin's output, or its
// input when bypassed. Rack state is plain JSON:
//   { slots: [{ id, bypass, collapsed, state }] }
// and `onchange` fires after anything that changes it.

import { History } from './history.js';
import { rateScale } from '../audio.js';

export class Rack {
  // registry: { [pluginId]: PluginClass }
  constructor(ctx, registry) {
    this.ctx = ctx;
    this.registry = registry;
    this.input = ctx.createGain();
    this.output = ctx.createGain();
    this.slots = [];
    this.onchange = null;
    this.wire();
  }

  add(id, state, index = this.slots.length) {
    const Cls = this.registry[id];
    if (!Cls) throw new Error(`unknown plugin: ${id}`);
    const plugin = new Cls(this.ctx);
    if (state) plugin.setState(state);
    const slot = { plugin, bypass: false, collapsed: false, meter: meterTap(this.ctx) };
    this.hook(slot);
    this.slots.splice(index, 0, slot);
    this.wire();
    this.changed();
    return slot;
  }

  remove(i) {
    const [slot] = this.slots.splice(i, 1);
    slot.plugin.dispose();
    slot.meter.input.disconnect();
    this.wire();
    this.changed();
  }

  move(i, j) {
    if (j < 0 || j >= this.slots.length || i === j) return;
    const [slot] = this.slots.splice(i, 1);
    this.slots.splice(j, 0, slot);
    this.wire();
    this.changed();
  }

  setBypass(i, bypass) {
    this.slots[i].bypass = bypass;
    this.wire();
    this.changed();
  }

  setCollapsed(i, collapsed) {
    this.slots[i].collapsed = collapsed;
    this.changed();
  }

  getState() {
    return {
      slots: this.slots.map(s => ({
        id: s.plugin.constructor.id, bypass: s.bypass, collapsed: s.collapsed, state: s.plugin.getState(),
      })),
    };
  }

  // Replace the whole chain. Unknown plugin ids are skipped.
  setState(st) {
    for (const s of this.slots) {
      s.plugin.dispose();
      s.meter.input.disconnect();
    }
    this.slots = [];
    for (const s of (st && st.slots) || []) {
      const Cls = this.registry[s.id];
      if (!Cls) continue;
      const plugin = new Cls(this.ctx);
      plugin.setState(s.state || {});
      const slot = { plugin, bypass: !!s.bypass, collapsed: !!s.collapsed, meter: meterTap(this.ctx) };
      this.hook(slot);
      this.slots.push(slot);
    }
    this.wire();
    this.changed();
  }

  // Rebuild the connections: input -> active plugins -> output.
  wire() {
    this.input.disconnect();
    for (const s of this.slots) s.plugin.output.disconnect();
    let node = this.input;
    for (const s of this.slots) {
      if (!s.bypass) {
        node.connect(s.plugin.input);
        node = s.plugin.output;
      }
      node.connect(s.meter.input);
    }
    node.connect(this.output);
  }

  changed() {
    if (this.onchange) this.onchange();
  }

  // A slot's plugin reports changes: a step in its undo history
  // (slot.history, history.js), then save.
  hook(slot) {
    slot.history = new History(slot.plugin);
    slot.plugin.onchange = () => {
      slot.history.record();
      this.changed();
    };
  }
}

// Stereo level tap: input -> L/R analysers. The input node up-mixes mono
// to both channels ('speakers'), which a splitter alone would not do.
function meterTap(ctx) {
  const input = ctx.createGain();
  input.channelCount = 2;
  input.channelCountMode = 'explicit';
  input.channelInterpretation = 'speakers';
  const split = ctx.createChannelSplitter(2);
  input.connect(split);
  const channels = [0, 1].map(ch => {
    const a = ctx.createAnalyser();
    a.fftSize = Math.min(32768, 2048 * rateScale(ctx)); // ~43 ms at any rate
    split.connect(a, ch);
    return a;
  });
  return { input, channels };
}
