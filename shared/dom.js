// Small DOM helpers.

export function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// Map element ids to elements: byIds(['a', 'b']) -> { a: <#a>, b: <#b> }.
export function byIds(ids) {
  const out = {};
  for (const id of ids) out[id] = document.getElementById(id);
  return out;
}
