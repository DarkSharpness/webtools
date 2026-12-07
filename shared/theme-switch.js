// Dark/light switch. Each page's <head> applies the saved theme (or the
// system preference) before first paint; this adds the switch buttons.
const KEY = 'webtools.theme';
const THEMES = [['nord-dark', '深色'], ['nord', '浅色']];

const box = document.createElement('div');
box.className = 'theme-switch';
for (const [id, name] of THEMES) {
  const b = document.createElement('button');
  b.textContent = name;
  b.classList.toggle('on', document.documentElement.dataset.theme === id);
  b.onclick = () => {
    document.documentElement.dataset.theme = id;
    localStorage.setItem(KEY, id);
    for (const x of box.children) x.classList.toggle('on', x === b);
  };
  box.appendChild(b);
}
document.body.appendChild(box);
