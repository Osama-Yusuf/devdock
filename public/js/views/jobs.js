// Jobs tab: launchd agents and daemons and the crontab (sources/jobs.rs). Read-only.
// A row opens to show `launchctl print` and the tail of its logs.
(function () {
  const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
  const pad = n => String(n).padStart(2, '0');
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const every = s => s % 86400 === 0 ? (s === 86400 ? 'Every day' : `Every ${s / 86400} days`)
    : s % 3600 === 0 ? (s === 3600 ? 'Every hour' : `Every ${s / 3600} hours`)
    : s % 60 === 0 ? (s === 60 ? 'Every minute' : `Every ${s / 60} minutes`) : `Every ${plural(s, 'second')}`;

  // one StartCalendarInterval dict: launchd treats a missing key as "every"
  function calendar(c) {
    const h = c.Hour, m = c.Minute;
    const time = h != null ? (m != null ? `at ${pad(h)}:${pad(m)}` : `every minute ${pad(h)}:00\u2013${pad(h)}:59`)
      : m != null ? `hourly at :${pad(m)}` : 'every minute';
    const wd = c.Weekday != null && (DAYS[c.Weekday] ?? 'day ' + c.Weekday), inMonth = c.Month != null ? ` in month ${c.Month}` : '';
    const days = wd && c.Day != null ? `On day ${c.Day} or any ${wd}${inMonth || ' of the month'}` // launchd: either matches, both within Month
      : wd ? `Every ${wd}${inMonth}`
      : c.Day != null ? `Day ${c.Day} of ${c.Month != null ? 'month ' + c.Month : 'every month'}`
      : c.Month != null ? `Every day in month ${c.Month}` : '';
    if (days) return `${days} ${time}`;
    return time.startsWith('at ') ? `Daily ${time}` : time[0].toUpperCase() + time.slice(1);
  }

  const CRON_AT = { '@reboot': 'At startup', '@hourly': 'Hourly', '@daily': 'Daily', '@midnight': 'Daily', '@weekly': 'Weekly', '@monthly': 'Monthly', '@yearly': 'Yearly', '@annually': 'Yearly' };
  const num = s => /^\d+$/.test(s);
  function cron(expr) {
    if (CRON_AT[expr]) return CRON_AT[expr];
    const [m, h, dom, mon, dow] = expr.split(/\s+/);
    const rest = [dom, mon, dow].every(x => x === '*');
    if (rest && h === '*' && m === '*') return 'Every minute';
    if (rest && h === '*' && /^\*\/\d+$/.test(m)) {
      const n = +m.slice(2);
      if (n && 60 % n === 0) return every(n * 60);
      if (n) return `Hourly at minutes ${Array.from({ length: Math.ceil(60 / n) }, (_, i) => i * n).join(', ')}`;
    }
    if (rest && h === '*' && num(m)) return `Hourly at :${pad(m)}`;
    if (num(m) && num(h) && dom === '*' && mon === '*') {
      const at = `at ${pad(h)}:${pad(m)}`;
      if (dow === '*') return `Daily ${at}`;
      if (dow === '1-5') return `Weekdays ${at}`;
      if (num(dow)) return `Every ${DAYS[+dow] || 'day ' + dow} ${at}`;
    }
    return `cron ${expr}`;
  }

  // the schedule sources/jobs.rs sends, in plain English
  function schedule(s, scope) {
    if (!s) return 'On demand';
    if (s.cron) return cron(s.cron);
    const parts = [];
    if (s.calendar) {
      const list = [].concat(s.calendar);
      parts.push(list.length > 3 ? `${list.length} times on a calendar` : list.map(calendar).join(', '));
    }
    if (s.interval) parts.push(every(s.interval));
    if (s.keepAlive) parts.push(s.keepAlive === true ? 'Always running' : 'Kept alive when needed');
    if (s.runAtLoad) parts.push(scope === 'daemon' ? 'At boot' : 'At login');
    return parts.join(' · ') || 'On demand';
  }

  const FILTERS = [['all', 'All'], ['user', 'User'], ['system-agent', 'System agents'], ['daemon', 'Daemons'], ['cron', 'Cron']];
  const SCOPE = { user: 'User', 'system-agent': 'System agent', daemon: 'Daemon' };
  const data = () => DevDock.sourceData.jobs?.jobs || [];
  const group = j => j.kind === 'cron' ? 'cron' : j.scope;
  let filter = 'all', open = null;
  const details = new Map();
  try { filter = localStorage.getItem('devdock:jobs-filter') || 'all'; } catch {}

  // a non-zero exit while not running; negative is a signal (launchd stopping it), not a failure
  const failed = j => !j.pid && j.lastExit > 0;

  function status(j) {
    if (j.pid) return `<span class="chip chip-live" title="PID ${j.pid}">running</span>`;
    if (failed(j)) return `<span class="chip chip-dup" title="It last exited with status ${j.lastExit}">exit ${esc(String(j.lastExit))}</span>`;
    if (j.lastExit < 0) return `<span class="code" title="Last stopped by signal ${-j.lastExit}">stopped</span>`;
    if (j.loaded === false) return '<span class="chip chip-idle" title="Not in launchctl list">not loaded</span>';
    if (j.loaded == null) return '<span class="code" title="Daemons run as root: only their plist can be read">—</span>';
    return '<span class="code">loaded</span>';
  }

  function detailHTML(j) {
    const d = details.get(j.id);
    const fact = (k, v) => v ? `<div><span>${k}</span><code title="${esc(v)}">${esc(v)}</code></div>` : '';
    const pre = (title, text) => `<div class="job-pre"><span>${title}</span><pre>${esc(text || '')}</pre></div>`;
    const log = (k, title) => j.kind === 'launchd' ? pre(title, j[k] ? (d ? d.error || d[k] || '(empty)' : 'Loading…') : 'No log configured') : '';
    return `<tr class="app-detail"><td colspan="5">
      <div class="app-facts">${fact('Plist', j.path)}${fact('Program', j.program)}${fact('Stdout', j.stdout)}${fact('Stderr', j.stderr)}</div>
      ${j.kind === 'launchd' ? pre('launchctl print', d ? d.error || d.print : 'Loading…') : ''}${log('stdout', 'Output (tail)')}${log('stderr', 'Errors (tail)')}
    </td></tr>`;
  }

  function rowHTML(j) {
    return `<tr class="job-row${open === j.id ? ' is-open' : ''}" data-id="${esc(j.id)}" role="button" tabindex="0" aria-expanded="${open === j.id}" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();this.click()}" onclick="DevDockViews.jobs.toggle(this.dataset.id)">
      <td class="col-name"><span class="trunc" title="${esc(j.label)}">${esc(j.label)}</span></td>
      <td><span class="chip chip-mux">${j.kind === 'cron' ? 'cron' : SCOPE[j.scope]}</span></td>
      <td>${esc(schedule(j.schedule, j.scope))}</td>
      <td>${status(j)}</td>
      <td class="col-path"><span class="code trunc" title="${esc(j.program)}">${esc(j.program || '—')}</span></td>
    </tr>${open === j.id ? detailHTML(j) : ''}`;
  }

  function render() {
    if (DevDock.tab !== 'jobs') return;
    const all = DevDock.sourceData.jobs?.jobs;
    const q = searchInput.value.trim().toLowerCase();
    const list = (all || []).filter(j => (filter === 'all' || group(j) === filter)
      && (!q || [j.label, j.program, j.path, schedule(j.schedule, j.scope)].join(' ').toLowerCase().includes(q)));
    document.getElementById('viewStats').html = all ? `
      <div class="stat"><span class="stat-value">${all.length}</span><span class="stat-label">jobs</span></div>
      <div class="stat"><span class="stat-value">${all.filter(j => j.pid).length}</span><span class="stat-label">running</span></div>
      <div class="stat"><span class="stat-value">${all.filter(failed).length}</span><span class="stat-label">failed</span></div>` : '';
    document.getElementById('viewTools').html = '';
    setViewResult(list.length, (all || []).length);
    const seg = `<div class="subbar"><div class="subtabs" role="tablist">${FILTERS.map(([k, l]) => `<button role="tab" class="txt" aria-selected="${filter === k}" onclick="DevDockViews.jobs.setFilter('${k}')">${l}${k === 'all' ? '' : `<span class="seg-n">${(all || []).filter(j => group(j) === k).length}</span>`}</button>`).join('')}</div></div>`;
    document.getElementById('jobsView').html = seg + (list.length ? `
      <div class="scroll"><table class="jobs-table">
        <thead><tr><th>Job</th><th>Kind</th><th>Schedule</th><th>Status</th><th>Runs</th></tr></thead>
        <tbody>${list.map(rowHTML).join('')}</tbody>
      </table></div>`
      : !all ? '<div class="empty-view">Looking for jobs…</div>' : q ? emptyMatch('jobs')
      : emptyHero({ title: 'No scheduled jobs here', text: 'launchd agents and daemons and your crontab show up here, with when they run and their logs.' }));
  }

  async function toggle(id) {
    open = open === id ? null : id;
    details.delete(id); // a reopened row reads it fresh
    render();
    if (!open || data().find(j => j.id === id)?.kind !== 'launchd') return; // cron has nothing more to fetch
    let error;
    const r = await sourceAction('jobs', 'detail', { id }, e => { error = e; });
    details.set(id, r || { error: `Couldn't read it: ${error}` });
    render();
  }

  const api = { render, toggle, schedule, leave() { details.clear(); open = null; }, setFilter(f) { filter = f; try { localStorage.setItem('devdock:jobs-filter', f); } catch {} render(); } };
  if (typeof DevDockViews !== 'undefined') DevDockViews.jobs = api;
  if (typeof module !== 'undefined') module.exports = api;
})();
