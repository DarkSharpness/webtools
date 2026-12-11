// Small line icons (24x24, stroked in currentColor) as inline SVG elements.
const PATHS = {
  power: 'M12 3v8 M6.3 6.8a8 8 0 1 0 11.4 0',
  headphones: 'M4 15v-3a8 8 0 0 1 16 0v3 M4 15h3v5H5a1 1 0 0 1-1-1z M20 15h-3v5h2a1 1 0 0 0 1-1z',
  close: 'M6 6l12 12 M18 6L6 18',
  info: 'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18z M12 11v6 M12 7.6v.4',
  gear: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z M19 12l2-1-1-3-2.3.3-1.4-1.4L16.6 4l-3-1-1 2h-1.2l-1-2-3 1 .3 2.3-1.4 1.4L4 7.4l-1 3 2 1v1.2l-2 1 1 3 2.3-.3 1.4 1.4L7.4 20l3 1 1-2h1.2l1 2 3-1-.3-2.3 1.4-1.4 2.3.3 1-3-2-1z',
  link: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1 M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1',
  up: 'M12 19V5 M6 11l6-6 6 6',
  down: 'M12 5v14 M6 13l6 6 6-6',
  left: 'M15 6l-6 6 6 6',
  right: 'M9 6l6 6-6 6',
  expand: 'M6 9l6 6 6-6',
  // filter shapes (EQ band types)
  bell: 'M2 17h5c3 0 3-10 5-10s2 10 5 10h5',
  lowshelf: 'M2 8h5c5 0 5 8 10 8h5',
  highshelf: 'M2 16h5c5 0 5-8 10-8h5',
  lowcut: 'M4 21c2-10 4-13 9-13h9',
  highcut: 'M2 8h9c5 0 7 3 9 13',
  notch: 'M2 8h7c2 0 2 12 3 12s1-12 3-12h7',
  bandpass: 'M3 21c2-9 4-13 9-13s7 4 9 13',
  tiltshelf: 'M2 17h4c6 0 6-10 12-10h4 M12 9v6',
  flattilt: 'M3 19L21 5',
  dynamic: 'M2 12h4l3-7 4 14 3-7h6',
  undo: 'M9 14L4 9l5-5 M4 9h10.5a5.5 5.5 0 0 1 0 11H11',
  redo: 'M15 14l5-5-5-5 M20 9H9.5a5.5 5.5 0 0 0 0 11H13',
};

export function icon(name) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(NS, 'path');
  p.setAttribute('d', PATHS[name]);
  svg.appendChild(p);
  return svg;
}

// A button showing an icon, with `title` as its tooltip and accessible name.
export function iconButton(name, title, cls = '') {
  const b = document.createElement('button');
  b.className = 'icon-btn' + (cls ? ' ' + cls : '');
  b.title = title;
  b.setAttribute('aria-label', title);
  b.appendChild(icon(name));
  return b;
}
