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

    let allPorts = [], portsLoaded = false;
    let healthMap = {};
    let runtimeDefs = {};
    let currentSettings = {};
    let ws = null;
    let groupingDepth = 1;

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

    // ── Logs ──────────────────────────────────────────────────────────
    let logsTimer = null, logsToken = 0;
    // ── Sessions inside DevDock: xterm.js on a pty the server runs (tmux attach, ...) ──
    const DETACH_KEYS = { tmux: 'Prefix + d', zellij: 'Ctrl+o d', screen: 'Ctrl+a d', herdr: 'Ctrl+b q' };
    let term = null, termGen = 0, termSource;
    // Size the terminal to the modal, so the attached client gets the real grid.
    function fitTerm() {
      const cell = term._core._renderService.dimensions.css.cell; // ponytail: private xterm 5.5 API, swap for @xterm/addon-fit if it breaks
      const box = $('termBox');
      const cols = Math.max(20, Math.floor((box.clientWidth - 16) / cell.width));
      const rows = Math.max(5, Math.floor((box.clientHeight - 16) / cell.height));
      if (cols !== term.cols || rows !== term.rows) term.resize(cols, rows);
    }
    // params: { mux, id, target? } as the sessions source lists them
    // source: which sources/ module turns params into a command (agents runs a step's command)
    function openSession(params, title, source = 'sessions') {
      if (source === 'sessions' && (currentSettings.tmuxOpen || 'devdock') === 'terminal') return openSessionInTerminal(params, title);
      if (!ws || ws.readyState !== 1) return showToast('Not connected', 'warn');
      closeTerm();
      termSource = source;
      $('termTitle').textContent = title;
      $('termHint').innerHTML = `${DETACH_KEYS[params.mux] ? esc(DETACH_KEYS[params.mux]) + ' to detach, or ' : 'Close with '}<kbd>&#8984;.</kbd>`;
      $('termBox').innerHTML = '';
      $('termModal').style.display = 'flex';
      term = new Terminal({
        fontSize: 12, cursorBlink: true, scrollback: 0, macOptionIsMeta: true,
        // Nerd Fonts first, so prompt icons (powerlevel10k, starship) render when installed
        fontFamily: "'MesloLGS NF', 'MesloLGS Nerd Font', 'JetBrainsMono Nerd Font', 'Hack Nerd Font', 'FiraCode Nerd Font', 'Symbols Nerd Font Mono', Menlo, monospace",
        theme: { background: '#0b0f17', foreground: '#e5e7eb', cursor: '#e5e7eb', selectionBackground: '#334155' },
      });
      term.open($('termBox'));
      fitTerm();
      term.onData(data => ws.send(JSON.stringify({ type: 'term-in', data })));
      term.onResize(({ cols, rows }) => ws.send(JSON.stringify({ type: 'term-resize', cols, rows })));
      term.focus();
      ws.send(JSON.stringify({ type: 'term-open', gen: ++termGen, source, params, cols: term.cols, rows: term.rows }));
    }
    // A server's tmux pane: session name plus "session:window.pane"
    function attachTmux(session, target) {
      openSession({ mux: 'tmux', id: session, target: target.slice(session.length + 1) }, `tmux \u00B7 ${session}`);
    }
    window.addEventListener('resize', () => term && fitTerm());
    function closeTerm() {
      if ($('termModal').style.display === 'none') return;
      ws?.readyState === 1 && ws.send(JSON.stringify({ type: 'term-close' }));
      term?.dispose(); term = null;
      $('termModal').style.display = 'none';
    }
    function handleTermMessage(m) {
      if (!term || m.gen !== termGen) return;
      if (m.type === 'term-out') term.write(m.data);
      else if (m.type === 'term-exit') {
        if (m.reason === 'Detached') return closeTerm(); // detach key, like a real terminal
        if (m.reason === 'Ended') { // keep what it printed, say how it ended
          term.options.disableStdin = true;
          term.write(m.code ? `\r\n\x1b[31m● Stopped with exit code ${m.code}.\x1b[0m The output above says why. Close when you're done.\r\n`
            : '\r\n\x1b[32m● Done.\x1b[0m Close when you\'re ready.\r\n');
          if (termSource === 'machines' && m.code === 255) term.write('SSH may have the wrong user or key. Set "Connect as" or the SSH target in the machine’s Settings.\r\n');
          return;
        }
        term.dispose(); term = null;
        $('termBox').innerHTML = `<div class="term-status">${esc(m.reason)}</div>`;
      }
    }

    $('termClose').addEventListener('click', closeTerm);
    // Fill the whole window (remembered); the terminal refits to the new size
    function growTerm(on = !document.querySelector('.term-modal').classList.contains('max')) {
      document.querySelector('.term-modal').classList.toggle('max', on);
      $('termGrow').title = on ? 'Back to normal size  \u2318\u21E7\u21B5' : 'Fill the window  \u2318\u21E7\u21B5';
      try { localStorage.setItem('devdock:term-max', on ? '1' : ''); } catch {}
      requestAnimationFrame(() => term && fitTerm());
    }
    try { growTerm(localStorage.getItem('devdock:term-max') === '1'); } catch {}
    $('termGrow').addEventListener('click', () => { growTerm(); term?.focus(); });
    $('termModal').addEventListener('keydown', e => { if (e.metaKey && e.shiftKey && e.key === 'Enter') { e.preventDefault(); growTerm(); } }, true);
    // Every key belongs to the session (Esc included, for vim); only ⌘. closes.
    $('termModal').addEventListener('keydown', e => e.stopPropagation());
    document.addEventListener('keydown', (e) => {
      if (e.metaKey && e.key === '.' && $('termModal').style.display !== 'none') { e.preventDefault(); e.stopImmediatePropagation(); closeTerm(); }
    }, true);

    async function openSessionInTerminal(params, title) {
      const res = await fetch('/api/sources/sessions/open-in-terminal', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params),
      }).catch(() => null);
      showToast(res?.ok ? `Opened ${title} in Terminal` : 'Could not open the session', res?.ok ? 'success' : 'warn');
    }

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

    // ── Filter & sort ────────────────────────────────────────────────
    const NUMERIC_COLUMNS = new Set(['port', 'pid', 'cpu', 'memMB', 'startedAt']);

    // Pattern chips (DevDockPatterns in js/selection.js): one folder's servers, one agent's,
    // orphans, idle ones, everything in one tmux session
    const SERVER_PATTERNS = [
      p => hasProject(p) && { id: `dir:${p.scriptPath}`, label: p.scriptPath.replace(/\/$/, '').split('/').pop(), title: `Servers from ${tildify(p.scriptPath)}` },
      p => p.launcher?.name && { id: `by:${p.launcher.name}`, label: p.launcher.name, title: `Started by ${p.launcher.name}` },
      p => p.tmux?.target && { id: `tmux:${p.tmux.target.split(':')[0]}`, label: `tmux ${p.tmux.target.split(':')[0]}`, title: `In tmux session ${p.tmux.target.split(':')[0]}` },
      p => p.orphan && { id: 'orphan', label: 'orphaned', title: 'Servers whose terminal or agent session is gone' },
      p => p.idle && { id: 'idle', label: 'idle', title: 'Servers with no CPU activity' },
    ];
    let patternSig = '';
    function renderServerPatterns() {
      const found = DevDockPatterns.find('servers', allPorts, rowKey, SERVER_PATTERNS);
      const html = DevDockPatterns.html('servers', found);
      if (html === patternSig) return;
      patternSig = html;
      $('serverPatterns').querySelector('.patterns').innerHTML = html;
    }

    function getFilteredAndSortedPorts() {
      const term = searchInput.value.toLowerCase();
      const rtFilter = runtimeFilter.value;

      let filtered = allPorts.filter(p => {
        const matchesSearch = !term ||
          String(p.port || '').includes(term) ||
          String(p.pid || '').toLowerCase().includes(term) ||
          String(p.user || '').toLowerCase().includes(term) ||
          String(p.command || '').toLowerCase().includes(term) ||
          String(p.runtimeName || '').toLowerCase().includes(term) ||
          String(p.scriptPath || '').toLowerCase().includes(term) ||
          [p.appName, p.procName, p.branch, p.launcher?.name, p.tmux && 'tmux ' + p.tmux.target].some(v => String(v || '').toLowerCase().includes(term)) ||
          (term === 'orphan' && p.orphan) || (term === 'idle' && p.idle);

        const matchesRuntime = rtFilter === 'all' || p.runtime === rtFilter;
        return matchesSearch && matchesRuntime;
      });
      filtered = DevDockPatterns.filter('servers', filtered, rowKey);

      // Favorites first, then sort
      filtered.sort((a, b) => {
        if (a.favorite && !b.favorite) return -1;
        if (!a.favorite && b.favorite) return 1;

        let aVal = a[sortColumn];
        let bVal = b[sortColumn];
        if (NUMERIC_COLUMNS.has(sortColumn)) {
          aVal = parseFloat(aVal) || 0;
          bVal = parseFloat(bVal) || 0;
          return sortDirection === 'asc' ? aVal - bVal : bVal - aVal;
        }
        aVal = String(aVal || '').toLowerCase();
        bVal = String(bVal || '').toLowerCase();
        if (aVal < bVal) return sortDirection === 'asc' ? -1 : 1;
        if (aVal > bVal) return sortDirection === 'asc' ? 1 : -1;
        return 0;
      });

      return filtered;
    }

    let lastFiltersKey = '';
    function updateFilters() {
      const runtimes = new Set();
      allPorts.forEach(p => runtimes.add(p.runtime));
      const key = Array.from(runtimes).sort().join(',');
      if (key === lastFiltersKey) return;
      lastFiltersKey = key;

      const cur = runtimeFilter.value;
      runtimeFilter.innerHTML = '<option value="all">All Runtimes</option>';
      Array.from(runtimes).sort().forEach(rt => {
        const opt = document.createElement('option');
        opt.value = rt;
        opt.textContent = runtimeDefs[rt]?.name || rt;
        runtimeFilter.appendChild(opt);
      });
      if (cur !== 'all' && runtimes.has(cur)) runtimeFilter.value = cur;
    }

    let lastPillsKey = '';
    // Same folder, different (unrelated) processes -> probably a second dev server by mistake
    function markDuplicates() {
      const byPath = {};
      allPorts.forEach(p => { p.dupOf = []; if (hasProject(p)) (byPath[p.scriptPath] ||= []).push(p); });
      // parent/child (cluster master + worker) is one server, not a duplicate
      const related = (a, b) => a.pid === b.pid || a.ppid === b.pid || b.ppid === a.pid;
      Object.values(byPath).forEach(list => list.forEach(a => {
        a.dupOf = list.filter(b => !related(a, b)).map(b => ({ port: b.port, pid: b.pid }));
      }));
    }

    const announcedDups = new Set();
    function announceDuplicates() {
      const now = new Set();
      allPorts.forEach(p => {
        if (!p.dupOf.length) return;
        now.add(p.scriptPath);
        if (notifyReady && !announcedDups.has(p.scriptPath)) {
          const ports = [p.port, ...p.dupOf.map(d => d.port)].sort((a, b) => a - b).map(x => ':' + x).join(', ');
          if (currentSettings.notifications) notify('Duplicate dev server', `${p.scriptPath.split('/').slice(-2).join('/')} is running on ${ports}`);
        }
      });
      announcedDups.clear(); now.forEach(k => announcedDups.add(k));
    }

    function updateIdle() {
      const idle = allPorts.filter(p => p.idle);
      const btn = $('idleBtn');
      btn.style.display = idle.length ? '' : 'none';
      Live.text(btn, `${idle.length} idle`);
    }

    function updateOrphans() {
      const orphans = allPorts.filter(p => p.orphan);
      const btn = $('orphanBtn');
      btn.style.display = orphans.length ? '' : 'none';
      Live.text(btn, `${orphans.length} orphaned`);
    }

    function updateRuntimePills() {
      const counts = {};
      allPorts.forEach(p => { counts[p.runtime] = (counts[p.runtime] || 0) + 1; });
      const key = Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([r, c]) => `${r}:${c}`).join(',');
      if (key === lastPillsKey) return; // no change
      lastPillsKey = key;
      runtimePills.innerHTML = '';
      Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 2).forEach(([rt, count]) => {
        const color = runtimeDefs[rt]?.color || '#6b7280';
        const name = runtimeDefs[rt]?.name || rt;
        const pill = document.createElement('span');
        pill.className = 'runtime-pill';
        pill.style.cssText = `background:${color}18;color:${color};border:1px solid ${color}40;`;
        pill.title = `${count} ${name}`;
        pill.innerHTML = `${runtimeIconHTML(rt, color, runtimeDefs[rt]?.icon, 12)}<span class="pill-count">${count}</span>`;
        runtimePills.appendChild(pill);
      });
      const rest = Object.entries(counts).sort((x, y) => y[1] - x[1]).slice(2);
      if (rest.length) {
        const more = document.createElement('span');
        more.className = 'runtime-pill runtime-more';
        more.textContent = `+${rest.length}`;
        more.title = rest.map(([rt, c]) => `${c} ${runtimeDefs[rt]?.name || rt}`).join('\n');
        runtimePills.appendChild(more);
      }
    }

    // ── Render (reconciliation — only patch what changed) ─────────────

    function rowKey(p) { return `${p.pid}:${p.port}`; }

    // Sparkline with a soft area under it, and a dashed line where the alarm starts (Home, Containers)
    function sparkline(values, { color, limit, w = 148, h = 42 } = {}) {
      if (!(values?.length > 1)) return ''; // one point is no trend
      const { line, limitY, endY } = sparkGeometry(values, limit, w, h);
      // All charts share the same handful of theme colors.
      const id = 'spark-' + color.replace(/[^a-z0-9-]/gi, '');
      if (!$(id)) $('sparkGradients').insertAdjacentHTML('beforeend',
        `<linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${color}" stop-opacity=".32"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></linearGradient>`);
      return `<svg class="hspark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
        ${limit ? `<line x1="0" x2="${w}" y1="${limitY}" y2="${limitY}" stroke="${color}" stroke-opacity=".45" stroke-dasharray="3 3"/>` : ''}
        <path d="${line}L${w},${h}L0,${h}Z" fill="url(#${id})"/>
        <path d="${line}" fill="none" stroke="${color}" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/>
        <circle cx="${w}" cy="${endY}" r="2.6" fill="${color}"/>
      </svg>`;
    }

    function sparkGeometry(values, limit, w, h) {
      const max = Math.max(...values, limit || 0) * 1.08 || 1, min = limit ? 0 : Math.min(...values) * 0.92;
      const x = i => (i / Math.max(1, values.length - 1)) * w, y = v => h - ((v - min) / (max - min || 1)) * (h - 4) - 2;
      const line = values.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('');
      return { line, limitY: y(limit), endY: y(values[values.length - 1]) };
    }

    function updateSpark(slot, values, options) {
      if (!(values?.length > 1)) {
        if (slot.firstChild) slot.replaceChildren();
        slot._values = null;
        return;
      }
      const previous = slot._values;
      if (slot.firstChild && previous?.length === values.length && values.every((v, i) => v === previous[i])) return;
      slot._values = values;
      if (!slot.firstChild) { slot.innerHTML = sparkline(values, options); return; }
      const { limit, w = 148, h = 42 } = options;
      const { line, limitY, endY } = sparkGeometry(values, limit, w, h);
      // sparkline() emits an optional threshold, then fill, stroke and endpoint.
      const svg = slot.firstElementChild;
      const endpoint = svg.lastElementChild;
      const stroke = endpoint.previousElementSibling, fill = stroke.previousElementSibling;
      Live.attr(fill, 'd', line + `L${w},${h}L0,${h}Z`);
      Live.attr(stroke, 'd', line);
      Live.attr(endpoint, 'cy', endY);
      if (limit) {
        const threshold = svg.firstElementChild;
        Live.attr(threshold, 'y1', limitY);
        Live.attr(threshold, 'y2', limitY);
      }
    }

    function formatMem(mb) {
      if (!mb || mb === 0) return '0 MB';
      if (mb < 1024) return Math.round(mb) + ' MB';
      return (mb / 1024).toFixed(1) + ' GB';
    }

    // Official logo when we have one, letter badge otherwise
    function runtimeIconHTML(key, color, letters, size = 16) {
      const d = RUNTIME_ICONS[key];
      return d
        ? `<svg class="runtime-logo" width="${size}" height="${size}" viewBox="0 0 24 24" fill="${color}" aria-hidden="true"><path d="${d}"/></svg>`
        : `<span class="runtime-icon" style="background:${color}">${esc(letters || '?')}</span>`;
    }

    // Icon + process name (only when it isn't just the runtime binary) + subtle version
    function processCell(p) {
      const cmd = String(p.procName || p.command || '');
      const plain = cmd.toLowerCase().startsWith(p.runtime) || cmd.toLowerCase().startsWith(String(p.runtimeName).toLowerCase());
      const tip = [`${p.runtimeName}${p.version ? ' ' + p.version : ''}`, `process: ${cmd}`, p.exePath, `user: ${p.user}`,
        p.launcher && `launched by ${p.launcher.name}`].filter(Boolean).join('\n');
      // logo, then label with the version stacked underneath
      return `<span class="proc" title="${esc(tip)}">
        ${runtimeIconHTML(p.runtime, p.runtimeColor, p.runtimeIcon)}
        <span class="proc-text">
          <span class="proc-name trunc ${plain ? 'is-runtime' : ''}">${esc(plain ? p.runtimeName : cmd)}</span>
          ${p.version ? `<span class="proc-ver">v${esc(p.version)}</span>` : ''}
        </span>
      </span>`;
    }

    // Agent logo when we have one, a labeled chip otherwise
    // A Claude Code session's state (server.js claudeState): working, needs you, or idle.
    // compact: just the icon, the words go in the tooltip (Sessions); otherwise icon and words
    const STATE_ICON = window.STATE_ICON = {
      working: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12h4l3-8 4 16 3-8h4"/></svg>',
      'needs-you': '<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm-1.2 5h2.4l-.4 7h-1.6zm1.2 8.6a1.4 1.4 0 1 1 0 2.8 1.4 1.4 0 0 1 0-2.8z"/></svg>',
      idle: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M10 9v6M14 9v6"/></svg>',
    };
    function agentStateHTML(st, compact) {
      if (!st) return '';
      const mins = st.since ? Math.max(0, Math.floor((Date.now() - st.since) / 60000)) : null;
      const ago = mins == null ? '' : mins < 1 ? 'now' : mins < 60 ? `${mins}m` : mins < 1440 ? `${Math.floor(mins / 60)}h` : `${Math.floor(mins / 1440)}d`;
      const LABEL = { working: 'Working', 'needs-you': 'Needs you', idle: 'Idle' };
      const TIP = {
        working: 'Claude Code is working on a turn',
        'needs-you': 'Waiting on you: a permission prompt or a question',
        idle: 'Finished its turn. Waiting for your next message',
      };
      // subagents and background shells it started that haven't reported back
      const n = (k, w) => st.bg?.[k] ? `${st.bg[k]} ${w}${st.bg[k] > 1 ? 's' : ''}` : '';
      const bg = [n('agents', 'subagent'), n('shells', 'shell')].filter(Boolean).join(', ');
      const tip = `${LABEL[st.status]}${ago ? ` for ${ago}` : ''}\n${TIP[st.status]}${bg ? `\nStill running in the background: ${bg}` : ''}`;
      const chip = bg && !compact ? `<span class="ast-bg">${[n('agents', 'agent'), n('shells', 'shell')].filter(Boolean).join(' · ')}</span>` : '';
      return `<span class="ast ast-${st.status} ${bg ? 'has-bg' : ''} ${compact ? 'compact' : ''}" title="${esc(tip)}">${STATE_ICON[st.status]}${compact ? '' : `<span>${LABEL[st.status]}</span>${ago ? `<em>${ago}</em>` : ''}`}</span>${chip}`;
    }

    // a coding agent's own name (Claude's session name, else its folder) says more than "claude"
    function agentNames(match) {
      return (DevDock.sourceData.coding?.agents || []).filter(match).map(a => a.name);
    }
    function agentHTML(name, title) {
      const ico = AGENT_ICONS[name];
      return ico
        ? `<span class="agent-ico" title="${esc(title)}"><svg width="13" height="13" viewBox="0 0 24 24" fill="${ico.color}"><path d="${ico.d}"/></svg></span>`
        : `<span class="chip chip-agent" title="${esc(title)}">${esc(name)}</span>`;
    }

    // Where something runs, as chips: the folder (last two parts; full path on hover, click copies)
    // and the git branch. Shared by Home, Ports, Sessions and Agents.
    const CHIP_ICO = {
      folder: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
      branch: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="8" r="2"/><path d="M6 7v10M18 10a6 6 0 0 1-6 6H8"/></svg>',
    };
    function pathChip(path, extra = '', hint = 'Click to copy') {
      if (!path) return '';
      const short = tildify(path).split('/').filter(Boolean).slice(-2).join('/') || path;
      return `<span class="hchip path-chip" data-path="${esc(path)}" onclick="copyText(this.dataset.path, 'Path')" ${extra} title="${esc(path)}\n${hint}">${CHIP_ICO.folder}<span class="trunc">${esc(short)}</span></span>`;
    }
    function branchChip(b) {
      return b ? `<span class="hchip br" title="git branch: ${esc(b)}">${CHIP_ICO.branch}<span class="trunc">${esc(b)}</span></span>` : '';
    }

    function chipsHTML(p) {
      let html = branchChip(p.branch);
      if (p.launcher?.kind === 'agent') html += agentHTML(p.launcher.name, agentNames(a => a.pid == p.launcher.pid)[0] || `Started by ${p.launcher.name}`);
      if (p.tmux) html += `<span class="chip chip-tmux" data-session="${esc(p.tmux.session)}" data-target="${esc(p.tmux.target)}" onclick="attachTmux(this.dataset.session, this.dataset.target)" title="Running in tmux pane ${esc(p.tmux.target)}\nClick to open it">tmux ${esc(p.tmux.session)}</span>`;
      if (p.idle) html += `<span class="chip chip-idle" title="No real CPU activity since ${new Date(p.lastActive).toLocaleString()}">idle ${timeAgo(p.lastActive).replace(' ago', '')}</span>`;
      if (p.dupOf?.length) html += `<span class="chip chip-dup" title="Another server from this folder is running:\n${p.dupOf.map(d => `:${d.port} (pid ${d.pid})`).join('\n')}">also on :${p.dupOf[0].port}</span>`;
      if (p.orphan) html += `<span class="chip chip-orphan" title="Parent process exited: probably left behind by a closed terminal or agent session">orphan</span>`;
      return html;
    }

    function contextLine(p) {
      return [`port ${p.port}`, `${p.runtimeName}${p.version ? ' ' + p.version : ''}`, `pid ${p.pid}`,
        p.scriptPath, p.branch && `branch ${p.branch}`, p.launcher && `via ${p.launcher.name}`].filter(Boolean).join(' \u00B7 ');
    }

    // a dev server on your phone: a QR code of this Mac's network address, or why it can't be reached
    async function openPhone(port, pid, machineId) {
      closeAllMenus();
      const r = machineId ? await sourceAction('machines', 'portPhone', { id: machineId, port }) : await fetch(`/api/phone/${pid}/${port}`).then(x => x.ok ? x.json() : null).catch(() => null);
      if (!r || (machineId && !r.url)) return showToast('That port is gone', 'warn');
      const ov = document.createElement('div');
      ov.className = 'st-review-ov';
      const cmd = r.fix?.how || '';
      const body = !r.url ? `<p class="ph-note">This Mac has no address on a local network right now. Join the same Wi-Fi as your phone.</p>`
        : r.localOnly ? `<p class="ph-note"><b>Only this Mac can reach it.</b> It listens on localhost, so your phone can't connect.</p>
            <p class="ph-note">${r.fix.tool ? `It's ${esc(r.fix.tool)}: restart` : 'Restart'} it with</p>
            <div class="ph-cmd"><code>${esc(cmd)}</code><button class="hbtn" id="phCopyFix">Copy</button></div>
            <p class="st-fine">Then it's at <code>${esc(r.url)}</code> from any device on your network.</p>`
        : `<div class="ph-qr">${r.qr}</div>
            <div class="ph-cmd"><code>${esc(r.url)}</code><button class="hbtn" id="phCopy">Copy</button></div>
            <p class="st-fine">${r.only ? `It listens on ${esc(r.only)} only, so this works only from a device on that network.` : "Point your phone's camera at it. Your phone has to be on the same Wi-Fi as this Mac."}</p>`;
      ov.innerHTML = `<div class="st-review un-review ph-sheet" role="dialog" aria-modal="true" aria-label="Open on your phone">
        <div class="un-rv-head"><span class="un-ico un-ico-none"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="6" y="2" width="12" height="20" rx="2.5"/><line x1="11" y1="18" x2="13" y2="18"/></svg></span><div><h3>Port ${port} on your phone</h3><span>${r.url ? esc(r.url) : 'no network'}</span></div><b></b></div>
        ${body}
        <div class="st-review-btns"><button class="st-go" id="phDone">Done</button></div></div>`;
      document.body.appendChild(ov);
      requestAnimationFrame(() => ov.classList.add('in'));
      const close = () => { ov.classList.remove('in'); setTimeout(() => ov.remove(), 200); document.removeEventListener('keydown', key); };
      const key = e => { if (e.key === 'Escape') close(); };
      document.addEventListener('keydown', key);
      ov.addEventListener('click', e => { if (e.target === ov) close(); });
      ov.querySelector('#phDone').onclick = close;
      ov.querySelector('#phCopy')?.addEventListener('click', () => copyText(r.url, 'URL'));
      ov.querySelector('#phCopyFix')?.addEventListener('click', () => copyText(cmd, 'Flag'));
      ov.querySelector('#phDone').focus();
    }
    window.openPhone = openPhone;

    function copyText(text, label) {
      navigator.clipboard.writeText(text).then(() => showToast(`${label} copied`));
    }

    function timeAgo(ts) {
      const s = Math.max(0, (Date.now() - ts) / 1000);
      if (s < 60) return 'just now';
      if (s < 3600) return `${Math.floor(s / 60)}m ago`;
      if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
      return `${Math.floor(s / 86400)}d ago`;
    }

    // In group view the group header already shows the common prefix
    function tildify(path) {
      const home = currentSettings.home;
      return home && (path === home || path.startsWith(home + '/')) ? '~' + path.slice(home.length) : path;
    }


    // CPU: dim at zero, colored only when it's actually busy
    const usageBarWidth = mb => Number(Math.max(3, Math.min(mb / 1024 * 40, 40)).toFixed(2)) + 'px';
    function cpuClass(cpu) { return cpu >= 80 ? 'cpu-hot' : cpu >= 30 ? 'cpu-warm' : cpu < 0.05 ? 'cpu-zero' : ''; }

    function usageColor(val, max) {
      if (val < max * 0.3) return 'var(--green)';
      if (val < max * 0.7) return 'var(--yellow)';
      return 'var(--red)';
    }

    // CPU and memory are placeholders here; renderPortRow writes the real values into the .usage-cell tds
    function rowHTML(p) {
      const health = healthMap[p.port] || 'checking';
      const uid = `${p.pid}-${p.port}`;
      return `
        <td><button class="fav-btn ${p.favorite ? 'is-fav' : ''}" onclick="toggleFavorite(${p.port}, ${p.favorite})" title="${p.favorite ? 'Unpin' : 'Pin to top'}">${p.favorite ? '\u2605' : '\u2606'}</button></td>
        <td><span class="health-dot ${health}" data-port="${p.port}" title="${health}"></span>${p.port
          ? `<a href="http://localhost:${p.port}" target="_blank" class="code port-link" title="Open in browser">${p.port}</a>`
          : '<span class="code">&mdash;</span>'
        }</td>
        <td><span class="pid-copy" onclick="navigator.clipboard.writeText('${p.pid}');showToast('PID ${p.pid} copied')" title="Click to copy PID">${p.pid}</span></td>
        <td class="col-user">${p.startedAt
          ? `<span class="trunc started" title="${new Date(p.startedAt).toLocaleString()}">${timeAgo(p.startedAt)}</span>`
          : '<span class="code">\u2014</span>'}</td>
        <td class="col-cmd">${processCell(p)}</td>
        <td class="col-path"><span class="path-cell">${hasProject(p)
          ? pathChip(p.scriptPath, 'oncontextmenu="event.preventDefault();openTerminal(this.dataset.path)"', 'Click to copy \u00B7 Right-click to open terminal')
          : `<span class="app-name trunc" title="No project directory${p.appName ? ', owned by ' + esc(p.appName) : ''}">${esc(p.appName || '\u2014')}</span>`
        }${chipsHTML(p)}</span></td>
        <td class="usage-cell">0.0%</td>
        <td class="usage-cell">
          <span class="usage-bar"></span>0 MB
        </td>
        <td class="actions-cell" style="text-align:right;">
          <button class="actions-trigger" onclick="event.stopPropagation();toggleActionsMenu('${uid}',this)">
            \u22EF
          </button>
          <div class="actions-menu" id="menu-${uid}">
            ${hasProject(p) ? `<button onclick="openEditor(this.dataset.path)" data-path="${esc(p.scriptPath)}">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>
              Open in ${esc(editorName())}
            </button>` : ''}
            ${p.github && p.branch ? `<button onclick="window.open(this.dataset.url)" data-url="${esc(p.github + '/tree/' + p.branch.split('/').map(encodeURIComponent).join('/'))}">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>
              Open branch on GitHub
            </button>` : ''}
            ${p.tmux ? `<button onclick="attachTmux(this.dataset.session, this.dataset.target)" data-session="${esc(p.tmux.session)}" data-target="${esc(p.tmux.target)}">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="16" rx="2"/><line x1="12" y1="4" x2="12" y2="20"/><line x1="12" y1="12" x2="21" y2="12"/></svg>
              Open tmux pane
            </button>` : ''}
            <button onclick="openLogs('${p.pid}', ${p.port})">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/></svg>
              View logs
            </button>
            <div class="actions-divider"></div>
            <button onclick="copyText('http://localhost:${p.port}', 'URL')">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
              Copy URL
            </button>
            <button onclick="openPhone(${p.port}, '${p.pid}')">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="6" y="2" width="12" height="20" rx="2.5"/><line x1="11" y1="18" x2="13" y2="18"/></svg>
              Open on your phone
            </button>
            <button onclick="copyText(this.dataset.ctx, 'Context')" data-ctx="${esc(contextLine(p))}">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
              Copy context for agent
            </button>
            <button onclick="restartProcess('${p.pid}', ${p.startedAt ?? 'null'})">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>
              Restart (SIGHUP)
            </button>
            <div class="actions-divider"></div>
            <button class="danger" onclick="killProcess('${p.pid}', ${p.startedAt ?? 'null'})">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>
              Kill process
            </button>
          </div>
        </td>`;
    }

    function hasProject(p) { return !!p.scriptPath && p.scriptPath !== '/'; }

    function renderPortRow(tr, p) {
      // Only inputs to the controls, labels and chips can invalidate the row shell.
      const signature = JSON.stringify([p.favorite, p.command, p.procName, p.user, p.exePath, p.appName,
        p.runtime, p.runtimeName, p.runtimeIcon, p.runtimeColor, p.version, p.scriptPath, p.branch,
        p.github, p.launcher, p.tmux, p.orphan, p.dupOf, p.startedAt, p.idle,
        p.idle && [p.lastActive, timeAgo(p.lastActive)], editorName(),
        p.launcher?.kind === 'agent' && agentNames(a => a.pid == p.launcher.pid)[0]]);
      if (tr._signature !== signature) {
        tr.html = rowHTML(p);
        tr._signature = signature;
      }
      tr.classList.toggle('is-favorite', !!p.favorite);
      const health = healthMap[p.port] || 'checking';
      const dot = tr.querySelector('.health-dot');
      Live.attr(dot, 'class', 'health-dot ' + health);
      Live.attr(dot, 'title', health);
      if (p.startedAt) Live.text(tr.querySelector('.started'), timeAgo(p.startedAt));
      const [cpuCell, memCell] = tr.querySelectorAll('.usage-cell');
      const cpu = p.cpu || 0, mb = p.memMB || 0, mem = formatMem(mb);
      Live.attr(cpuCell, 'class', 'usage-cell ' + cpuClass(cpu));
      Live.attr(cpuCell, 'title', `CPU: ${cpu}%`);
      Live.text(cpuCell, cpu.toFixed(1) + '%');
      Live.attr(memCell, 'title', 'Memory: ' + mem);
      const bar = memCell.firstElementChild;
      bar.classList.toggle('hot', mb > 2048);
      const width = usageBarWidth(mb);
      if (bar.style.width !== width) bar.style.width = width;
      if (memCell.lastChild.data !== mem) memCell.lastChild.data = mem;
    }

    function groupKeyFor(p) {
      if (groupBy === 'session') return sessionKey(p);
      return hasProject(p) ? getGroupKey(p.scriptPath, groupingDepth) : (p.appName || 'Unknown');
    }

    // One group per agent process: everything a single Claude/Codex session spawned
    function sessionKey(p) {
      const l = p.launcher;
      if (l?.kind === 'agent') {
        const where = l.cwd ? l.cwd.split('/').slice(-2).join('/') : '';
        return `${l.name}${where ? ' \u00B7 ' + where : ''} \u00B7 pid ${l.pid}`;
      }
      if (l?.kind === 'app') return `Started from ${l.name}`;
      if (p.tmux) return `tmux \u00B7 ${p.tmux.session}`;
      return p.orphan ? 'Orphaned (session gone)' : 'No agent';
    }

    function getGroupKey(scriptPath, depth) {
      if (!scriptPath || scriptPath === '/') return 'Unknown';
      const parts = scriptPath.replace(/\/$/, '').split('/');
      if (parts.length > depth) {
        return parts.slice(0, parts.length - depth).join('/');
      }
      return scriptPath;
    }

    let portLayout = '';

    function renderTable() {
      if (DevDock.tab !== 'servers' || !portsLoaded) return;
      Live.text(countEl, allPorts.length);
      updateTransient();
      updateFilters();
      updateRuntimePills();
      updateOrphans();
      updateIdle();
      queueMicrotask(refreshExport);
      renderServerPatterns();
      const filtered = getFilteredAndSortedPorts();

      const filtering = searchInput.value || runtimeFilter.value !== 'all' || DevDockPatterns.on('servers');
      const killBtn = $('killFilteredBtn');
      killBtn.style.display = filtering && filtered.length ? '' : 'none';
      Live.text(killBtn, `\u2715 Kill ${filtered.length} matching`);

      Live.text(resultInfo, filtered.length !== allPorts.length ? `Showing ${filtered.length} of ${allPorts.length}` : '');

      if (filtered.length === 0) {
        emptyStateEl.style.display = 'block';
        emptyStateEl.html = (searchInput.value || runtimeFilter.value !== 'all') ? emptyMatch('processes')
          : emptyHero({ tab: 'servers', title: 'Nothing listening yet', text: 'Start a dev server and it shows up here within 2 seconds, with its project, runtime and port.',
            hints: [['Node', 'npm run dev'], ['Python', 'python3 -m http.server'], ['Rust', 'cargo run']] });
        if (tableBody.children.length > 0) {
          tableBody.innerHTML = '';
          portLayout = '';
        }
        return;
      }

      emptyStateEl.style.display = 'none';

      const groups = new Map();
      for (const p of filtered) {
        const group = groupBy === 'none' ? '' : groupKeyFor(p);
        if (!groups.has(group)) groups.set(group, []);
        groups.get(group).push(p);
      }
      const total = (ports, col) => ports.reduce((sum, p) => sum + (p[col] || 0), 0);
      const grouped = [...groups].map(([name, ports]) => ({
        name, ports, cpu: total(ports, 'cpu'), memMB: total(ports, 'memMB'),
      }));
      const metricSort = sortColumn === 'cpu' || sortColumn === 'memMB';
      grouped.sort((a, b) => metricSort ? (sortDirection === 'asc' ? 1 : -1) * (a[sortColumn] - b[sortColumn]) : a.name.localeCompare(b.name));
      const entries = [];
      for (const group of grouped) {
        if (groupBy !== 'none') entries.push(['gap:' + group.name, group], ['g:' + group.name, group]);
        for (const p of group.ports) {
          const rankGroup = JSON.stringify([group.name, !!p.favorite, metricSort ? null : p[sortColumn]]);
          entries.push([rowKey(p), p, rankGroup]);
        }
      }
      // Follow live rankings except while the pointer is over a row.
      const layout = JSON.stringify([sortColumn, sortDirection, groupBy]);
      const holdOrder = layout === portLayout && tableBody.matches(':hover');
      portLayout = layout;

      Live.reconcile(tableBody, entries, (tr, item, key) => {
        if (key.startsWith('gap:')) return tr || Live.markup(null, '<tr class="group-gap"><td colspan="9"></td></tr>');
        if (key.startsWith('g:')) {
          const { name, ports, cpu, memMB } = item;
          if (!tr) tr = Live.markup(null, `<tr data-key="${esc(key)}" class="group-row"><td colspan="9">
            <div class="group-header ${collapsedGroups.has(name) ? 'collapsed' : ''}" onclick="toggleGroup(this)">
              <span class="group-chevron">▼</span><span class="group-name trunc" title="${esc(name)}">${esc(name.startsWith('/') ? tildify(name) : name)}</span>
              <span class="group-count">${ports.length}</span><span class="group-usage">${cpu.toFixed(1)}% CPU · ${formatMem(memMB)}</span>
              <button class="group-kill" onclick="event.stopPropagation();killGroup(this)" title="Kill all ${ports.length} in this group">✕</button>
            </div></td></tr>`);
          tr.firstElementChild.firstElementChild.classList.toggle('collapsed', collapsedGroups.has(name));
          Live.text(tr.querySelector('.group-count'), ports.length);
          Live.text(tr.querySelector('.group-usage'), `${cpu.toFixed(1)}% CPU · ${formatMem(memMB)}`);
          Live.attr(tr.querySelector('.group-kill'), 'title', `Kill all ${ports.length} in this group`);
          return tr;
        }
        if (!tr) { tr = document.createElement('tr'); tr.dataset.key = key; }
        const display = groupBy !== 'none' && collapsedGroups.has(groupKeyFor(item)) ? 'none' : '';
        if (tr.style.display !== display) tr.style.display = display;
        renderPortRow(tr, item);
        return tr;
      }, holdOrder);
    }

    function toggleGroup(headerEl) {
      const tr = headerEl.closest('tr');
      const group = tr.dataset.key.slice(2);
      const collapsed = headerEl.classList.toggle('collapsed');
      if (collapsed) collapsedGroups.add(group); else collapsedGroups.delete(group);
      saveView();
      let next = tr.nextElementSibling;
      while (next && !next.classList.contains('group-gap') && !next.querySelector('.group-header')) {
        next.style.display = collapsed ? 'none' : '';
        next = next.nextElementSibling;
      }
    }

    // ── Short-lived listeners ────────────────────────────────────────
    // The server hides listeners that didn't survive 2 scans and reports them here.
    let transientLog = [];

    function updateTransient() {
      const btn = $('transientBtn');
      const recent = transientLog;
      btn.style.display = recent.length ? '' : 'none';
      Live.text(btn, `${recent.length} short-lived`);
      const lines = recent.slice(0, 12).map(t =>
        `:${t.port}  ${t.procName || t.command}  pid ${t.pid}${t.launcher ? '  via ' + t.launcher.name : ''}  ${timeAgo(t.at)}`);
      btn.dataset.tip = `Listeners that lived under a few seconds (last 10 min), hidden from the table:\n${lines.join('\n')}`
        + (recent.length > 12 ? `\n+${recent.length - 12} more` : '');
    }

    // ── Load ports ───────────────────────────────────────────────────
    function handlePortsData(data, fromWS) {
      if (DevDock.tab === 'servers' && isAnyMenuOpen()) return;

      allPorts = data.ports || [];
      portsLoaded = true;
      healthMap = Object.fromEntries(allPorts.map(p => [p.port, p.health]));
      transientLog = data.transient || [];
      markDuplicates();
      announceDuplicates();

      // Only check notifications on WebSocket updates (not initial HTTP load)
      if (fromWS) checkNotifications();

      if (DevDock.tab === 'servers') {
        if (document.hidden || pressing) held = true; else renderTable();
      }
    }

    async function loadPorts(force) {
      try {
        const res = await fetch('/api/ports');
        const data = await res.json();
        handlePortsData(data, false);
        // After first successful load, seed the notified set and enable notifications
        if (!notifyReady) {
          notifiedPorts = new Set(allPorts.map(p => p.port));
          allPorts.forEach(p => { lastInfo[p.port] = p; });
          notifyReady = true;
        }
      } catch (err) {
        console.error('Failed to load ports', err);
      }
    }

    function connectWebSocket() {
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(`${proto}//${location.host}`);
      ws.onopen = () => { $('offlineBadge').style.display = 'none'; };

      ws.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data);
          if (data.type === 'ports') handlePortsData(data, true);
          if (data.type === 'source') handleSourceData(data);
          if (data.type?.startsWith('term-')) handleTermMessage(data);
          if (data.type === 'update') showUpdate(data);
          if (data.type === 'reaped') {
            const ports = data.reaped.map(r => ':' + r.port).join(', ');
            notify('Idle servers stopped', `Auto-killed ${data.reaped.length}: ${ports}`);
          }
        } catch {}
      };

      ws.onclose = () => {
        $('offlineBadge').style.display = '';
        // Reconnect after 2s
        setTimeout(connectWebSocket, 2000);
      };

      ws.onerror = () => ws.close();
    }

    // ── Settings modal ───────────────────────────────────────────────
    async function openSettings() {
      const [sRes, rRes] = await Promise.all([fetch('/api/settings'), fetch('/api/runtimes')]);
      currentSettings = await sRes.json();
      runtimeDefs = await rRes.json();

      $('showOther').checked = currentSettings.showOtherProcesses || false;
      $('notificationsToggle').checked = currentSettings.notifications !== false;
      $('rexHintToggle').checked = !currentSettings.rexHintOff;
      $('groupingDepth').value = String(currentSettings.groupingDepth ?? 1);
      $('showHistoryToggle').checked = currentSettings.showHistory !== false;
      $('showExportToggle').checked = currentSettings.showExport || false;
      $('usageHistoryToggle').checked = currentSettings.usageHistory !== false;
      $('usageDays').value = String(currentSettings.usageDays ?? 1);
      $('netAlwaysToggle').checked = currentSettings.netAlways === true;
      usageInfo();
      $('tabLabels').value = currentSettings.tabLabels || 'both';
      $('idleAfterHours').value = String(currentSettings.idleAfterHours ?? 24);
      $('autoKillIdle').checked = !!currentSettings.autoKillIdle;
      $('diskLowAlert').checked = currentSettings.diskLowAlert === true;
      $('diskLowGB').value = String(currentSettings.diskLowGB ?? 15);
      $('weeklyClean').checked = currentSettings.weeklyClean === true;
      $('autoUpdateToggle').checked = currentSettings.autoUpdate !== false;
      $('tmuxOpen').value = currentSettings.tmuxOpen || 'devdock';
      fillAgentSettings();
      loadAgentModels();
      editors = await fetch('/api/editors').then(r => r.json()).catch(() => []);
      $('editorSelect').innerHTML = editors.length
        ? editors.map(e => `<option ${e === editorName() ? 'selected' : ''}>${esc(e)}</option>`).join('')
        : '<option value="">None installed</option>';

      $('tabToggles').innerHTML = TabPrefs.TABS.filter(t => t.id !== 'home').map(t => `
        <div class="settings-row">
          <div><label for="tabpref-${t.id}">${t.name}</label><div class="sub">${t.blurb}</div></div>
          <label class="toggle"><input type="checkbox" id="tabpref-${t.id}" data-tabpref="${t.id}" ${(currentSettings.hiddenTabs || []).includes(t.id) ? '' : 'checked'} /><span class="toggle-slider"></span></label>
        </div>`).join('');

      const container = $('runtimeToggles');
      container.innerHTML = '';
      Object.entries(runtimeDefs).sort((a, b) => a[1].name.localeCompare(b[1].name)).forEach(([key, rt]) => {
        const enabled = currentSettings.runtimes?.[key]?.enabled ?? true;
        const div = document.createElement('div');
        div.className = 'runtime-toggle';
        div.title = `Matches: ${rt.commands.join(', ') || 'unrecognized processes'}`;
        div.innerHTML = `
          <div class="runtime-toggle-left">
            ${runtimeIconHTML(key, rt.color, rt.icon, 18)}
            <div class="runtime-toggle-info">
              <h4>${rt.name}</h4>
            </div>
          </div>
          <label class="toggle">
            <input type="checkbox" data-runtime="${key}" ${enabled ? 'checked' : ''} />
            <span class="toggle-slider"></span>
          </label>
        `;
        container.appendChild(div);
      });

      $('settingsModal').style.display = 'block';
    }

    // Only installed agents can be picked; the list comes from the agents source
    function fillAgentSettings() {
      const list = DevDock.sourceData.agents?.agents || [];
      const pick = list.find(a => a.installed && a.id === currentSettings.agent) || list.find(a => a.installed);
      $('agentsEnabled').checked = !!currentSettings.agentsEnabled;
      $('agentSelect').innerHTML = list.map(a => `<option value="${a.id}" ${a.installed ? '' : 'disabled'} ${a === pick ? 'selected' : ''}>${esc(a.label)}</option>`).join('');
      paintAgentCards();
      $('agentAccess').value = currentSettings.agentReadOnly ? 'readonly' : 'full';
      fillAgentModel();
      $('agentHint').textContent = list.some(a => a.installed) ? 'Runs headless in the background, in its own tmux session' : 'Install Claude Code, Codex or OpenCode to use this';
      document.querySelectorAll('.agents-dep').forEach(r => r.classList.toggle('is-off', !$('agentsEnabled').checked));
    }

    // The agent as a card with its logo; the hidden select keeps the value the save reads
    const AGENT_TINT = { claude: '#D97757', codex: '#10A37F', opencode: '#60A5FA' }; // each agent's own color on its card
    function paintAgentCards() {
      const list = DevDock.sourceData.agents?.agents || [];
      const cur = $('agentSelect').value;
      $('agentCards').innerHTML = list.length ? list.map(a => {
        const ico = AGENT_ICONS[a.label];
        const logo = ico ? `<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="${ico.d}"/></svg>` : `<span class="agent-card-glyph">${a.id === 'opencode' ? '\u232C' : '\u2726'}</span>`;
        return `<button type="button" role="radio" aria-checked="${a.id === cur}" class="agent-card ${a.id === cur ? 'on' : ''}" data-agent="${a.id}" ${a.installed ? '' : 'disabled'}
          title="${esc(a.installed ? `${a.label}${a.version ? ' ' + a.version : ''}` : `${a.label} isn't installed`)}" style="--ac:${AGENT_TINT[a.id] || 'var(--text)'}">
          <span class="agent-card-logo">${logo}</span><span class="agent-card-name">${esc(a.label)}</span>${a.installed ? '' : '<em>Not installed</em>'}</button>`;
      }).join('') : '<span class="agent-card-wait">Looking for agents\u2026</span>';
    }
    // each section's title gets its sidebar icon in a chip
    document.querySelectorAll('#settingsModal .settings-pane[data-pane]').forEach(p => {
      const svg = document.querySelector(`#settingsNav button[data-pane="${p.dataset.pane}"] svg`), t = p.querySelector('.pane-title');
      if (svg && t && !t.querySelector('.pane-ico')) t.insertAdjacentHTML('afterbegin', `<span class="pane-ico">${svg.outerHTML}</span>`);
    });
    $('agentCards').addEventListener('click', e => {
      const b = e.target.closest('[data-agent]:not([disabled])');
      if (!b || b.dataset.agent === $('agentSelect').value) return;
      $('agentSelect').value = b.dataset.agent;
      paintAgentCards();
      $('agentSelect').dispatchEvent(new Event('change', { bubbles: true }));
    });

    // Model and effort are kept per agent: their model names don't overlap. The lists come from
    // the agents themselves (Codex's model cache, `opencode models`); Claude's are its aliases.
    let agentModelData = null;
    const EFFORT = { minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max', ultra: 'Ultra' };
    async function loadAgentModels() {
      const d = await sourceAction('agents', 'models');
      if (d) { agentModelData = d; fillAgentModel(); }
    }
    function fillAgentModel() {
      const id = $('agentSelect').value, o = agentModelData?.[id] || { models: [], efforts: [] };
      const saved = currentSettings.agentModels?.[id] || '';
      const models = o.models.some(m => m.id === saved) || !saved ? o.models : [{ id: saved, label: saved }, ...o.models];
      const opt = m => `<option value="${esc(m.id)}">${esc(m.label)}${m.desc ? ` \u00B7 ${esc(m.desc)}` : ''}</option>`;
      const groups = [...new Set(models.map(m => m.group).filter(Boolean))];
      $('agentModel').innerHTML = `<option value="">Default${o.default ? ` (${esc(o.default)})` : ''}</option>`
        + (groups.length > 1 ? models.filter(m => !m.group).map(opt).join('') + groups.map(g => `<optgroup label="${esc(g)}">${models.filter(m => m.group === g).map(opt).join('')}</optgroup>`).join('') : models.map(opt).join(''));
      $('agentModel').value = saved;
      $('agentModelHint').textContent = { claude: 'From Claude Code\'s own model list', codex: 'From Codex\'s own model list', opencode: 'Every provider/model OpenCode knows' }[id] || 'What it thinks with';
      fillAgentEffort();
    }
    // a Codex model lists the efforts it takes; the others take their agent's set
    function fillAgentEffort() {
      const id = $('agentSelect').value, o = agentModelData?.[id] || { models: [], efforts: [] };
      const m = o.models.find(x => x.id === $('agentModel').value);
      const saved = currentSettings.agentEffort?.[id] || '';
      // until the lists arrive (or if they never do), keep what's saved so another setting's save can't blank it
      const list = !agentModelData ? (saved ? [saved] : []) : Array.isArray(m?.efforts) ? m.efforts : o.efforts; // [] = takes none
      $('agentEffort').innerHTML = '<option value="">Default</option>' + list.map(e => `<option value="${esc(e)}">${esc(EFFORT[e] || e)}</option>`).join('');
      $('agentEffort').value = list.includes(saved) ? saved : '';
    }

    function closeSettings() { $('settingsModal').style.display = 'none'; }

    // "Saved · Notifications on", "Saved · Python off", "Saved · Grouping depth 2"
    function describeChange(el) {
      const row = el?.closest('.settings-row, .runtime-toggle');
      const name = row?.querySelector('h4, label')?.textContent.trim();
      if (!name) return '';
      if (el.type === 'checkbox') return `${name} ${el.checked ? 'on' : 'off'}`;
      return `${name}: ${el.options?.[el.selectedIndex]?.text || el.value}`;
    }

    async function saveSettings(what) {
      const runtimes = {};
      $('runtimeToggles').querySelectorAll('input[data-runtime]').forEach(i => {
        runtimes[i.dataset.runtime] = { enabled: i.checked };
      });

      const notifs = $('notificationsToggle').checked;
      if (notifs) requestNotificationPermission();

      const newDepth = parseInt($('groupingDepth').value);
      groupingDepth = newDepth;

      const body = {
        runtimes,
        showOtherProcesses: $('showOther').checked,
        notifications: notifs,
        // live value unless this toggle changed: a "Don't show again" since the modal opened stays
        rexHintOff: what?.target?.id === 'rexHintToggle' ? !$('rexHintToggle').checked : !!currentSettings.rexHintOff,
        groupingDepth: newDepth,
        showHistory: $('showHistoryToggle').checked,
        showExport: $('showExportToggle').checked,
        usageHistory: $('usageHistoryToggle').checked,
        usageDays: parseInt($('usageDays').value),
        netAlways: $('netAlwaysToggle').checked,
        tabLabels: $('tabLabels').value,
        idleAfterHours: parseInt($('idleAfterHours').value),
        autoKillIdle: $('autoKillIdle').checked,
        diskLowAlert: $('diskLowAlert').checked,
        diskLowGB: parseInt($('diskLowGB').value),
        weeklyClean: $('weeklyClean').checked,
        autoUpdate: $('autoUpdateToggle').checked,
        editor: $('editorSelect').value,
        tmuxOpen: $('tmuxOpen').value,
        agentsEnabled: $('agentsEnabled').checked,
        agent: $('agentSelect').value,
        agentReadOnly: $('agentAccess').value === 'readonly',
        agentModels: { ...currentSettings.agentModels, [$('agentSelect').value]: $('agentModel').value.trim() },
        agentEffort: { ...currentSettings.agentEffort, [$('agentSelect').value]: $('agentEffort').value },
        // the toggles only when one changed; otherwise the live value (onboarding may have changed it)
        hiddenTabs: what?.target?.dataset?.tabpref
          ? [...$('tabToggles').querySelectorAll('input[data-tabpref]')].filter(i => !i.checked).map(i => i.dataset.tabpref)
          : currentSettings.hiddenTabs || [],
      };
      // kept now, not after the save: a quick agent switch must spread this, not the old map
      Object.assign(currentSettings, { agentModels: body.agentModels, agentEffort: body.agentEffort });

      const hintBefore = currentSettings.rexHintOff;
      const ok = await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }).then(r => r.ok).catch(() => false);
      if (!ok) return showToast('Could not save settings', 'warn', 'settings');
      // "Don't show again" during the save wins over what this save sent
      if (currentSettings.rexHintOff !== hintBefore) body.rexHintOff = currentSettings.rexHintOff;
      else if (what?.target?.id === 'rexHintToggle' && !body.rexHintOff) globalThis.RexHint?.rearm();

      const tabsChanged = JSON.stringify(TabPrefs.clean(currentSettings.hiddenTabs)) !== JSON.stringify(TabPrefs.clean(body.hiddenTabs));
      currentSettings = { ...currentSettings, ...body };
      if (tabsChanged) DevDock.applyTabs(body.hiddenTabs);
      updateExportVisibility(body.showExport);
      document.documentElement.dataset.tabs = body.tabLabels;
      document.querySelectorAll('.agents-dep').forEach(r => r.classList.toggle('is-off', !body.agentsEnabled));
      const label = typeof what === 'string' ? what : describeChange(what?.target);
      showToast(label ? `Saved \u00B7 ${label}` : 'Settings saved', 'success', 'settings');
      loadPorts(true);
    }

    // ── Group by (Servers): sub-tabs like Containers', ⌥1–3 (js/keys.js) ──
    const GROUP_MODES = ['none', 'project', 'session'];
    function setGroupBy(mode, render = true) {
      groupBy = mode;
      $('groupTabs').querySelectorAll('[data-g]').forEach(b => b.setAttribute('aria-selected', b.dataset.g === mode));
      tableBody.closest('.scroll').classList.toggle('grouped', mode !== 'none');
      saveView();
      portLayout = '';
      if (render) renderTable();
    }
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
    // Selection (js/selection.js) asks each tab what a row is and what it can do to many
    DevDockViews.servers = {
      render: renderTable,
      release() {
        if (portsLoaded) tableBody.replaceChildren();
        runtimePills.replaceChildren();
        $('serverPatterns').querySelector('.patterns').replaceChildren();
        patternSig = lastPillsKey = '';
        emptyStateEl.replaceChildren();
        portLayout = '';
      },
      pick(key) {
        const p = allPorts.find(x => rowKey(x) === key);
        return p && { kind: 'server', name: `:${p.port} ${p.procName || p.runtimeName}`, ref: String(p.pid), cwd: hasProject(p) ? p.scriptPath : '', raw: p, facts: {
          port: p.port, pid: p.pid, command: p.command, runtime: `${p.runtimeName}${p.version ? ' ' + p.version : ''}`, folder: p.scriptPath,
          'git branch': p.branch, cpu: `${(p.cpu || 0).toFixed(1)}%`, memory: formatMem(p.memMB || 0), started: p.startedAt ? timeAgo(p.startedAt) : '',
          health: healthMap[p.port], idle: p.idle ? 'yes, no CPU activity' : '', orphan: p.orphan ? 'yes, its parent process exited' : '',
          'started by': p.launcher?.name, 'tmux pane': p.tmux?.target, 'also running from this folder': p.dupOf?.map(d => ':' + d.port).join(' '),
        } };
      },
      bulk(items) {
        const pids = [...new Set(items.map(i => i.raw.pid))];
        return [{ label: `Kill ${pids.length}`, danger: true, run: () => killPids(items.map(i => i.raw), `Kill ${pids.length} process${pids.length > 1 ? 'es' : ''}?`) }];
      },
    };
    function handleSourceData(m) {
      DevDock.sourceData[m.id] = m.data;
      // k8s data belongs to the Containers tab's Kubernetes mode
      if (m.id === DevDock.tab || m.id === 'k8s' && DevDock.tab === 'containers' && DevDockViews.containers?.k8sMode()) renderActiveView(true);
      document.dispatchEvent(new CustomEvent('devdock:source', { detail: m.id }));
    }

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

$('settingsBtn').addEventListener('click', openSettings);
    $('modalClose').addEventListener('click', closeSettings);
    // Auto-save: every toggle/select change persists immediately
    // runs before the modal's save: the model and effort shown must be the new agent's
    $('agentSelect').addEventListener('change', fillAgentModel);
    $('agentModel').addEventListener('change', fillAgentEffort);
    $('settingsModal').addEventListener('change', saveSettings);
    // Esc always closes settings, whatever has focus inside it
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && $('settingsModal').style.display !== 'none' && $('confirmModal').style.display === 'none') {
        e.stopImmediatePropagation();
        closeSettings();
      }
    }, true);
    $('modalOverlay').addEventListener('click', (e) => { if (e.target === $('modalOverlay')) closeSettings(); });

    // ── Settings panes: one section at a time, last one remembered ────
    // Version, build, and a check against the newest GitHub release
    fetch('/api/version').then(r => r.json()).then(v => { $('appVersion').textContent = v.version; $('appBuild').textContent = v.build; }).catch(() => {});
    // The app downloads and verifies updates itself; a browser tab only links to the release
    let update = null;
    function showUpdate(u) {
      update = u;
      const b = $('updateCheck'), st = $('updateStatus'), pill = $('updateBadge');
      const ready = u.state === 'ready';
      pill.style.display = ready ? '' : 'none';
      pill.textContent = `Restart to update to ${u.latest}`;
      $('autoUpdateRow').style.display = u.canInstall ? '' : 'none';
      b.disabled = u.state === 'checking' || u.state === 'downloading';
      b.textContent = { checking: 'Checking…', downloading: `Downloading${u.progress ? ` ${u.progress}%` : '…'}`, ready: 'Restart to update' }[u.state]
        || (u.available && u.canInstall ? `Install ${u.latest}` : 'Check for updates');
      st.innerHTML = u.state === 'error' ? ' · ' + esc(u.error)
        : !u.checkedAt && !u.available ? ''
        : ' · ' + (!u.available ? "You're on the latest version"
          : u.canInstall ? `<b>${esc(u.latest)}</b> ${ready ? 'is ready' : 'is out'}. <a href="${esc(u.url)}" target="_blank">What's new</a>`
          : `<b>${esc(u.latest)}</b> is out. <a href="${esc(u.url)}" target="_blank">Download it</a>`);
    }
    async function installUpdate() {
      $('updateBadge').disabled = $('updateCheck').disabled = true;
      $('updateBadge').textContent = $('updateCheck').textContent = update?.state === 'ready' ? 'Restarting…' : 'Downloading…';
      const r = await fetch('/api/update/install', { method: 'POST' }).then(r => r.json()).catch(() => ({ error: 'DevDock stopped answering' }));
      if (r.error) { showToast(r.error, 'warn'); $('updateBadge').disabled = false; fetch('/api/update').then(r => r.json()).then(showUpdate).catch(() => {}); }
    }
    $('updateBadge').addEventListener('click', installUpdate);
    $('updateCheck').addEventListener('click', async () => {
      if (update?.canInstall && (update.state === 'ready' || update.available)) return installUpdate();
      $('updateCheck').disabled = true; $('updateCheck').textContent = 'Checking…';
      const u = await fetch('/api/update').then(r => r.json()).catch(e => ({ error: e.message }));
      if (u.error && !u.state) { $('updateStatus').textContent = ' · ' + u.error; $('updateCheck').textContent = 'Try again'; $('updateCheck').disabled = false; }
      else showUpdate(u.state ? u : { ...update, state: 'error', error: u.error });
    });
    const PANE_KEY = 'devdock:settings-pane';
    function showPane(name) {
      const btns = [...$('settingsNav').querySelectorAll('button[data-pane]')];
      if (!btns.some(b => b.dataset.pane === name)) name = btns[0].dataset.pane;
      btns.forEach(b => b.classList.toggle('active', b.dataset.pane === name));
      document.querySelectorAll('.settings-pane').forEach(p => p.classList.toggle('active', p.dataset.pane === name));
      try { localStorage.setItem(PANE_KEY, name); } catch {}
    }
    $('settingsNav').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-pane]');
      if (b) showPane(b.dataset.pane);
    });
    let initialPane = 'general';
    try { initialPane = localStorage.getItem(PANE_KEY) || 'general'; } catch {}
    showPane(initialPane);
    document.addEventListener('keydown', (e) => {
      if ($('settingsModal').style.display === 'none' || !['ArrowUp', 'ArrowDown'].includes(e.key)) return;
      if (['SELECT', 'INPUT'].includes(e.target.tagName) && e.target.type !== 'checkbox') return;
      e.preventDefault();
      const btns = [...$('settingsNav').querySelectorAll('button[data-pane]')];
      const i = btns.findIndex(b => b.classList.contains('active'));
      showPane(btns[(i + (e.key === 'ArrowDown' ? 1 : btns.length - 1)) % btns.length].dataset.pane);
    });

    // what the usage history holds, in plain words (usage.rs)
    async function usageInfo() {
      const i = await sourceAction('home', 'usageInfo');
      if (!i) return;
      const size = i.bytes >= 1e6 ? `${(i.bytes / 1e6).toFixed(1)} MB` : `${Math.ceil(i.bytes / 1e3)} KB`;
      const keep = +$('usageDays').value * 24, h = i.bytes ? Math.min(keep, (Date.now() - i.since) / 36e5) : 0;
      const dur = h < 1 ? `${Math.max(1, Math.round(h * 60))} min` : `${Math.round(h)} h`;
      $('usageFill').style.width = `${h / keep * 100}%`;
      $('usageInfo').textContent = i.bytes ? `${dur} of ${keep} h · ${size}` : 'Nothing yet';
      $('usageReveal').title = tildify(i.path);
    }
    $('usageDays').addEventListener('change', usageInfo);
    $('usageReveal').addEventListener('click', () => sourceAction('home', 'usageReveal'));
    $('clearUsage').addEventListener('click', async () => {
      if (!await confirmDialog('Delete all recorded app usage?', 'This can\'t be undone. Recording carries on if it\'s on.', 'Delete')) return;
      if (await sourceAction('home', 'usageClear')) { showToast('App usage deleted'); usageInfo(); }
    });

    $('clearHistory').addEventListener('click', async () => {
      if (!await confirmDialog('Clear all port history?', '', 'Clear')) return;
      await fetch('/api/history', { method: 'DELETE' });
      showToast('History cleared');
    });

    $('showOnboarding').addEventListener('click', () => { closeSettings(); Onboarding.open(currentSettings); });

    $('enableAll').addEventListener('click', () => {
      $('runtimeToggles').querySelectorAll('input[data-runtime]').forEach(i => i.checked = true);
      saveSettings('All runtimes on');
    });
    $('disableAll').addEventListener('click', () => {
      $('runtimeToggles').querySelectorAll('input[data-runtime]').forEach(i => i.checked = false);
      saveSettings('All runtimes off');
    });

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
