// Rack UI: one card per slot (collapse, move, bypass, remove, plugin UI,
// output meter on the right) and an "add effect" picker. Rebuilds itself
// when the chain's structure changes. A collapsed card is only its header:
// its plugin UI is not mounted and its meter not drawn (no drawing, no FFTs).
import { el } from '../dom.js';
import { meter } from './meter.js';
import { openManual } from './manual.js';
import { iconButton } from '../icons.js';
import { promptText } from '../controls.js';
import { presetsOf, savePreset, deletePreset, applyPreset } from './presets.js';

export function mountRack(rack, root) {
  const list = el('div', 'rack-slots');
  const add = el('select', 'rack-add');
  const reset = () => {
    add.replaceChildren(el('option', null, '＋ 添加效果…'));
    add.firstChild.value = '';
    for (const [id, P] of Object.entries(rack.registry)) {
      const o = el('option', null, P.label);
      o.value = id;
      add.appendChild(o);
    }
  };
  reset();
  add.onchange = () => {
    if (add.value) {
      rack.add(add.value);
      render();
    }
    add.value = '';
  };
  root.append(list, add);

  // One animation loop drives all meters.
  let meters = [];
  const tick = now => {
    for (const m of meters) m.frame(now);
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);

  // Ctrl/Cmd+Z undoes, Ctrl+Y or Ctrl+Shift+Z redoes, in the card used last
  // (not while typing in a field, which has its own).
  let active = null;
  addEventListener('keydown', e => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k !== 'z' && k !== 'y') return;
    if (e.target.closest?.('input, textarea, select, [contenteditable]')) return;
    if (!active || !rack.slots.includes(active)) return;
    e.preventDefault();
    const done = k === 'y' || e.shiftKey ? active.history.redo() : active.history.undo();
    if (done) after(active);
  });
  // After an undo or redo: a plugin whose setState updates its own UI
  // (static liveState) keeps it as it is (selection, open panels); others
  // are rebuilt.
  const after = slot => { if (!slot.plugin.constructor.liveState) render(); };

  function render() {
    // Keep the page height while the cards are rebuilt: plugins measure
    // their layout on mount, and an emptied list would shrink the page and
    // clamp the scroll (a click on 旁路 jumped to the top).
    list.style.minHeight = list.offsetHeight + 'px';
    // (released after the plugins' resize observers have sized them)
    requestAnimationFrame(() => requestAnimationFrame(() => { list.style.minHeight = ''; }));
    for (const s of rack.slots) s.plugin.unmount();
    list.replaceChildren();
    meters = [];
    if (!rack.slots.length) list.appendChild(el('div', 'rack-empty', '机架是空的：从下方添加效果。'));
    rack.slots.forEach((slot, i) => {
      const card = el('section', 'panel rack-slot' + (slot.bypass ? ' bypassed' : '') + (slot.collapsed ? ' collapsed' : ''));
      const head = el('div', 'rack-head');
      const btn = (text, title, fn, cls) => {
        const b = el('button', cls, text);
        b.title = title;
        b.onclick = () => { fn(); render(); };
        return b;
      };
      const ibtn = (name, title, fn) => {
        const b = iconButton(name, title);
        b.onclick = () => { fn(); render(); };
        return b;
      };
      const up = ibtn('up', '上移', () => rack.move(i, i - 1));
      const down = ibtn('down', '下移', () => rack.move(i, i + 1));
      up.disabled = i === 0;
      down.disabled = i === rack.slots.length - 1;
      const fold = ibtn(slot.collapsed ? 'right' : 'expand', slot.collapsed ? '展开' : '折叠（收起界面，也不再绘制）',
        () => rack.setCollapsed(i, !slot.collapsed));
      fold.classList.add('rack-fold');
      // undo / redo for this plugin (Ctrl+Z / Ctrl+Y on the card last used)
      const hist = slot.history;
      const undo = iconButton('undo', '撤销（Ctrl+Z）'), redo = iconButton('redo', '重做（Ctrl+Y 或 Ctrl+Shift+Z）');
      undo.onclick = () => { active = slot; if (hist.undo()) after(slot); };
      redo.onclick = () => { active = slot; if (hist.redo()) after(slot); };
      const sync = () => { undo.disabled = !hist.canUndo; redo.disabled = !hist.canRedo; };
      hist.onupdate = sync;
      sync();
      const histBox = el('span', 'rack-hist');
      histBox.append(undo, redo);
      card.addEventListener('pointerdown', () => { active = slot; }, true);
      head.append(
        fold,
        el('span', 'rack-idx', String(i + 1)),
        el('h2', 'rack-name', slot.plugin.constructor.label),
        ...(slot.plugin.constructor.manual ? [manualButton(slot.plugin.constructor)] : []),
        presetControls(slot),
        histBox,
        up, down,
        btn(slot.bypass ? '已旁路' : '旁路', '旁路：暂时跳过这个效果', () => rack.setBypass(i, !slot.bypass),
          'rack-bypass' + (slot.bypass ? ' on' : '')),
        ibtn('close', '移除', () => rack.remove(i)),
      );
      card.append(head);
      list.appendChild(card);
      if (slot.collapsed) return;
      const body = el('div', 'rack-body');
      const m = meter(slot.meter);
      meters.push(m);
      const row = el('div', 'rack-row');
      row.append(body, m.el);
      card.append(row);
      slot.plugin.mount(body);
    });
  }

  // "i": the plugin's manual in a dialog
  function manualButton(P) {
    const b = iconButton('info', '使用说明', 'rack-info');
    b.onclick = () => openManual(P.label, P.manual);
    return b;
  }

  // Preset menu for a slot: the defaults, then the saved presets of this
  // plugin type; "存为…" saves the current settings by name, "删除" removes
  // the preset shown (the menu shows the one last loaded in this card).
  function presetControls(slot) {
    const P = slot.plugin.constructor;
    const sel = el('select', 'rack-preset');
    sel.title = '预设：载入保存的设置（显示相关的设置如图高、显示范围不变）';
    sel.append(el('option', null, '预设…'), el('option', null, '默认设置'));
    sel.options[0].value = '';
    sel.options[1].value = '\u0000default';
    for (const p of presetsOf(P.id)) {
      const o = el('option', null, p.name);
      o.value = p.name;
      sel.appendChild(o);
    }
    sel.value = slot.preset && presetsOf(P.id).some(p => p.name === slot.preset) ? slot.preset : '';
    sel.onchange = () => {
      const v = sel.value;
      if (!v) return;
      if (v === '\u0000default') {
        applyPreset(slot.plugin, null);
        slot.preset = null;
      } else {
        applyPreset(slot.plugin, presetsOf(P.id).find(p => p.name === v).state);
        slot.preset = v;
      }
      render();
    };
    const save = el('button', 'rack-small', '存为…');
    save.title = '把当前设置存为' + P.label + '预设（同名覆盖）';
    save.onclick = () => promptText(save, slot.preset || '', {
      placeholder: '预设名称',
      onCommit: name => {
        savePreset(slot.plugin, name);
        slot.preset = name;
        render();
      },
    });
    const del = el('button', 'rack-small', '删除');
    del.title = '删除这个预设';
    del.hidden = !sel.value;
    del.onclick = () => {
      deletePreset(P.id, sel.value);
      slot.preset = null;
      render();
    };
    const box = el('span', 'rack-presets');
    box.append(sel, save, del);
    return box;
  }

  render();
  return { render };
}
