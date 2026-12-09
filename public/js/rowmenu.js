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
  const e = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
  const read = () => { try { return JSON.parse(g.localStorage.getItem(HKEY)) || {}; } catch { return {}; } };
  const hidden = {
    map: tab => read()[tab] || {},
    // label null shows it again; the open tab redraws
    set(tab, key, label) {
      const all = read(), m = { ...all[tab] };
      if (label == null) delete m[key]; else m[key] = label;
      if (Object.keys(m).length) all[tab] = m; else delete all[tab];
      try { g.localStorage.setItem(HKEY, JSON.stringify(all)); } catch {}
      g.DevDockViews?.[g.DevDock?.tab]?.render?.();
    },
    showAll(tab) { Object.keys(hidden.map(tab)).forEach(k => hidden.set(tab, k, null)); },
    drop: (tab, list, keyOf) => { const m = hidden.map(tab); return list.filter(x => !(keyOf(x) in m)); },
    // the ⋯ item
    item: (tab, key, label) => `<div class="actions-divider"></div><button onclick="closeAllMenus();DevDockHidden.set(this.dataset.t,this.dataset.k,this.dataset.l)" data-t="${e(tab)}" data-k="${e(key)}" data-l="${e(label)}">Hide</button>`,
    // "N hidden" in the tab's bar: a native <details>, so Tab, Enter and Space work as they are
    control(tab) {
      const m = Object.entries(hidden.map(tab));
      return m.length ? `<details class="hidden-rows"><summary title="Rows you hid from this list">${m.length} hidden</summary><div class="hidden-pop">${m.map(([k, l]) =>
        `<div class="hidden-item"><span class="trunc" title="${e(l)}">${e(l)}</span><button class="link-btn" onclick="DevDockHidden.set(this.dataset.t,this.dataset.k,null)" data-t="${e(tab)}" data-k="${e(k)}">Show</button></div>`).join('')}
        <button class="link-btn hidden-all" onclick="DevDockHidden.showAll(this.dataset.t)" data-t="${e(tab)}">Show all</button></div></details>` : '';
    },
  };
  g.DevDockHidden = hidden;
  g.DevDockRow = { shq, rowMenu, hidden };
  if (typeof module !== 'undefined') module.exports = g.DevDockRow;
})(globalThis);
