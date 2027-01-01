/**
 * What embed.js runs inside the practice tab. Each function is sent as its own source, so it must
 * not use anything outside itself.
 *
 * panelClient runs in an isolated world: only that world has the binding, so TradingView's own
 * scripts cannot call it. Never use a shadow root here: TradingView takes typing in an input inside
 * one as chart hotkeys. Everything else (pageReady, watchLayout, syncLines) runs in the main world
 * and reports nothing back but its return value.
 */

export function panelClient({ css, prefs, binding }, mountPanel) {
  window.__tvrp?.remove();
  // The panel of a program that died is still in the page.
  document.getElementById('tvrp')?.remove();
  document.getElementById('tvrp-style')?.remove();

  const LOST = '背景程式沒有回應，請再雙擊一次「重播練習」。';
  const node = (tag, id, text) => {
    const n = document.createElement(tag);
    if (id) n.id = id;
    if (text) n.textContent = text;
    return n;
  };
  const style = node('style', 'tvrp-style');
  // all:revert keeps TradingView's own element styles out; every rule is under #tvrp.
  style.textContent = '#tvrp,#tvrp *{all:revert}\n' + css + `
#tvrp{box-sizing:border-box;position:fixed;z-index:150;display:flex;flex-direction:column;background:var(--bg);border:1px solid var(--line);border-radius:10px;box-shadow:0 6px 24px rgba(0,0,0,.35);overflow:hidden}
#tvrp #tvrp-head{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:6px 8px;cursor:move;user-select:none;touch-action:none;border-bottom:1px solid var(--line)}
#tvrp #tvrp-title{flex:1;font-weight:600}
#tvrp #tvrp-head button{padding:2px 8px;font-size:12px}
#tvrp #tvrp-body{overflow:auto;overscroll-behavior:contain;padding:12px;min-height:0}
#tvrp.collapsed #tvrp-body{display:none}#tvrp.collapsed #tvrp-head{border-bottom:0}`;
  const box = node('div', 'tvrp');
  const head = node('div', 'tvrp-head');
  const body = node('div', 'tvrp-body', '載入中…');
  const fold = node('button', 'tvrp-fold');
  const close = node('button', 'tvrp-close', '關閉面板');
  head.append(node('span', 'tvrp-title', '重播練習'), fold, close);
  box.append(head, body);
  document.head.append(style);
  document.body.append(box);

  const pending = new Map();
  let seq = 0;
  const api = (name, data) => new Promise(resolve => {
    const id = ++seq;
    const timer = setTimeout(() => { pending.delete(id); resolve({ ok: false, data: { error: LOST } }); }, 5000);
    pending.set(id, { resolve, timer });
    window[binding](JSON.stringify({ id, n: name, b: data }));
  });

  const pos = { right: prefs.right, top: prefs.top, collapsed: !!prefs.collapsed };
  const save = () => api('prefs', { right: pos.right, top: pos.top, collapsed: pos.collapsed });
  const rectOf = selector => {
    const r = document.querySelector(selector)?.getBoundingClientRect();
    return r && r.width > 0 && r.height > 0 ? r : null;
  };
  // The right end of the charts: the panel never covers the toolbar or the order panel.
  function bounds() {
    const center = rectOf('.layout__area--center');
    let edge = center ? center.right : window.innerWidth - 45;
    for (const selector of ['.layout__area--right', '[data-name="order-panel"]', '[data-name="order-dialog"]']) {
      const r = rectOf(selector);
      // A floating order window in the left half is not the right-hand panel.
      if (r && r.height > 100 && r.left + r.width / 2 > window.innerWidth / 2 && r.left < edge) edge = r.left;
    }
    return { edge, top: center ? center.top : 40 };
  }
  const clamp = (v, max) => Math.max(0, Math.min(v, Math.max(0, max)));
  let shown = { right: 0, top: 0, edge: 0 };
  function place() {
    const { edge, top: chartTop } = bounds();
    box.classList.toggle('collapsed', pos.collapsed);
    fold.textContent = pos.collapsed ? '展開' : '收合';
    // Never wider than what is left of the order panel.
    const width = Math.max(0, Math.min(pos.collapsed ? 230 : 320, edge));
    box.style.width = `${width}px`;
    // Default: inside the top right corner, left of the price scale, so the newest bars stay in view
    // as far as a panel there can.
    const right = clamp(pos.right ?? 70, edge - width);
    const top = clamp(pos.top ?? chartTop + 40, window.innerHeight - 40);
    shown = { right, top, edge };
    box.style.left = `${edge - right - width}px`;
    box.style.top = `${top}px`;
    box.style.maxHeight = `${window.innerHeight - top - 8}px`;
  }
  const theme = () => {
    const c = document.documentElement.classList;
    box.classList.toggle('dark', c.contains('theme-dark') || (!c.contains('theme-light') && matchMedia('(prefers-color-scheme: dark)').matches));
  };
  let queued = false;
  const later = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; place(); });
  };
  const resize = new ResizeObserver(later);
  const center = document.querySelector('.layout__area--center');
  if (center) resize.observe(center);
  const added = new MutationObserver(later);
  added.observe(document.body, { childList: true, subtree: true });
  const themed = new MutationObserver(theme);
  themed.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  window.addEventListener('resize', later);

  // Nothing done on the panel reaches the chart. Releases still do, so a chart drag can end here.
  for (const type of ['wheel', 'pointerdown', 'mousedown', 'dblclick', 'contextmenu', 'touchstart'])
    box.addEventListener(type, e => e.stopPropagation());

  let drag = null;
  head.addEventListener('pointerdown', e => {
    if (!e.isTrusted || e.button !== 0 || e.target.closest('button')) return;
    e.preventDefault();
    head.setPointerCapture(e.pointerId);
    drag = { x: e.clientX, y: e.clientY, right: shown.right, top: shown.top };
  });
  head.addEventListener('pointermove', e => {
    if (!drag) return;
    pos.right = clamp(drag.right - (e.clientX - drag.x), shown.edge - box.offsetWidth);
    pos.top = clamp(drag.top + (e.clientY - drag.y), window.innerHeight - 40);
    place();
  });
  const drop = () => { if (drag) { drag = null; save(); } };
  head.addEventListener('pointerup', drop);
  head.addEventListener('pointercancel', drop);
  fold.onclick = e => { if (!e.isTrusted) return; pos.collapsed = !pos.collapsed; place(); save(); };
  close.onclick = e => {
    if (!e.isTrusted) return;
    close.disabled = true;
    close.textContent = '關閉中…';
    // No answer: the program is gone, so the panel takes itself out.
    api('close', {}).then(r => { if (!r.ok) window.__tvrp?.remove(); });
  };

  let recheck = () => { window[binding](JSON.stringify({ id: ++seq, n: 'recheck' })); };
  document.addEventListener('tvrp-recheck', recheck);

  theme();
  place();
  const ui = mountPanel(body, { api, lost: LOST });
  window.__tvrp = {
    ack: id => clearTimeout(pending.get(id)?.timer),
    reply: (id, result) => { const p = pending.get(id); if (p) { pending.delete(id); clearTimeout(p.timer); p.resolve(result); } },
    update: view => { ui.update(view); later(); },
    remove() {
      for (const o of [resize, added, themed]) o.disconnect();
      window.removeEventListener('resize', later);
      document.removeEventListener('tvrp-recheck', recheck);
      for (const p of pending.values()) clearTimeout(p.timer);
      box.remove();
      style.remove();
      window.__tvrp = null;
    },
  };
  return true;
}

// Waits, without polling, until the layout and both charts' bars can be read; the chart redraws
// the DOM as it loads. Another layout than `want` is reported at once (it need not have two charts).
// Resolves with what is there after `ms` at the latest.
export function pageReady(ms, want) {
  const read = () => {
    let uid = null, name = '', charts = false;
    try {
      const m = window.TradingViewApi._chartWidgetCollection.metaInfo;
      uid = m.uid.value();
      name = m.name.value() || '';
    } catch { /* not loaded yet */ }
    try {
      charts = [0, 1].every(i => {
        const bars = window.TradingViewApi.chart(i)._chartWidget.model().model().mainSeries().bars();
        return !!bars.valueAt(bars.lastIndex());
      });
    } catch { /* not loaded yet */ }
    return { uid, name, charts };
  };
  const settled = s => !!s.uid && (s.uid !== want || s.charts);
  return new Promise(done => {
    let now = read();
    if (settled(now)) return done(now);
    let timer = null;
    const finish = () => { clearTimeout(timer); observer.disconnect(); done(now); };
    const observer = new MutationObserver(() => { now = read(); if (settled(now)) finish(); });
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
    timer = setTimeout(() => { now = read(); finish(); }, ms);
  });
}

// Tells the panel when the tab's loaded layout changes (no navigation needed for that). The event
// carries nothing: the program reads the layout itself.
export function watchLayout() {
  if (window.__tvrpWatch) return true;
  const uid = window.TradingViewApi._chartWidgetCollection.metaInfo.uid;
  let last = uid.value();
  const check = () => {
    const now = uid.value();
    if (now === last) return;
    last = now;
    document.dispatchEvent(new CustomEvent('tvrp-recheck'));
  };
  uid.subscribe?.(check);
  const title = document.querySelector('title');
  if (title) new MutationObserver(check).observe(title, { childList: true, characterData: true, subtree: true });
  window.__tvrpWatch = true;
  return true;
}

/**
 * Makes the practice layout show exactly the lines of `want` ({ key, symbol, pivot, stop }, or null
 * for none). Only ids this created are ever removed; the lines are not saved with the layout.
 */
export async function syncLines(want, layoutId, protection) {
  const api = window.TradingViewApi;
  const m = api._chartWidgetCollection.metaInfo;
  const uid = m.uid.value(), name = m.name.value() || '';
  // Another layout: our unsaved lines went with the practice one, and this one is not ours to touch.
  if (uid !== layoutId || protection.ids.includes(uid) || protection.patterns.some(p => new RegExp(p, 'i').test(name))) return 0;
  const bare = s => String(s).split(':').pop().toUpperCase();
  const symbol = i => { try { return api.chart(i).symbol(); } catch { return ''; } };
  const key = want && [want.key, want.pivot, want.stop, symbol(0), symbol(1)].join('|');
  const old = window.__tvrpLines;
  if (old && want && old.key === key) return old.ids.length;
  for (const [i, id] of old?.ids || []) {
    try { api.chart(i).removeEntity(id, { disableUndo: true }); } catch { /* already gone */ }
  }
  window.__tvrpLines = null;
  if (!want) return 0;
  const lines = window.__tvrpLines = { key: null, ids: [] };
  for (const i of [0, 1]) {
    try {
      const chart = api.chart(i);
      if (bare(chart.symbol()) !== bare(want.symbol)) continue;
      const bars = chart._chartWidget.model().model().mainSeries().bars();
      const time = bars.valueAt(bars.lastIndex())[0];
      for (const [price, label, color] of [[want.pivot, '樞紐', '#2962ff'], [want.stop, '停損', '#f23645']]) {
        const id = await chart.createShape({ time, price }, {
          shape: 'horizontal_line', text: `${label} ${Math.round(price * 100) / 100}`,
          lock: true, disableSelection: true, disableSave: true, disableUndo: true,
          overrides: { linecolor: color, textcolor: color, linewidth: 2, linestyle: 2, showLabel: true, horzLabelsAlign: 'left', vertLabelsAlign: 'top' },
        });
        if (id) lines.ids.push([i, id]);
      }
    } catch { /* a line that cannot be drawn must not stop the practice */ }
  }
  if (lines.ids.length === 4) lines.key = key; // otherwise the next sync draws them again
  return lines.ids.length;
}
