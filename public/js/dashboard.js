// ── DOM ───────────────────────────────────────────────────────────
    const $ = id => document.getElementById(id);
    const tableBody = $('tableBody');
    const countEl = $('count');
    const emptyStateEl = $('emptyState');
    const searchInput = $('searchInput');
    const runtimeFilter = $('runtimeFilter');
    const clearBtn = $('clearBtn');
    const resultInfo = $('resultInfo');
    const runtimePills = $('runtimePills');


    // View state survives refresh (per-window convenience, so localStorage)
    const VIEW_KEY = 'devdock:view';
    let savedView = {};
    try { savedView = JSON.parse(localStorage.getItem(VIEW_KEY)) || {}; } catch {}
    let sortColumn = savedView.sortColumn || 'port';
    let sortDirection = savedView.sortDirection || 'asc';
    // 'none' | 'project' | 'session' (older saves stored a boolean)
    // ?view=project|session|none deep-links a grouping
    let groupBy = new URLSearchParams(location.search).get('view') || savedView.groupBy || (savedView.groupByProject ? 'project' : 'none');
    const collapsedGroups = new Set(savedView.collapsed || []);

    function saveView() {
      try {
        localStorage.setItem(VIEW_KEY, JSON.stringify({
          sortColumn, sortDirection, groupBy, collapsed: [...collapsedGroups],
        }));
      } catch {}
    }

    // a tab's nav icon at any size, for views and onboarding
    window.tabIcon = (tab, size = 16) => (document.querySelector(`#tabs [data-tab="${tab}"] svg`)?.outerHTML || '')
      .replace(/width="16" height="16"/, `width="${size}" height="${size}"`);
    // bytes in decimal units, as Finder counts them; short drops the decimal
    window.fmtBytes = (b, short) => {
      if (!(b >= 1e3)) return `${Math.round(b || 0)} B`;
      const u = b >= 1e12 ? [1e12, 'TB'] : b >= 1e9 ? [1e9, 'GB'] : b >= 1e6 ? [1e6, 'MB'] : [1e3, 'KB'];
      const n = b / u[0];
      return `${n >= 100 || short || u[1] === 'KB' ? Math.round(n) : n.toFixed(1)} ${u[1]}`;
    };

    // A number that runs up (or down) to its new value: ease-out, after an optional delay. as() formats it;
    // without it the text is the rounded number. Unchanged or unknown values leave it alone.
    window.countTo = (el, to, as, delay = 0) => {
      if (!el || to === undefined || +el.dataset.v === to && el.dataset.v != null) return;
      const from = +(el.dataset.now ?? el.dataset.v ?? 0), t0 = performance.now() + delay;
      const put = v => { el.dataset.now = v; if (as) el.html = as(v); else Live.text(el, Math.round(v)); };
      el.dataset.v = to;
      cancelAnimationFrame(+el.dataset.raf);
      clearTimeout(+el.dataset.land);
      if (!matchMedia('(prefers-reduced-motion: no-preference)').matches) return put(to);
      const step = now => { const t = Math.min(1, Math.max(0, (now - t0) / 700)); put(from + (to - from) * (1 - Math.pow(1 - t, 4))); if (t < 1) el.dataset.raf = requestAnimationFrame(step); else delete el.dataset.raf; };
      el.dataset.raf = requestAnimationFrame(step);
      el.dataset.land = setTimeout(() => put(to), delay + 750); // frames stall in a hidden window: the value lands anyway
    };

    function esc(s) {
      return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    // ── Theme ────────────────────────────────────────────────────────
    // One atomic swap: dozens of elements transition color/background over 0.15–0.3s each, so a
    // switch used to ripple across the page at different speeds. Transitions off for the frame
    // the tokens change, then the canvases repaint once with the new colors.
    function setTheme(theme) {
      const root = document.documentElement;
      if (root.getAttribute('data-theme') !== theme) {
        root.classList.add('theme-switching');
        root.setAttribute('data-theme', theme);
        void root.offsetWidth; // apply the new colors with transitions still off
        requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove('theme-switching')));
        document.dispatchEvent(new Event('devdock:theme'));
      }
      const icon = $('themeIcon');
      if (theme === 'light') {
        icon.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9z"/></svg>';
      } else {
        icon.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>';
      }
    }

    $('themeToggle').addEventListener('click', async () => {
      const current = document.documentElement.getAttribute('data-theme') || 'dark';
      const next = current === 'dark' ? 'light' : 'dark';
      setTheme(next);
      await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ theme: next }),
      });
    });

    // ── Toast ─────────────────────────────────────────────────────────
    // key: reuse one toast instead of stacking (e.g. rapid auto-saves)
    function showToast(msg, type = 'success', key) {
      let t = key && document.querySelector(`.toast[data-key="${key}"]`);
      if (!t) {
        t = document.createElement('div');
        if (key) t.dataset.key = key;
        document.body.appendChild(t);
      }
      t.className = `toast toast-${type}`;
      t.textContent = msg;
      clearTimeout(t._timer);
      t._timer = setTimeout(() => t.remove(), 2500);
    }

    // A Rex jump that could not pick the tab (agents' Jump, Sessions' Show in Rex)
    window.rexHint = result => {
      if (!globalThis.RexHint?.take(result, currentSettings)) return;
      RexHint.show(() => {
        currentSettings.rexHintOff = true;
        if ($('rexHintToggle')) $('rexHintToggle').checked = false; // Settings may be open
        fetch('/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rexHintOff: true }) })
          .then(r => { if (!r.ok) throw 0; }).catch(() => showToast('Could not save that', 'warn'));
      });
    };

    // ── Kill / Restart ───────────────────────────────────────────────
    async function killPids(ports, message) {
      closeAllMenus();
      const starts = new Map(ports.map(p => [String(p.pid), p.startedAt]));
      const pids = [...starts.keys()];
      if (!pids.length) return false;
      if (!await confirmDialog(message, `PID${pids.length > 1 ? 's' : ''} ${pids.join(', ')}`)) return false;
      const results = await Promise.all(pids.map(pid =>
        signalPort('kill', pid, starts.get(pid)).then(r => r.ok).catch(() => false)));
      const failed = results.filter(ok => !ok).length;
      if (failed) showToast(`Killed ${pids.length - failed}, ${failed} failed`, 'warn');
      else showToast(pids.length > 1 ? `Killed ${pids.length} processes` : `Process ${pids[0]} killed`);
      setTimeout(() => loadPorts(true), 800);
      return true;
    }

    function killProcess(pid, startedAt) { return killPids([{ pid, startedAt }], `Kill process ${pid}?`); }

    function killGroup(btn) {
      const group = btn.closest('tr').dataset.key.slice(2);
      const ports = getFilteredAndSortedPorts().filter(p => groupKeyFor(p) === group);
      killPids(ports, `Kill all ${ports.length} processes in ${group}?`);
    }

    function signalPort(action, pid, startedAt) {
      const query = startedAt == null ? '' : `?started=${encodeURIComponent(startedAt)}`;
      return fetch(`/api/${action}/${pid}${query}`, { method: 'POST' });
    }

    async function restartProcess(pid, startedAt) {
      closeAllMenus();
      try {
        const res = await signalPort('restart', pid, startedAt);
        if (res.ok) { showToast(`SIGHUP sent to ${pid}`); setTimeout(() => loadPorts(true), 1500); }
        else { showToast('Failed to restart', 'warn'); }
      } catch { showToast('Failed to restart', 'warn'); }
    }

    // ── Editor ────────────────────────────────────────────────────────
    let editors = [];
    function editorName() {
      return editors.includes(currentSettings.editor) ? currentSettings.editor : (editors[0] || 'editor');
    }
    async function openEditor(dir) {
      const res = await fetch('/api/open-editor', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: dir }),
      }).catch(() => null);
      const d = res && await res.json().catch(() => ({}));
      if (res?.ok) showToast(`Opened in ${d.editor}`);
      else showToast(d?.error || 'Failed to open editor', 'warn');
    }

    const connection = createDashboardConnection({
      onPorts: data => handlePortsData(data, true),
      onTerminal: data => handleTermMessage(data),
      onUpdate: data => showUpdate(data),
    });
    var { connectWebSocket, handleSourceData } = connection;
    var { openSession, attachTmux, handleTermMessage } = createDashboardTerminal({
      getSettings: () => currentSettings,
      isConnected: connection.isConnected,
      send: connection.send,
    });

    // ── Logs ──────────────────────────────────────────────────────────
    let logsTimer = null, logsToken = 0;
    async function openLogs(pid, port) {
      const token = ++logsToken;
      let pending = false;
      $('logsTitle').textContent = `Logs \u00B7 :${port} \u00B7 pid ${pid}`;
      $('logsBody').textContent = 'Loading\u2026';
      $('logsMeta').textContent = '';
      $('logsModal').style.display = 'flex';
      const body = $('logsBody');
      const tick = async () => {
        if (token !== logsToken || pending) return;
        pending = true;
        const d = await fetch(`/api/logs/${pid}`).then(r => r.json()).catch(() => null);
        pending = false;
        if (token !== logsToken || !d) return;
        if (!d.logs.length) {
          clearInterval(logsTimer);
          $('logsMeta').textContent = '';
          body.textContent = d.tty
            ? `This process writes to a terminal (${d.tty}). Its output lives in that terminal window and can't be read from outside.`
            : d.piped
              ? 'Output goes to a pipe owned by its parent app, so there is no log file to show.'
              : 'No stdout/stderr found. The process may have exited.';
          return;
        }
        const atBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 40;
        $('logsMeta').textContent = d.logs.map(l => l.file).join('  \u00B7  ');
        body.textContent = d.logs.map(l => l.error ? `[${l.error}]` : l.text).join('\n');
        if (atBottom) body.scrollTop = body.scrollHeight;
      };
      clearInterval(logsTimer);
      await tick();
      if (token !== logsToken) return;
      body.scrollTop = body.scrollHeight;
      logsTimer = setInterval(tick, 1000);
    }
    function closeLogs() { ++logsToken; clearInterval(logsTimer); $('logsModal').style.display = 'none'; }
    $('logsClose').addEventListener('click', closeLogs);
    $('helpClose').addEventListener('click', () => { $('helpModal').style.display = 'none'; });
    $('helpModal').addEventListener('click', (e) => { if (e.target === $('helpModal')) $('helpModal').style.display = 'none'; });
    $('logsModal').addEventListener('click', (e) => { if (e.target === $('logsModal')) closeLogs(); });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && $('logsModal').style.display !== 'none') { e.stopImmediatePropagation(); closeLogs(); }
    }, true);

    // ── Open terminal ─────────────────────────────────────────────────
    async function openTerminal(dir) {
      try {
        const res = await fetch('/api/open-terminal', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: dir }),
        });
        if (res.ok) showToast(`Terminal opened at ${dir.split('/').pop()}`);
        else showToast('Failed to open terminal', 'warn');
      } catch { showToast('Failed to open terminal', 'warn'); }
    }

    // ── Favorites ────────────────────────────────────────────────────
    async function toggleFavorite(port, isFav) {
      const method = isFav ? 'DELETE' : 'POST';
      await fetch(`/api/favorites/${port}`, { method });
      // Update local state
      allPorts.forEach(p => {
        if (p.port === port) p.favorite = !isFav;
      });
      renderTable();
      showToast(isFav ? `Port ${port} unpinned` : `Port ${port} pinned`);
    }

    // ── Notifications ────────────────────────────────────────────────
    // The server only lists a port after it survived 2 scans and drops it after
    // 2 misses (or at once if the process died), so changes here are real.
    let notifiedPorts = new Set();  // ports we've announced as up
    let notifyReady = false;        // skip until first load
    const lastInfo = {};

    function checkNotifications() {
      if (!notifyReady) return;
      const currSet = new Set(allPorts.map(p => p.port));
      allPorts.forEach(p => { lastInfo[p.port] = p; });
      for (const port of currSet) {
        if (notifiedPorts.has(port)) continue;
        notifiedPorts.add(port);
        const p = lastInfo[port];
        if (currentSettings.notifications) notify(`Port ${port} is up`, `${p.runtimeName} process started (${p.command})`);
      }
      for (const port of [...notifiedPorts]) {
        if (currSet.has(port)) continue;
        notifiedPorts.delete(port);
        const prev = lastInfo[port];
        if (currentSettings.notifications) notify(`Port ${port} is down`, prev ? `${prev.runtimeName} process stopped` : 'Process stopped');
        delete lastInfo[port];
      }
    }

    function notify(title, body) {
      // in the app DevDock posts these natively itself, even with the window closed
      if (!window.__DEVDOCK_APP__ && window.Notification?.permission === 'granted') {
        new Notification(title, { body, icon: '/favicon.ico' });
      }
      showToast(`${title}: ${body}`, 'info');
    }

    async function requestNotificationPermission() {
      if (!window.__DEVDOCK_APP__ && 'Notification' in window && Notification.permission === 'default') {
        await Notification.requestPermission();
      }
    }

    // ── Export ────────────────────────────────────────────────────────
    let exportOn = true;
    function updateExportVisibility(show) {
      exportOn = show !== false;
      refreshExport();
    }
    // What the current tab shows, as columns and rows. Servers knows its ports; a view can
    // say its own (exportRows); otherwise the biggest table on screen, minus action columns.
    function exportData(countOnly = false) {
      if (DevDock.tab === 'servers') {
        const ports = getFilteredAndSortedPorts();
        if (countOnly) return ports.length;
        return { name: 'servers', cols: ['Port', 'PID', 'User', 'Process', 'Runtime', 'Path'],
          rows: ports.map(p => [p.port || '', p.pid, p.user || '', p.command, p.runtimeName, p.scriptPath || '']) };
      }
      const own = DevDockViews[DevDock.tab]?.exportRows?.(countOnly);
      if (countOnly && typeof own === 'number') return own;
      if (own) return countOnly ? own.rows.length : { name: DevDock.tab, ...own };
      const t = [...document.querySelectorAll(`#${DevDock.tab}View table`)].filter(t => t.offsetParent)
        .sort((a, b) => b.tBodies[0]?.rows.length - a.tBodies[0]?.rows.length)[0];
      if (!t?.tHead?.rows.length || !t.tBodies.length) return countOnly ? 0 : { name: DevDock.tab, cols: [], rows: [] };
      const head = [...t.tHead.rows[0].cells].map(c => c.textContent.trim());
      const keep = head.map((h, i) => h ? i : -1).filter(i => i >= 0);
      const rows = [...t.tBodies[0].rows].filter(r => r.offsetParent && r.cells.length >= keep.length);
      if (countOnly) return rows.length;
      const text = c => c ? c.innerText.split('\n').map(x => x.trim()).filter(Boolean).join(' · ') : '';
      return { name: DevDock.tab, cols: keep.map(i => head[i]),
        rows: rows.map(r => keep.map(i => text(r.cells[i]))) };
    }
    // Enabled only when there's something to export, like a toolbar item on the Mac
    function refreshExport() {
      const button = $('exportBtn');
      const wrapper = button?.closest('.export-wrapper');
      if (!wrapper) return;
      const display = exportOn ? '' : 'none';
      if (wrapper.style.display !== display) wrapper.style.display = display;
      const n = exportOn ? exportData(true) : 0;
      if (button.disabled !== !n) button.disabled = !n;
      Live.attr(button, 'title', n ? `Copy ${n} ${n === 1 ? 'row' : 'rows'} from this tab` : 'Nothing to export on this tab');
      if (!n) {
        const menu = $('exportMenu');
        if (menu.classList.contains('open')) menu.classList.remove('open');
      }
    }
    window.refreshExport = refreshExport;

    function exportAs(format) {
      const { name, cols, rows } = exportData();
      const md = v => String(v).replace(/\|/g, '\\|');
      const csv = v => /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v);
      const output = format === 'json' ? JSON.stringify(rows.map(r => Object.fromEntries(cols.map((c, i) => [c, r[i]]))), null, 2)
        : format === 'markdown' ? [`| ${cols.map(md).join(' | ')} |`, `|${cols.map(() => '---').join('|')}|`, ...rows.map(r => `| ${r.map(md).join(' | ')} |`)].join('\n') + '\n'
        : [cols, ...rows].map(r => r.map(csv).join(',')).join('\n') + '\n';
      navigator.clipboard.writeText(output).then(() => showToast(`Copied ${rows.length} ${name} ${rows.length === 1 ? 'row' : 'rows'} as ${format === 'markdown' ? 'Markdown' : format.toUpperCase()}`));
      $('exportMenu').classList.remove('open');
    }

    $('exportBtn').addEventListener('click', (e) => {
      e.stopPropagation();
      $('exportMenu').classList.toggle('open');
    });

    // ── Actions menu ─────────────────────────────────────────────────
    let activeMenuId = null, menuCloseTimer;

    const menuBackdrop = $('menuBackdrop');
    const floatingMenu = $('floatingMenu');

    function closeAllMenus() {
      clearTimeout(menuCloseTimer);
      floatingMenu.classList.remove('open');
      floatingMenu.innerHTML = '';
      document.querySelectorAll('.export-menu').forEach(m => m.classList.remove('open'));
      menuBackdrop.classList.remove('open');
      document.querySelectorAll('.actions-trigger.open').forEach(b => b.classList.remove('open'));
      activeMenuId = null;
    }

    function toggleActionsMenu(id, triggerEl) {
      const sourceMenu = document.getElementById(`menu-${id}`);
      if (!sourceMenu) return;

      const wasOpen = activeMenuId === id;
      closeAllMenus();
      if (wasOpen) return;

      floatingMenu.innerHTML = sourceMenu.innerHTML;
      triggerEl.classList.add('open');

      const rect = triggerEl.getBoundingClientRect();
      const spaceBelow = window.innerHeight - rect.bottom;

      if (spaceBelow < 120) {
        floatingMenu.style.bottom = (window.innerHeight - rect.top + 4) + 'px';
        floatingMenu.style.top = 'auto';
      } else {
        floatingMenu.style.top = (rect.bottom + 4) + 'px';
        floatingMenu.style.bottom = 'auto';
      }
      floatingMenu.style.right = (window.innerWidth - rect.right) + 'px';
      floatingMenu.style.left = 'auto';
      floatingMenu.classList.add('open');
      menuBackdrop.classList.add('open');
      activeMenuId = id;
    }

    function isAnyMenuOpen() {
      return activeMenuId !== null;
    }

    menuBackdrop.addEventListener('click', closeAllMenus);
    floatingMenu.addEventListener('click', (e) => {
      if (e.target.closest('button')) {
        clearTimeout(menuCloseTimer);
        menuCloseTimer = setTimeout(closeAllMenus, 50);
      }
    });

    $('groupTabs').addEventListener('click', e => { const b = e.target.closest('[data-g]'); if (b) setGroupBy(b.dataset.g); });
    setGroupBy(GROUP_MODES.includes(groupBy) ? groupBy : 'none', false);

    // ── Tabs: Servers (this file), Sessions and Containers (js/views/) ──
    // A view registers window.DevDockViews[id] = { render() } and reads
    // DevDock.sourceData[id], filled from the server's "source" messages.
    const TABS = TabPrefs.TABS.map(t => t.id); // nav, ⌘1–9 (shortcuts.js) and the View menu (app.rs) follow this order
    const tabList = $('tabs');
    const tabButtons = [...tabList.querySelectorAll('[role="tab"]')];
    const tabIndicator = $('tabIndicator');
    let selectedTab;

    function positionTabIndicator() {
      if (!selectedTab) return;
      const left = selectedTab.offsetLeft;
      const width = selectedTab.offsetWidth;
      tabIndicator.style.width = width + 'px';
      tabIndicator.style.transform = `translateX(${left}px)`;
    }
    // Observe content boxes. Compact mode changes vertical padding only.
    const tabResize = new ResizeObserver(positionTabIndicator);
    tabButtons.forEach(button => tabResize.observe(button));
    const header = $('dashboardHeader');
    // Sticky offsets (thead, scroll-padding) sit below the nav.
    let navHeight;
    function setNavHeight() {
      if (header.getAnimations?.().length) return; // mid-transition: transitionend measures the final height
      const h = Math.round(header.offsetHeight);
      if (h !== navHeight) document.documentElement.style.setProperty('--nav-height', (navHeight = h) + 'px');
    }
    new ResizeObserver(setNavHeight).observe(header, { box: 'border-box' });
    header.addEventListener('transitionend', e => { if (e.target === header) setNavHeight(); });
    new IntersectionObserver(([entry]) => {
      header.classList.toggle('is-scrolled', !entry.isIntersecting);
    }).observe($('navSentinel'));
    const SEARCH_HINTS = {
      servers: 'Search ports, PIDs, processes, paths\u2026',
      sessions: 'Search sessions, folders, branches, agents\u2026',
      containers: 'Search containers, images, volumes\u2026',
      apps: 'Search apps, bundle IDs, processes, PIDs\u2026',
      coding: 'Search agents, folders, branches, sessions\u2026',
      home: 'Search what needs attention\u2026',
      machines: 'Search machines, hosts, systems\u2026',
      storage: 'Search folders and what can go\u2026',
      jobs: 'Search jobs, programs, schedules\u2026',
    };
    window.DevDockViews = {};
    window.DevDock = { sourceData: {}, tab: 'servers' };
    // One empty screen for every tab: the tab's own icon in soft rings, what goes here, and how to get it there.
    // hints are [label, command] chips that copy on click; act is [label, onclick JS]
    window.emptyHero = ({ tab = DevDock.tab, title, text = '', hints = [], act, tone = 'accent', icon: own }) => {
      const icon = own || tabIcon(tab, 26);
      return `<section class="ehero ehero-${tone}">
        <div class="ehero-art" aria-hidden="true"><i></i><i></i><i></i><b>${icon}</b></div>
        <h2>${esc(title)}</h2>${text ? `<p>${esc(text)}</p>` : ''}
        ${hints.length ? `<div class="ehero-hints">${hints.map(([l, c]) => `<button class="ehero-hint" data-c="${esc(c)}" onclick="copyText(this.dataset.c, 'Command')" title="Click to copy"><span>${esc(l)}</span><code>${esc(c)}</code></button>`).join('')}</div>` : ''}
        ${act ? `<button class="btn-primary ehero-act" onclick="${esc(act[1])}">${esc(act[0])}</button>` : ''}
      </section>`;
    };
    // a search or filter hides everything: say so, and offer the way back
    window.emptyMatch = (what, label = 'Clear search', clear = "document.getElementById('clearBtn')?.click()") =>
      `<div class="ematch"><span>No ${esc(what)} match.</span><button class="link-btn" onclick="${esc(clear)}">${esc(label)}</button></div>`;
    // Keep at most one populated section per tab. Sweep on navigation so idle tabs
    // need neither a timer nor a mutation observer to enforce the cache limits.
    const MAX_TAB_ELEMENTS = 4000, MAX_HIDDEN_MS = 10 * 60_000;
    const tabState = Object.fromEntries(TABS.map(tab => [tab, {
      root: tab === 'servers' ? tableBody.closest('section') : $(tab + 'View'),
      hiddenAt: null, header: null, search: '', x: 0, y: 0, focus: null, caret: null,
    }]));
    const sharedHeader = [$('viewStats'), $('viewTools')];
    const viewElements = document.querySelectorAll('[data-view]');
    function releaseTab(tab, state) {
      DevDockViews[tab]?.release?.();
      if (tab !== 'servers') state.root.replaceChildren();
      state.header = null;
      state.focus = null;
      state.hiddenAt = null;
    }
    function sweep(now) {
      for (const [tab, cached] of Object.entries(tabState)) {
        if (cached.hiddenAt !== null && now - cached.hiddenAt >= MAX_HIDDEN_MS) releaseTab(tab, cached);
      }
    }
    setInterval(() => sweep(Date.now()), 60_000); // an idle dashboard still lets go
    let revealTimer;
    // Tabs turned off (Settings, Tabs; onboarding) leave the nav and never render
    let hiddenTabs = [];
    DevDock.portCount = () => portsLoaded ? allPorts.length : undefined;
    const shownButtons = () => tabButtons.filter(b => !b.hidden);
    DevDock.applyTabs = hidden => {
      hiddenTabs = TabPrefs.clean(hidden);
      currentSettings.hiddenTabs = hiddenTabs;
      for (const b of tabButtons) b.hidden = hiddenTabs.includes(b.dataset.tab);
      if (hiddenTabs.includes(DevDock.tab)) setTab('home'); // leave it first, then let it go
      // cached views may link into a tab that just went: let them go (never the one on screen),
      // and redraw the one on screen, whose links check tabShown()
      for (const tab of TABS) if (tab !== 'servers' && tab !== DevDock.tab && tabState[tab].root.childElementCount) releaseTab(tab, tabState[tab]);
      if (DevDock.tab !== 'servers') renderActiveView(true);
      positionTabIndicator();
    };
    // links into a tab (Home's "Show in …", vitals menus) only show while that tab does
    window.tabShown = tab => !!TabPrefs.shortcutTab(tab, hiddenTabs);
    DevDock.hiddenTabs = () => hiddenTabs;
    function setTab(next, active = document.activeElement, keepTabFocus = false) {
      if (!TabPrefs.shortcutTab(next, hiddenTabs)) return;
      const button = tabButtons.find(b => b.dataset.tab === next);
      if (selectedTab !== button) {
        // Measure before changing the view or any of the tab styles.
        const hadSelection = !!selectedTab;
        selectedTab = button;
        positionTabIndicator();
        button.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
        if (hadSelection) tabIndicator.classList.add('placed');
        for (const tab of tabButtons) {
          tab.setAttribute('aria-selected', tab === button);
          tab.tabIndex = tab === button ? 0 : -1;
        }
      }
      const previous = DevDock.tab;
      if (previous !== next) {
        const now = Date.now(), state = tabState[previous];
        state.search = searchInput.value;
        state.x = window.scrollX;
        state.y = window.scrollY;
        state.focus = active === searchInput || active?.closest('[data-view]') ? active : null;
        state.caret = active === searchInput ? [active.selectionStart, active.selectionEnd, active.selectionDirection] : null;
        if (state.focus) state.focus.blur();
        DevDock.tab = next;
        clearTimeout(catchUpTimer);
        held = false;
        clearInterval(revealTimer);
        state.root.querySelectorAll('tr.row-hit').forEach(row => row.classList.remove('row-hit'));
        document.dispatchEvent(new CustomEvent('devdock:leave', { detail: previous }));
        DevDockViews[previous]?.leave?.();
        state.header = sharedHeader.map(host => Array.from(host.childNodes));
        state.hiddenAt = now;
        if (state.root.getElementsByTagName('*').length > MAX_TAB_ELEMENTS) releaseTab(previous, state);
        sweep(now);
        tabState[next].hiddenAt = null;
        searchInput.value = tabState[next].search;
        sharedHeader.forEach((host, i) => host.replaceChildren(...(tabState[next].header?.[i] || [])));
        tabState[next].header = null;
      }
      document.body.dataset.tab = next;
      viewElements.forEach(el => { el.hidden = !el.dataset.view.split(' ').includes(next); });
      searchInput.placeholder = `${SEARCH_HINTS[next]}  \u2318F`;
      closeAllMenus();
      try { localStorage.setItem('devdock:tab', next); } catch {}
      resultInfo.textContent = '';
      if (next !== 'servers') renderActiveView();
      else if (portsLoaded) renderTable();
      else refreshExport();
      updateClearBtn();
      if (previous !== next) {
        document.dispatchEvent(new CustomEvent('devdock:enter', { detail: next }));
        const state = tabState[next];
        const focused = document.activeElement;
        const tabFocused = tabList.contains(focused);
        if (state.focus?.isConnected && !keepTabFocus && (!focused || focused === document.body || tabFocused)) {
          state.focus.focus({ preventScroll: true });
          if (state.caret) searchInput.setSelectionRange(...state.caret);
        } else if (active === searchInput && (!focused || focused === document.body)) {
          searchInput.focus({ preventScroll: true });
        } else if (tabFocused) {
          button.focus({ preventScroll: true });
        }
        state.focus = null;
        window.scrollTo(state.x, state.y);
      }
    }
    // Home's "Show in …": open the tab, find the row, scroll to it and light it up for a moment.
    // Views re-render on every refresh, so the highlight is re-applied until it fades.
    // A key ending in ':' matches as a prefix (Servers rows are pid:port).
    window.revealRow = (tab, key, name, then) => {
      if (!tabShown(tab)) return;
      if (DevDock.tab !== tab) { tabState[tab].search = ''; setTab(tab); }
      then?.();
      const root = tabState[tab].root;
      const find = () => [...root.querySelectorAll('tr[data-key]')].find(r => r.offsetParent && (r.dataset.key === key || (key.endsWith(':') && r.dataset.key.startsWith(key))));
      let n = 0, searched = false, scrolled = false;
      clearInterval(revealTimer);
      root.querySelectorAll('tr.row-hit').forEach(r => r.classList.remove('row-hit'));
      revealTimer = setInterval(() => {
        const row = find();
        if (!row && !searched && ++n > 6 && name && DevDock.tab === tab) { searched = true; searchInput.value = name; searchInput.dispatchEvent(new Event('input')); }
        if (row) { row.classList.add('row-hit'); if (!scrolled) { scrolled = true; row.scrollIntoView({ block: 'center', behavior: 'smooth' }); } }
        if (++n > 22) { clearInterval(revealTimer); root.querySelectorAll('tr.row-hit').forEach(r => r.classList.remove('row-hit')); }
      }, 150);
    };
    // Views redraw on every data refresh. A redraw between mouse-down and mouse-up swaps the
    // element under the pointer and the click is lost, so refreshes wait for the button to come up.
    // A hidden window doesn't redraw at all (each redraw leaves memory behind); it catches up on show.
    let pressing = false, held = false, catchUpTimer;
    document.addEventListener('pointerdown', () => { pressing = true; }, true);
    const catchUp = () => { held = false; if (DevDock.tab === 'servers') renderTable(); else renderActiveView(true); };
    const release = () => {
      pressing = false;
      if (held) {
        clearTimeout(catchUpTimer);
        catchUpTimer = setTimeout(catchUp);
      }
    };
    document.addEventListener('pointerup', release, true);
    document.addEventListener('pointercancel', release, true);
    // A context menu takes the button's up event on a Mac, so it ends the press too
    document.addEventListener('contextmenu', release, true);
    // So do a window drag from the title bar and a native drag: the first move with no button down ends it
    document.addEventListener('pointermove', (e) => { if (pressing && !e.buttons) release(); }, true);
    document.addEventListener('visibilitychange', () => { if (!document.hidden && !pressing && held) catchUp(); });
    function renderActiveView(fromData) {
      if (fromData && (pressing || document.hidden)) { held = true; return; }
      if (DevDock.tab !== 'servers') DevDockViews[DevDock.tab]?.render(fromData);
      refreshExport();
    }
    // Views report what the search left, same wording as Servers
    function setViewResult(shown, total) {
      Live.text(resultInfo, searchInput.value && shown !== total ? `Showing ${shown} of ${total}` : '');
    }
    // Pointer navigation moves focus to the tab button before its click fires.
    let beforeTabClick;
    tabList.addEventListener('pointerdown', () => { beforeTabClick = document.activeElement && new WeakRef(document.activeElement); });
    tabList.addEventListener('click', e => {
      const button = e.target.closest('[data-tab]');
      // detail 0 = Enter/Space: keyboard activation keeps focus on the tab.
      if (button) setTab(button.dataset.tab, e.detail ? beforeTabClick?.deref() : undefined, !e.detail);
      beforeTabClick = null;
    });
    tabList.addEventListener('keydown', e => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      const tabButtons = shownButtons(), index = tabButtons.indexOf(e.target);
      if (index < 0) return;
      let next;
      switch (e.key) {
        case 'ArrowLeft': next = (index + tabButtons.length - 1) % tabButtons.length; break;
        case 'ArrowRight': next = (index + 1) % tabButtons.length; break;
        case 'Home': next = 0; break;
        case 'End': next = tabButtons.length - 1; break;
        default: return;
      }
      e.preventDefault();
      tabButtons[next].focus(); // manual activation: Enter or Space selects
    });
    // Returns the result or null. A view can handle the error inline instead of showing a toast.
    // a shimmer for a first load; later refreshes swap content in place without it
    window.skeleton = (n = 5) => `<div class="loading-skeleton" aria-busy="true" aria-label="Loading">${'<div class="skeleton-bar"></div>'.repeat(n)}</div>`;
    async function sourceAction(source, action, params, onError) {
      const res = await fetch(`/api/sources/${source}/${action}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params || {}),
      }).catch(() => null);
      const body = res && await res.json().catch(() => ({}));
      if (res?.ok) return body;
      const message = body?.error || 'Something went wrong';
      if (onError) onError(message);
      else showToast(message, 'warn');
      return null;
    }
    DevDockViews.servers = serversView;

    // ── Event listeners ──────────────────────────────────────────────
    function updateClearBtn() {
      clearBtn.style.display = (searchInput.value || (DevDock.tab === 'servers' && runtimeFilter.value !== 'all')) ? '' : 'none';
    }
    updateClearBtn();

    searchInput.addEventListener('input', () => {
      if (DevDock.tab === 'servers') renderTable(); else renderActiveView();
      updateClearBtn();
    });
    $('idleBtn').addEventListener('click', () => {
      const idle = allPorts.filter(p => p.idle);
      killPids(idle, `Kill ${idle.length} idle server${idle.length > 1 ? 's' : ''}?`);
    });
    $('orphanBtn').addEventListener('click', () => {
      const orphans = allPorts.filter(p => p.orphan);
      killPids(orphans, `Kill ${orphans.length} orphaned process${orphans.length > 1 ? 'es' : ''}?`);
    });
    $('killFilteredBtn').addEventListener('click', () => {
      const ports = getFilteredAndSortedPorts();
      const what = searchInput.value ? `matching "${searchInput.value}"` : 'matching the filter';
      killPids(ports, `Kill all ${ports.length} processes ${what}?`);
    });
    runtimeFilter.addEventListener('change', () => { renderTable(); updateClearBtn(); });
    clearBtn.addEventListener('click', () => {
      searchInput.value = '';
      if (DevDock.tab === 'servers') { runtimeFilter.value = 'all'; renderTable(); } else renderActiveView();
      updateClearBtn();
    });

    var { openSettings, closeSettings, showPane, showUpdate } = initDashboardSettings();

    // Sortable columns
    tableBody.closest('table').querySelectorAll('th.sortable').forEach(th => {
      th.addEventListener('click', () => {
        const col = th.dataset.column;
        if (sortColumn === col) sortDirection = sortDirection === 'asc' ? 'desc' : 'asc';
        else { sortColumn = col; sortDirection = 'asc'; }
        tableBody.closest('table').querySelectorAll('th.sortable').forEach(h => h.classList.remove('sorted', 'asc', 'desc'));
        th.classList.add('sorted', sortDirection);
        saveView();
        renderTable();
      });
    });
    tableBody.closest('table').querySelector(`th.sortable[data-column="${sortColumn}"]`)?.classList.add('sorted', sortDirection);

    // ── Keyboard shortcuts ───────────────────────────────────────────
    document.addEventListener('keydown', (e) => {
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' || e.target.tagName === 'TEXTAREA') {
        if (e.key === 'Escape') { e.target.blur(); closeSettings(); }
        return;
      }
      switch (e.key) {
        case '?': if (!e.metaKey && !e.ctrlKey) window.devdockCommand('help'); break; // like GitHub, Gmail
        case 'Escape': closeSettings(); $('helpModal').style.display = 'none'; $('exportMenu').classList.remove('open'); break;
      }
    });

    // Menu bar and ⌘ shortcuts (see shortcuts.js)
    window.devdockCommand = (cmd) => {
      if (window.Onboarding?.isOpen()) return; // the menu bar waits until onboarding is done
      switch (cmd) {
        case 'settings': openSettings(); break;
        case 'find': searchInput.focus(); searchInput.select(); break;
        // a hidden tab's ⌘n does nothing (setTab skips it); the numbers stay as the View menu shows them
        case 'tab-servers': case 'tab-sessions': case 'tab-containers': case 'tab-apps': case 'tab-coding': case 'tab-home': case 'tab-machines': case 'tab-storage': case 'tab-jobs': setTab(cmd.slice(4)); break;
        case 'group-menu': if (!tabShown('servers')) break; setTab('servers'); setGroupBy(GROUP_MODES[(GROUP_MODES.indexOf(groupBy) + 1) % GROUP_MODES.length]); break;
        case 'history': window.location.href = '/history'; break;
        case 'export': if ($('exportBtn').offsetParent) $('exportBtn').click(); else showToast('Turn on the export button in Settings', 'info'); break;
        case 'theme': $('themeToggle').click(); break;
        case 'help': $('helpModal').style.display = 'flex'; break;
        case 'update': openSettings().then(() => { showPane('general'); $('updateCheck').click(); }); break;
      }
    };
    if (location.hash === '#settings') { history.replaceState(null, '', '/'); openSettings(); }

    // ── Init ─────────────────────────────────────────────────────────
    // Starts once every script has run: views and selection.js load after this file, and a
    // fast fetch used to reach them first, throw, and leave the window without a connection
    document.addEventListener('DOMContentLoaded', async function init() {
      const [rtRes, stRes] = await Promise.all([fetch('/api/runtimes'), fetch('/api/settings')]);
      runtimeDefs = await rtRes.json();
      currentSettings = await stRes.json();
      fetch('/api/editors').then(r => r.json()).then(list => { editors = list; }).catch(() => {});

      setTheme(currentSettings.theme || 'dark');
      groupingDepth = currentSettings.groupingDepth ?? 1;
      if (currentSettings.notifications) requestNotificationPermission();
      updateExportVisibility(currentSettings.showExport);
      document.documentElement.dataset.tabs = currentSettings.tabLabels || 'both';
      // read before applyTabs: its fallback to Home would overwrite a saved tab that is still on
      let savedTab = null;
      try { savedTab = localStorage.getItem('devdock:tab'); } catch {}
      DevDock.applyTabs(currentSettings.hiddenTabs);

      const params = new URLSearchParams(location.search);
      const q = params.get('q'); // ?q= deep-links a search, ?tab= a tab
      const ok = t => TabPrefs.shortcutTab(t, hiddenTabs);
      const initialTab = ok(params.get('tab')) ? params.get('tab') : ok(savedTab) ? savedTab : ok('servers') ? 'servers' : 'home';
      if (q) {
        tabState[initialTab].search = q;
        if (initialTab === DevDock.tab) searchInput.value = q;
      }
      setTab(initialTab);
      loadPorts();
      connectWebSocket();
      if (TabPrefs.needsOnboarding(currentSettings)) Onboarding.open(currentSettings);
    });
