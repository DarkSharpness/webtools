// Per-tool settings in localStorage. All tools share one origin, so every
// key is namespaced as `webtools.<tool>.<version>`.

export function loadJSON(key, valid, ...legacyKeys) {
  for (const k of [key, ...legacyKeys]) {
    try {
      const v = JSON.parse(localStorage.getItem(k));
      if (v != null && valid(v)) return v;
    } catch (_) { /* ignore bad data */ }
  }
  return null;
}

export function saveJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (_) { /* storage full or disabled */ }
}
