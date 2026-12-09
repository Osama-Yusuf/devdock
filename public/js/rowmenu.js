// Shared by the views: the hover ⋯ row menu (opened by toggleActionsMenu in dashboard.js) and shell quoting.
(function (g) {
  const shq = a => /^[\w@%+=:,./-]+$/.test(String(a)) ? String(a) : `'${String(a).replace(/'/g, `'\\''`)}'`;
  // items: button markup; '' when there are none
  const rowMenu = (id, items) => {
    items = [].concat(items).filter(Boolean).join('');
    return items ? `<button class="actions-trigger" aria-label="Actions" onclick="event.stopPropagation();toggleActionsMenu('${id}',this)">⋯</button><div class="actions-menu" id="menu-${id}">${items}</div>` : '';
  };
  // Rows hidden from a tab's list, per tab: { tab: { key: label } }. View-only, like the other per-window view state.
  const HKEY = 'devdock:hidden';
  const e = s => g.esc(s); // dashboard.js
  const read = () => { try { return JSON.parse(g.localStorage.getItem(HKEY)) || {}; } catch { return {}; } };
  const write = (tab, m) => {
    const all = read();
    if (Object.keys(m).length) all[tab] = m; else delete all[tab];
    try { g.localStorage.setItem(HKEY, JSON.stringify(all)); } catch {}
  };
  const redraw = () => g.DevDockViews?.[g.DevDock?.tab]?.render?.();
  // the open "N hidden" list stays open across re-renders
  let openTab = null;
  g.document?.addEventListener?.('toggle', ev => { const d = ev.target; if (d.classList?.contains('hidden-rows')) openTab = d.open ? d.dataset.t : openTab === d.dataset.t ? null : openTab; }, true);
  // keys under `prefix` only: one tab can hold several scopes (k8s: context/namespace/kind/)
  const scoped = (tab, prefix = '') => Object.entries(read()[tab] || {}).filter(([k]) => k.startsWith(prefix));
  const hidden = {
    map: tab => read()[tab] || {},
    count: (tab, prefix) => scoped(tab, prefix).length,
    // label null shows it again; the open tab redraws
    set(tab, key, label) {
      const m = { ...hidden.map(tab) };
      if (label == null) delete m[key]; else m[key] = label;
      write(tab, m);
      redraw();
    },
    // one write, one render
    showAll(tab, prefix = '') {
      write(tab, Object.fromEntries(Object.entries(hidden.map(tab)).filter(([k]) => !k.startsWith(prefix))));
      redraw();
    },
    // after a fresh, complete list: forget hidden keys under `prefix` whose rows are gone. No render
    prune(tab, live, prefix = '') {
      const m = hidden.map(tab), keep = new Set(live);
      const gone = Object.keys(m).filter(k => k.startsWith(prefix) && !keep.has(k));
      if (!gone.length) return;
      gone.forEach(k => delete m[k]);
      write(tab, m);
    },
    drop: (tab, list, keyOf) => { const m = hidden.map(tab); return list.filter(x => !(keyOf(x) in m)); },
    // the ⋯ item
    item: (tab, key, label) => `<div class="actions-divider"></div><button onclick="closeAllMenus();DevDockHidden.set(this.dataset.t,this.dataset.k,this.dataset.l)" data-t="${e(tab)}" data-k="${e(key)}" data-l="${e(label)}">Hide</button>`,
    // "N hidden" in the tab's bar: a native <details>, so Tab, Enter and Space work as they are
    control(tab, prefix = '') {
      const m = scoped(tab, prefix), id = tab + '|' + prefix;
      return m.length ? `<details class="hidden-rows" data-t="${e(id)}"${openTab === id ? ' open' : ''}><summary title="Rows you hid from this list">${m.length} hidden</summary><div class="hidden-pop">${m.map(([k, l]) =>
        `<div class="hidden-item"><span class="trunc" title="${e(l)}">${e(l)}</span><button class="link-btn" onclick="DevDockHidden.set(this.dataset.t,this.dataset.k,null)" data-t="${e(tab)}" data-k="${e(k)}">Show</button></div>`).join('')}
        <button class="link-btn hidden-all" onclick="DevDockHidden.showAll(this.dataset.t,this.dataset.p)" data-t="${e(tab)}" data-p="${e(prefix)}">Show all</button></div></details>` : '';
    },
    // the list is empty only because of hides
    empty: (tab, n, prefix = '') => `<div class="empty-view">All ${n} are hidden. <button class="link-btn hidden-all" onclick="DevDockHidden.showAll(this.dataset.t,this.dataset.p)" data-t="${e(tab)}" data-p="${e(prefix)}">Show all</button></div>`,
  };
  g.DevDockHidden = hidden;
  g.DevDockRow = { shq, rowMenu, hidden };
  if (typeof module !== 'undefined') module.exports = g.DevDockRow;
})(globalThis);
