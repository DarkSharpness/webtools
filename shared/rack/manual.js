// A plugin's manual in a modal dialog: the "i" button in a rack card's
// header opens it when the plugin class has `static manual` (an HTML string,
// from the plugin's *-manual.js). Escape, the close button or a click
// outside the dialog closes it.
import { el } from '../dom.js';
import { iconButton } from '../icons.js';

export function openManual(title, html) {
  document.querySelector('.manual-back')?.remove();
  const back = el('div', 'manual-back');
  const box = el('div', 'manual');
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-modal', 'true');
  box.setAttribute('aria-label', title + ' 说明');
  const head = el('div', 'manual-head');
  const close = iconButton('close', '关闭');
  head.append(el('h2', null, title + ' · 说明'), close);
  const body = el('div', 'manual-body');
  body.innerHTML = html; // our own static text
  box.append(head, body);
  back.append(box);
  document.body.append(back);
  // The page must not scroll behind it, but hiding its overflow would take
  // the scrollbar away and shift everything: the wheel and touch scrolling
  // are stopped outside the text instead, and the text does not hand its
  // scrolling on to the page at its ends (overscroll-behavior in rack.css).
  const stop = e => { if (!body.contains(e.target) || body.scrollHeight <= body.clientHeight) e.preventDefault(); };
  back.addEventListener('wheel', stop, { passive: false });
  back.addEventListener('touchmove', stop, { passive: false });
  const done = () => {
    back.remove();
    removeEventListener('keydown', esc, true);
  };
  const esc = e => { if (e.key === 'Escape') { e.stopPropagation(); done(); } };
  close.onclick = done;
  back.addEventListener('pointerdown', e => { if (e.target === back) done(); });
  addEventListener('keydown', esc, true);
  close.focus();
}
