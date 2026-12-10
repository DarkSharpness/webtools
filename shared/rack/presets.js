// Saved plugin presets, per plugin id, shared by every page that hosts the
// rack: localStorage `webtools.rack.presets` = { [pluginId]: [{ name, state }] }.
// A preset leaves out a plugin's view settings (static viewKeys: graph
// height, display range and the like), so loading one keeps the layout.
const KEY = 'webtools.rack.presets';

function all() {
  try {
    const v = JSON.parse(localStorage.getItem(KEY));
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

export const presetsOf = id => (Array.isArray(all()[id]) ? all()[id] : []);

const viewKeys = plugin => plugin.constructor.viewKeys || [];

// Save the plugin's settings (without view keys) under `name`; the same
// name replaces the old one.
export function savePreset(plugin, name) {
  const id = plugin.constructor.id, data = all();
  const state = plugin.getState();
  for (const k of viewKeys(plugin)) delete state[k];
  const list = (data[id] || []).filter(p => p.name !== name);
  list.push({ name, state });
  data[id] = list;
  localStorage.setItem(KEY, JSON.stringify(data));
}

export function deletePreset(id, name) {
  const data = all();
  data[id] = (data[id] || []).filter(p => p.name !== name);
  localStorage.setItem(KEY, JSON.stringify(data));
}

// Load a preset's settings (or the defaults with null), keeping the view.
export function applyPreset(plugin, state) {
  const cur = plugin.getState(), view = {};
  for (const k of viewKeys(plugin)) if (k in cur) view[k] = cur[k];
  plugin.setState({ ...(state || {}), ...view });
  plugin.changed();
}
