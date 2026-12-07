// An effects rack: plugins in series between `input` and `output`.
//
// Each slot holds a plugin and a bypass flag; a bypassed plugin is left out
// of the chain entirely. Rack state is plain JSON:
//   { slots: [{ id, bypass, state }] }
// and `onchange` fires after anything that changes it.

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
    plugin.onchange = () => this.changed();
    const slot = { plugin, bypass: false };
    this.slots.splice(index, 0, slot);
    this.wire();
    this.changed();
    return slot;
  }

  remove(i) {
    const [slot] = this.slots.splice(i, 1);
    slot.plugin.dispose();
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

  getState() {
    return {
      slots: this.slots.map(s => ({ id: s.plugin.constructor.id, bypass: s.bypass, state: s.plugin.getState() })),
    };
  }

  // Replace the whole chain. Unknown plugin ids are skipped.
  setState(st) {
    for (const s of this.slots) s.plugin.dispose();
    this.slots = [];
    for (const s of (st && st.slots) || []) {
      const Cls = this.registry[s.id];
      if (!Cls) continue;
      const plugin = new Cls(this.ctx);
      plugin.setState(s.state || {});
      plugin.onchange = () => this.changed();
      this.slots.push({ plugin, bypass: !!s.bypass });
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
      if (s.bypass) continue;
      node.connect(s.plugin.input);
      node = s.plugin.output;
    }
    node.connect(this.output);
  }

  changed() {
    if (this.onchange) this.onchange();
  }
}
