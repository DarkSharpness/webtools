// Undo / redo for one plugin. Every settings change a plugin reports
// (Plugin.changed(): the end of a drag, a typed value, a click; wheel turns
// are already grouped by the plugins) is one step. Steps are the plugin's
// state without its view settings (static viewKeys: graph height, display
// range, splits, folds), so changing the layout is not a step and undoing
// keeps the layout. At most LIMIT steps back.
const LIMIT = 100;
const viewKeys = plugin => plugin.constructor.viewKeys || [];

export class History {
  constructor(plugin) {
    this.plugin = plugin;
    this.past = [];
    this.future = [];
    this.cur = this.snap();
    this.onupdate = null; // the UI: whether undo / redo can be done changed
  }

  snap() {
    const s = this.plugin.getState();
    for (const k of viewKeys(this.plugin)) delete s[k];
    return JSON.stringify(s);
  }

  // After a change: a new step if the settings differ from the last one.
  record() {
    const s = this.snap();
    if (s === this.cur) return;
    this.past.push(this.cur);
    if (this.past.length > LIMIT) this.past.shift();
    this.cur = s;
    this.future = [];
    this.onupdate?.();
  }

  get canUndo() { return this.past.length > 0; }
  get canRedo() { return this.future.length > 0; }

  undo() {
    if (!this.canUndo) return false;
    this.future.push(this.cur);
    this.cur = this.past.pop();
    this.apply();
    return true;
  }

  redo() {
    if (!this.canRedo) return false;
    this.past.push(this.cur);
    this.cur = this.future.pop();
    this.apply();
    return true;
  }

  // Set the plugin to the current step, keeping its view settings and what
  // it has selected (a plugin may offer keepUi() -> x, restoreUi(x)).
  apply() {
    const p = this.plugin, now = p.getState(), view = {};
    for (const k of viewKeys(p)) if (k in now) view[k] = now[k];
    const ui = p.keepUi?.();
    p.setState({ ...JSON.parse(this.cur), ...view });
    p.restoreUi?.(ui);
    p.changed(); // saved; the same settings, so not a new step
    this.onupdate?.();
  }
}
