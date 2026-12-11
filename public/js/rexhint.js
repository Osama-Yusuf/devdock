// Rex jumped but stayed on its last tab: Rex.app needs Remote Control to pick a tab for us.
(function (root) {
  let shown = false; // once per app launch
  const RexHint = {
    // settings.rexHintOff: "Don't show again", kept in DevDock's settings file
    take(result, settings) {
      if (shown || settings?.rexHintOff || result?.tab !== false || result.reason !== 'remote-control') return false;
      return (shown = true);
    },
    reset() { shown = false; }, // tests
    show(save) {
      const t = document.createElement('div');
      t.className = 'toast toast-info rex-hint';
      t.innerHTML = `<div>Opened Rex on its last tab. To land on the exact tab, turn on Remote Control in Rex: Settings &rsaquo; General &rsaquo; Remote Control.</div>
        <div class="rex-hint-sub">Optional: without it, DevDock still brings Rex up on its last tab.</div>
        <div class="rex-hint-btns"><button data-k="ok">Got it</button><button data-k="never">Don't show again</button></div>`;
      t.onclick = e => {
        const k = e.target.dataset?.k;
        if (!k) return;
        if (k === 'never') save();
        t.remove();
      };
      document.body.appendChild(t);
    },
  };
  if (typeof module === 'object') module.exports = RexHint; else root.RexHint = RexHint;
})(this);
