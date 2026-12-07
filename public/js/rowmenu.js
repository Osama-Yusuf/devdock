// Shared by the views: the hover ⋯ row menu (opened by toggleActionsMenu in dashboard.js) and shell quoting.
(function (g) {
  const shq = a => /^[\w@%+=:,./-]+$/.test(String(a)) ? String(a) : `'${String(a).replace(/'/g, `'\\''`)}'`;
  // items: button markup; '' when there are none
  const rowMenu = (id, items) => {
    items = [].concat(items).filter(Boolean).join('');
    return items ? `<button class="actions-trigger" aria-label="Actions" onclick="event.stopPropagation();toggleActionsMenu('${id}',this)">⋯</button><div class="actions-menu" id="menu-${id}">${items}</div>` : '';
  };
  g.DevDockRow = { shq, rowMenu };
  if (typeof module !== 'undefined') module.exports = g.DevDockRow;
})(globalThis);
