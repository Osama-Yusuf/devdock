// Storage → Duplicates (sources/dupes.rs): files in your home folder with the same bytes, from the
// map's scan. Each group keeps one copy (the oldest, unless you pick another); the rest you pick
// go to the Trash, and the server never takes a group's last copy.
(function () {
  let st = null, el = null, timer = null, lastAt = 0;
  const picks = new Set();
  const fmt = b => b >= 1e9 ? `${(b / 1e9).toFixed(b >= 1e10 ? 0 : 1)} GB` : b >= 1e6 ? `${Math.round(b / 1e6)} MB` : b >= 1e3 ? `${Math.round(b / 1e3)} KB` : `${b} B`;
  const tilde = p => window.tildify ? tildify(p) : p;
  const base = p => p.slice(p.lastIndexOf('/') + 1);
  const dir = p => tilde(p.slice(0, p.lastIndexOf('/')));
  const date = t => new Date(t).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  const svg = d => `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
  const I = {
    copy: svg('<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>'),
    trash: svg('<polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6m5 0V4a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v2"/>'),
    eye: svg('<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>'),
  };
  const reviewer = () => { const d = DevDock.sourceData.agents, l = d?.enabled ? d.agents.filter(x => x.installed) : []; return l.find(x => x.id === 'claude') || l[0]; };
  const pickedSize = () => (st?.groups || []).reduce((s, g) => s + g.files.filter(f => picks.has(f.path)).length * g.size, 0);

  // a new search: every copy but the oldest. After that, each group always keeps at least one
  function defaults() {
    if (st.running) return;
    if (st.at !== lastAt) { lastAt = st.at; picks.clear(); for (const g of st.groups) g.files.slice(1).forEach(f => picks.add(f.path)); }
    for (const g of st.groups) if (g.files.every(f => picks.has(f.path))) picks.delete(g.files[0].path);
  }

  async function poll(start) {
    clearTimeout(timer);
    const r = await sourceAction('storage', 'dupes', start ? { start: true } : {});
    if (!r) { if (st?.running && el?.isConnected) timer = setTimeout(() => poll(), 2000); return paint(); } // a blip mid-run: keep asking
    st = r; defaults(); paint();
    if (r.running && el?.isConnected) timer = setTimeout(() => poll(), 500);
  }

  function paint() {
    if (!el) return;
    if (!st || (!st.at && !st.running)) {
      el.innerHTML = emptyHero({ title: 'Find files you have twice', icon: I.copy,
        text: "Compares files of 1 MB or more in your home folder, byte for byte. Library, hidden folders, app bundles and code projects are left out. Uses the map's last scan.",
        act: ['Find duplicates', 'DevDockDupes.find()'] });
      return;
    }
    if (st.running) {
      const k = st.total ? st.done / st.total : 0;
      el.innerHTML = `<div class="un-loading"><span class="un-spin"></span><b>Comparing files…</b><span>${st.total ? `${fmt(st.done)} of ${fmt(st.total)} read` : 'Grouping files by size'}</span><i class="dp-prog"><i style="width:${(k * 100).toFixed(1)}%"></i></i></div>`;
      return;
    }
    const q = (document.getElementById('searchInput')?.value || '').trim().toLowerCase();
    const shown = st.groups.filter(g => !q || g.files.some(f => f.path.toLowerCase().includes(q)));
    const waste = st.groups.reduce((s, g) => s + g.size * (g.files.length - 1), 0), n = pickedSize(), np = [...picks].filter(p => st.groups.some(g => g.files.some(f => f.path === p))).length;
    el.innerHTML = `
      <div class="un-head">
        <div class="un-sum">${st.groups.length ? `<b>${st.groups.length} file${st.groups.length === 1 ? '' : 's'}</b> you have more than once<span> · ${fmt(waste)} in extra copies</span>` : '<b>No duplicates</b><span> · nothing of 1 MB or more you have twice</span>'}</div>
        <button class="hbtn un-refresh" data-dp="find" style="margin-left:auto" title="Compare again, from the map's last scan">Find again</button>
        ${np ? `<button class="st-go dp-go" data-dp="review">${I.trash}<span>Trash ${np} cop${np === 1 ? 'y' : 'ies'} · ${fmt(n)}</span></button>` : ''}
      </div>
      ${shown.length ? `<div class="dp-list">${shown.map(g => {
        const left = g.files.filter(f => !picks.has(f.path)).length;
        return `<div class="dp-g" data-g="${esc(g.id)}">
          <div class="dp-gh">${I.copy}<b>${esc(base(g.files[0].path))}</b><span>${g.files.length} copies of ${fmt(g.size)}</span><em>${fmt(g.size * (g.files.length - 1))} extra</em></div>
          ${g.files.map(f => {
            const on = picks.has(f.path), last = !on && left === 1;
            return `<label class="dp-f${on ? ' on' : ''}"><input type="checkbox" data-dp-pick="${esc(f.path)}" ${on ? 'checked' : ''} ${last ? 'disabled title="The copy you keep: pick another to keep first"' : ''} aria-label="Trash ${esc(tilde(f.path))}">
              <span class="dp-p"><b>${esc(base(f.path))}</b><span title="${esc(f.path)}">${esc(dir(f.path))}</span></span>
              <span class="dp-d">${on ? '<em class="dp-out">To the Trash</em>' : '<em class="dp-keep">Keeps</em>'}${date(f.mtime)}</span>
              <button class="dp-eye" data-dp="reveal" data-v="${esc(f.path)}" title="Show in Finder" aria-label="Show in Finder">${I.eye}</button></label>`;
          }).join('')}</div>`;
      }).join('')}</div>` : st.groups.length ? emptyMatch('duplicates') : ''}`;
  }

  function review() {
    if (document.querySelector('.st-review-ov')) return;
    const rows = st.groups.flatMap(g => g.files.filter(f => picks.has(f.path)).map(f => ({ g, f, keep: g.files.find(x => !picks.has(x.path)) }))).filter(r => r.keep);
    if (!rows.length) return;
    const total = rows.reduce((s, r) => s + r.g.size, 0), r0 = reviewer();
    const ov = document.createElement('div');
    ov.className = 'st-review-ov';
    ov.innerHTML = `<div class="st-review un-review" role="dialog" aria-modal="true" aria-label="Trash duplicates">
      <div class="un-rv-head"><span class="un-ico un-ico-none">${I.copy}</span><div><h3>Trash ${rows.length} extra cop${rows.length === 1 ? 'y' : 'ies'}</h3><span>One of each stays where it is</span></div><b class="un-rv-total" id="dpTotal">${fmt(total)}</b></div>
      <div class="st-plan"><ul>${rows.map(({ g, f, keep }) => `<li data-path="${esc(f.path)}"><span class="un-lp"><span class="st-plan-p" title="${esc(f.path)}">${esc(tilde(f.path))}</span><em>Same as ${esc(tilde(keep.path))}, which stays</em></span><b>${fmt(g.size)}</b></li>`).join('')}</ul></div>
      <p class="st-fine">Each copy is checked again, byte for byte, right before it moves: one that changed since, or whose kept copy is gone, stays. Everything goes to the Trash: Put Back undoes it.</p>
      <div class="st-review-btns">${r0 ? `<button class="sel-ask ask-${esc(r0.id)} st-ask" id="dpAsk" title="${esc(r0.label)} looks at each copy and the one that stays, and flags anything that isn't safe to trash. Read-only.">${window.DevDockGlyph?.(r0.id) || ''}<span>Ask ${esc(r0.label)}</span></button>` : ''}<button class="hbtn" id="dpCancel">Cancel</button><button class="st-go" id="dpGo">Move to the Trash · ${fmt(total)}</button></div>
    </div>`;
    document.body.appendChild(ov);
    requestAnimationFrame(() => ov.classList.add('in'));
    const $ = s => ov.querySelector(s);
    const close = () => { if (ov.dataset.running) return; ov.classList.remove('in'); setTimeout(() => ov.remove(), 200); document.removeEventListener('keydown', key); };
    const key = e => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', key);
    ov.addEventListener('click', e => { if (e.target === ov) close(); });
    $('#dpCancel').onclick = close;
    if ($('#dpAsk')) $('#dpAsk').onclick = async () => {
      const top = [...rows].sort((a, b) => b.g.size - a.g.size).slice(0, 40); // the agent takes 40 items
      const request = `DevDock is about to move these duplicate files to the Trash. Each has the same bytes as the copy listed as "kept", which stays where it is${rows.length > top.length ? ` (the ${top.length} biggest of ${rows.length} shown)` : ''}. Check each and tell me if trashing it could break something: a file an app or project expects at that path, or a copy that's the one in the right place while the kept one is the stray. Say plainly which are fine.`;
      $('#dpAsk').disabled = true;
      const res = await sourceAction('agents', 'start', { agent: r0.id, request, readOnly: true, cwd: '',
        items: top.map(({ g, f, keep }) => ({ kind: 'file', name: tilde(f.path), facts: { path: f.path, size: fmt(g.size), kept: keep.path, modified: date(f.mtime) } })) });
      if ($('#dpAsk')) $('#dpAsk').disabled = false;
      if (!res) return;
      close();
      window.DevDockAgents?.show(res.id, { agent: r0.id, label: r0.label, request, readOnly: true });
    };
    $('#dpGo').onclick = async () => {
      ov.dataset.running = '1';
      $('.st-review-btns').innerHTML = '<span class="st-running">Checking and moving…</span>';
      const r = await sourceAction('storage', 'dupesTrash', { paths: rows.map(x => x.f.path) });
      delete ov.dataset.running;
      const moved = new Set(r?.moved.map(m => m.path) || []), bad = new Map(r?.failed.map(f => [f.path, f.error]) || []);
      ov.querySelectorAll('li').forEach(x => {
        const p = x.dataset.path;
        if (moved.has(p)) x.classList.add('done');
        else { x.classList.add(r ? 'failed' : 'kept'); if (bad.has(p)) x.querySelector('em').textContent = bad.get(p); }
      });
      $('#dpTotal').textContent = fmt(r ? r.moved.reduce((s, m) => s + m.size, 0) : 0);
      $('.un-rv-head h3').textContent = r ? `${r.moved.length} cop${r.moved.length === 1 ? 'y is' : 'ies are'} in the Trash` : "Nothing moved";
      $('.st-review-btns').innerHTML = `${r?.failed.length ? `<span class="st-fail">${r.failed.length} stayed: see why above</span>` : ''}<button class="st-go" id="dpDone">Done</button>`;
      $('#dpDone').onclick = close; $('#dpDone').focus();
      moved.forEach(p => picks.delete(p));
      poll();
    };
    $('#dpGo').focus();
  }

  function onClick(e) {
    const b = e.target.closest('[data-dp]');
    if (!b) return;
    e.preventDefault();
    const { dp, v } = b.dataset;
    if (dp === 'find') poll(true);
    else if (dp === 'review') review();
    else if (dp === 'reveal') sourceAction('storage', 'dupesReveal', { path: v });
  }
  function onChange(e) {
    const p = e.target.dataset.dpPick;
    if (p == null) return;
    e.target.checked ? picks.add(p) : picks.delete(p);
    paint();
  }

  window.DevDockDupes = {
    show(host) {
      if (el !== host) { el = host; el.addEventListener('click', onClick); el.addEventListener('change', onChange); }
      st ? paint() : poll();
    },
    find() { poll(true); },
    search() { if (st) paint(); },
  };
})();
