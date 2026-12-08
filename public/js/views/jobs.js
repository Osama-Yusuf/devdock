// Jobs tab: launchd agents and daemons and the crontab (sources/jobs.rs).
// A row opens to show `launchctl print` and the tail of its logs. Your own LaunchAgents and
// crontab lines can be created, edited, enabled or disabled, run and deleted from a small form.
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

  // The form's schedule presets as what the scheduler stores: plist keys for launchd, an expression for cron.
  // null: that preset doesn't fit (a raw cron expression on launchd)
  function toSchedule(p, scheduler) {
    const [h, m] = String(p.time || '0:0').split(':').map(Number);
    const n = +p.n;
    // cron steps restart each hour (or day): only even ones keep the gap the form promises
    const step = n < 60 && 60 % n === 0 ? `*/${n} * * * *` : n % 60 === 0 && 24 % (n / 60) === 0 ? `0 */${n / 60} * * *` : null;
    if (scheduler === 'cron') return {
      minutes: n > 0 ? step : null, hourly: `${p.minute} * * * *`, daily: `${m} ${h} * * *`,
      weekly: `${m} ${h} * * ${p.weekday}`, boot: '@reboot', cron: (p.expr || '').trim(),
    }[p.kind] ?? null;
    return {
      minutes: { StartInterval: p.n * 60 }, hourly: { StartCalendarInterval: { Minute: +p.minute } },
      daily: { StartCalendarInterval: { Hour: h, Minute: m } },
      weekly: { StartCalendarInterval: { Weekday: +p.weekday, Hour: h, Minute: m } }, login: { RunAtLoad: true },
    }[p.kind] ?? null;
  }

  // A row's schedule as a preset, for the edit form. Anything the presets can't say is 'keep'
  function fromSchedule(j) {
    const s = j.schedule || {}, time = c => `${pad(c.Hour)}:${pad(c.Minute)}`;
    if (j.kind === 'cron') return { kind: 'cron', expr: s.cron };
    const keys = Object.keys(s);
    if (keys.length !== 1) return { kind: 'keep' };
    if (s.interval && s.interval % 60 === 0 && s.interval <= 86400) return { kind: 'minutes', n: s.interval / 60 };
    if (s.runAtLoad) return { kind: 'login' };
    const c = s.calendar, ck = c && !Array.isArray(c) ? Object.keys(c).sort().join() : '';
    if (ck === 'Minute') return { kind: 'hourly', minute: c.Minute };
    if (ck === 'Hour,Minute') return { kind: 'daily', time: time(c) };
    if (ck === 'Hour,Minute,Weekday') return { kind: 'weekly', weekday: c.Weekday, time: time(c) };
    return { kind: 'keep' };
  }

  const editable = j => j.kind === 'cron' || (j.kind === 'launchd' && j.scope === 'user');
  const PRESETS = [['minutes', 'Every N minutes'], ['hourly', 'Hourly'], ['daily', 'Daily at'], ['weekly', 'Weekly'], ['login', 'At login'], ['boot', 'At boot (@reboot)'], ['cron', 'Cron expression']];
  const ONLY = { login: 'launchd', boot: 'cron', cron: 'cron' };
  // the Schedule presets a scheduler offers
  const presetsFor = scheduler => PRESETS.map(p => p[0]).filter(k => !ONLY[k] || ONLY[k] === scheduler);

  // What the command box shows and whether it can change: a DevDock-made [/bin/sh, -c, X] job edits X;
  // any other argv is shown shell-quoted and left alone (it is never parsed back)
  const { shq: quote, rowMenu } = typeof DevDockRow !== 'undefined' ? DevDockRow : require('../rowmenu.js');
  function commandOf(j) {
    if (!j || j.kind === 'cron') return { text: j?.program || '', editable: true };
    const a = j.args || [];
    if (!j.hasProgram && a.length === 3 && a[0] === '/bin/sh' && a[1] === '-c') return { text: a[2], editable: true };
    return { text: a.length ? a.map(quote).join(' ') : j.program || '', editable: false };
  }

  // the form's markup; esc comes from dashboard.js, a plain one for tests
  const escape = s => typeof esc === 'function' ? esc(s) : String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
  function formHTML(j, schedulers) {
    const esc = escape;
    const p = Object.assign({ n: 15, minute: 0, time: '09:00', weekday: 1, expr: '0 * * * *' }, j ? fromSchedule(j) : { kind: 'daily' });
    const cmd = commandOf(j);
    const opt = (v, l, on) => `<option value="${v}"${on ? ' selected' : ''}>${l}</option>`;
    return `<form class="modal job-form" role="dialog" aria-label="${j ? 'Edit job' : 'New job'}">
      <div class="modal-header"><div class="modal-title">${j ? 'Edit job' : 'New job'}</div><button type="button" class="modal-close" data-close aria-label="Close">&times;</button></div>
      ${j ? '' : `<label>Scheduler<select name="scheduler">${schedulers.map(x => opt(x, x === 'cron' ? 'cron (your crontab)' : 'launchd (a LaunchAgent)')).join('')}</select></label>`}
      <label data-for="launchd">Label<input name="label" required pattern="[A-Za-z0-9._\\-]+" placeholder="com.me.backup" value="${esc(j && j.kind === 'launchd' ? j.label : '')}"${j ? ' disabled' : ''}></label>
      <label>Command<input name="command" required placeholder="~/bin/backup.sh --quiet" value="${esc(cmd.text)}"${cmd.editable ? '' : ' disabled title="Only a /bin/sh -c job\'s command can be edited here"'}></label>
      <label>Schedule<select name="kind">${p.kind === 'keep' ? opt('keep', `Keep: ${esc(schedule(j.schedule, j.scope))}`, true) : ''}${PRESETS.map(([k, l]) => opt(k, l, p.kind === k)).join('')}</select></label>
      <div class="job-when">
        <label data-kind="minutes">Every<input name="n" type="number" min="1" max="1440" value="${p.n}"> minutes</label>
        <label data-kind="hourly">At minute<input name="minute" type="number" min="0" max="59" value="${p.minute}"></label>
        <label data-kind="weekly">On<select name="weekday">${DAYS.slice(0, 7).map((d, i) => opt(i, d, +p.weekday === i)).join('')}</select></label>
        <label data-kind="daily weekly">At<input name="time" type="time" value="${p.time}"></label>
        <label data-kind="cron">Expression<input name="expr" class="code" value="${esc(p.expr || '')}" placeholder="m h dom mon dow"></label>
      </div>
      <div class="job-hint" data-for="cron">% is sent literally (DevDock writes it as \\% for cron).</div>
      <div class="job-form-err" role="alert"></div>
      <div class="modal-footer"><button type="button" class="btn-cancel" data-close>Cancel</button><button class="btn-primary">${j ? 'Save' : 'Create'}</button></div>
    </form>`;
  }

  function form(j) {
    const schedulers = DevDock.sourceData.jobs?.schedulers || ['launchd'];
    const cmd = commandOf(j);
    const el = document.createElement('div');
    el.className = 'modal-overlay';
    el.style.display = 'flex';
    el.html = formHTML(j, schedulers);
    const f = el.querySelector('form');
    const scheduler = () => j ? j.kind : f.scheduler.value;
    const sync = () => {
      f.querySelectorAll('[data-for]').forEach(x => { x.hidden = scheduler() !== x.dataset.for; });
      f.label.required = !j && scheduler() === 'launchd';
      const shown = presetsFor(scheduler());
      for (const o of f.kind.options) if (o.value !== 'keep') o.hidden = !shown.includes(o.value);
      if (f.kind.selectedOptions[0]?.hidden) f.kind.value = 'daily';
      f.querySelectorAll('[data-kind]').forEach(x => { x.hidden = !x.dataset.kind.split(' ').includes(f.kind.value); });
    };
    f.onchange = sync;
    const close = () => el.remove();
    el.querySelectorAll('[data-close]').forEach(b => { b.onclick = close; });
    el.onkeydown = e => { if (e.key === 'Escape') close(); };
    f.onsubmit = async e => {
      e.preventDefault();
      const v = Object.fromEntries(new FormData(f));
      const sched = v.kind === 'keep' ? null : toSchedule(v, scheduler());
      const err = f.querySelector('.job-form-err');
      if (v.kind !== 'keep' && !sched) { err.textContent = 'Cron can only repeat every N minutes when N divides 60, or every 1, 2, 3, 4, 6, 8, 12 or 24 hours.'; return; }
      const body = { schedule: sched };
      if (cmd.editable && (!j || v.command !== cmd.text)) body.command = v.command; // unchanged: the server keeps it as written
      if (j) body.id = j.id; else Object.assign(body, { scheduler: v.scheduler, label: v.label });
      const go = f.querySelector('.btn-primary');
      go.disabled = true;
      const ok = await sourceAction('jobs', j ? 'save' : 'create', body, m => { err.textContent = m; });
      go.disabled = false;
      if (ok) { close(); showToast(ok.message || (j ? 'Job saved' : 'Job created')); }
    };
    document.body.appendChild(el);
    sync();
    (j ? f.command : f.querySelector('input:not([hidden]), select')).focus();
  }

  // ask first where it can't be taken back lightly; true to go ahead
  // one wording for a row's button and the selection bar
  const WORDING = {
    delete: { verb: 'Delete', body: () => 'A backup is kept in DevDock\'s data folder.' },
    disable: { verb: 'Disable', body: (j, n) => n > 1 ? 'They won\'t run until you enable them.'
      : j.kind === 'cron' ? 'The line is commented out until you enable it.' : 'It stops and won\'t run until you enable it.' },
  };
  async function confirmAct(action, jobs, note = '') {
    const w = WORDING[action], j = jobs[0], n = jobs.length;
    if (!w) return true;
    return !!await confirmDialog(`${w.verb} ${n > 1 ? plural(n, 'job') : j.kind === 'cron' ? 'this cron line' : j.label}?`, w.body(j, n) + note, w.verb);
  }
  async function doAct(j, action) {
    const id = j.id, name = j.kind === 'cron' ? `cron: ${j.program}` : j.label;
    const r = action === 'enable' || action === 'disable'
      ? await sourceAction('jobs', 'toggle', { id, enable: action === 'enable' })
      : await sourceAction('jobs', action, { id });
    if (r) showToast(`${{ delete: 'Deleted', enable: 'Enabled', disable: 'Disabled', run: 'Started' }[action]} ${name}`);
  }
  async function reveal(id) { await sourceAction('jobs', 'reveal', { id }); } // a failure toasts from sourceAction
  async function act(id, action) {
    const j = data().find(x => x.id === id);
    if (j && await confirmAct(action, [j])) await doAct(j, action);
  }

  const FILTERS = [['all', 'All'], ['user', 'Mine'], ['app', 'App'], ['system-agent', 'System agents'], ['daemon', 'Daemons'], ['cron', 'Cron']];
  const SCOPE = { user: 'User', app: 'App', 'system-agent': 'System agent', daemon: 'Daemon' };
  const data = () => DevDock.sourceData.jobs?.jobs || [];
  const group = j => j.kind === 'cron' ? 'cron' : j.app ? 'app' : j.scope;
  let filter = 'all', open = null, showSystem = false;
  const details = new Map();
  try { filter = localStorage.getItem('devdock:jobs-filter') || 'all'; showSystem = localStorage.getItem('devdock:jobs-system') === '1'; } catch {}
  // your own jobs (Mine and Cron) unless app and system ones are asked for
  const SYSTEM = ['app', 'system-agent', 'daemon'];
  const scoped = (all, sys) => sys ? all : all.filter(j => !SYSTEM.includes(group(j)));
  const filtersFor = sys => sys ? FILTERS : FILTERS.filter(f => !SYSTEM.includes(f[0]));

  // a non-zero exit while not running; negative is a signal (launchd stopping it), not a failure
  const failed = j => !j.pid && j.lastExit > 0;

  function status(j) {
    if (j.pid) return `<span class="chip chip-live" title="PID ${j.pid}">running</span>`;
    if (failed(j)) return `<span class="chip chip-dup" title="It last exited with status ${j.lastExit}">exit ${esc(String(j.lastExit))}</span>`;
    if (j.lastExit < 0) return `<span class="code" title="Last stopped by signal ${-j.lastExit}">stopped</span>`;
    if (j.loaded === false && j.kind === 'cron') return '<span class="chip chip-idle" title="Commented out by DevDock">disabled</span>';
    if (j.loaded === false) return '<span class="chip chip-idle" title="Not in launchctl list">not loaded</span>';
    if (j.loaded == null) return '<span class="code" title="Daemons run as root: only their plist can be read">—</span>';
    return '<span class="code">loaded</span>';
  }

  function detailHTML(j) {
    const d = details.get(j.id);
    const fact = (k, v) => v ? `<div><span>${k}</span><code title="${esc(v)}">${esc(v)}</code></div>` : '';
    const pre = (title, text) => `<div class="job-pre"><span>${title}</span><pre>${esc(text || '')}</pre></div>`;
    const log = (k, title) => j.kind === 'launchd' ? pre(title, j[k] ? (d ? d.error || d[k] || '(empty)' : 'Loading…') : 'No log configured') : '';
    const acts = `<div class="bulk-actions">${actionsOf(j).map(x => actBtn(x, 'bulk-btn')).join('')}</div>`;
    return `<tr class="app-detail job-detail"><td colspan="6">${acts}
      <div class="app-facts">${fact('Plist', j.path)}${fact('Program', j.program)}${fact('Stdout', j.stdout)}${fact('Stderr', j.stderr)}</div>
      ${j.kind === 'launchd' ? pre('launchctl print', d ? d.error || d.print : 'Loading…') : ''}${log('stdout', 'Output (tail)')}${log('stderr', 'Errors (tail)')}
    </td></tr>`;
  }

  // what a job offers, for both its ⋯ menu and its open detail: [label, onclick, class, data-v].
  // The id rides in data-id, never inside the script.
  function actionsOf(j) {
    const a = (act, l, cls = '') => [l, `DevDockViews.jobs.act(this.dataset.id,'${act}')`, cls];
    return [
      editable(j) && ['Edit', 'DevDockViews.jobs.edit(this.dataset.id)'],
      editable(j) && (j.loaded === false ? a('enable', 'Enable') : a('disable', 'Disable')),
      editable(j) && j.kind === 'launchd' && j.loaded && a('run', 'Run now'),
      j.kind === 'launchd' && j.path && ['Show plist in Finder', 'DevDockViews.jobs.reveal(this.dataset.id)'],
      ['Copy label', `copyText(this.dataset.v, 'Label')`, '', j.label],
      j.program && ['Copy command', `copyText(this.dataset.v, 'Command')`, '', commandOf(j).text],
      editable(j) && a('delete', 'Delete', 'danger'),
    ].filter(Boolean).map(x => Object.assign(x, { id: j.id }));
  }
  const actBtn = (x, base = '') => { const [l, on, cls = '', v] = x;
    return `<button class="${base} ${cls}" onclick="${escape(on)}" data-id="${escape(x.id)}"${v != null ? ` data-v="${escape(v)}"` : ''}>${l}</button>`; };

  // the row's ⋯, the same markup as every other tab's
  function menuHTML(j, n) {
    const items = actionsOf(j).map(x => (x[2] === 'danger' ? '<div class="actions-divider"></div>' : '') + actBtn(x)).join('');
    return `<td class="actions-cell" style="text-align:right;">${rowMenu(`job-${n}`, items)}</td>`;
  }

  function rowHTML(j, n) {
    return `<tr class="job-row${open === j.id ? ' is-open' : ''}" data-key="${esc(j.id)}" role="button" tabindex="0" aria-expanded="${open === j.id}">
      <td class="col-name"><span class="trunc" title="${esc(j.label)}">${esc(j.label)}</span></td>
      <td><span class="chip chip-mux">${j.kind === 'cron' ? 'cron' : SCOPE[group(j)]}</span></td>
      <td>${esc(schedule(j.schedule, j.scope))}</td>
      <td>${status(j)}</td>
      <td class="col-path"><span class="code trunc" title="${esc(j.program)}">${esc(j.program || '—')}</span></td>
      ${menuHTML(j, n)}
    </tr>${open === j.id ? detailHTML(j) : ''}`;
  }

  function render() {
    if (DevDock.tab !== 'jobs') return;
    const all = DevDock.sourceData.jobs?.jobs && scoped(DevDock.sourceData.jobs.jobs, showSystem);
    if (!showSystem && SYSTEM.includes(filter)) filter = 'all';
    const q = searchInput.value.trim().toLowerCase();
    const list = (all || []).filter(j => (filter === 'all' || group(j) === filter)
      && (!q || [j.label, j.program, j.path, schedule(j.schedule, j.scope)].join(' ').toLowerCase().includes(q)));
    document.getElementById('viewStats').html = all ? `
      <div class="stat"><span class="stat-value">${all.length}</span><span class="stat-label">jobs</span></div>
      <div class="stat"><span class="stat-value">${all.filter(j => j.pid).length}</span><span class="stat-label">running</span></div>
      <div class="stat"><span class="stat-value">${all.filter(failed).length}</span><span class="stat-label">failed</span></div>` : '';
    document.getElementById('viewTools').html = all ? '<button class="btn-primary" onclick="DevDockViews.jobs.create()">New job</button>' : '';
    setViewResult(list.length, (all || []).length);
    const seg = `<div class="subbar"><div class="subtabs" role="tablist">${filtersFor(showSystem).map(([k, l]) => `<button role="tab" class="txt" aria-selected="${filter === k}" onclick="DevDockViews.jobs.setFilter('${k}')">${l}${k === 'all' ? '' : `<span class="seg-n">${(all || []).filter(j => group(j) === k).length}</span>`}</button>`).join('')}</div>
      <label class="jobs-sys"><input type="checkbox" onchange="DevDockViews.jobs.setSystem(this.checked)"${showSystem ? ' checked' : ''}> Show app &amp; system jobs</label></div>`;
    document.getElementById('jobsView').html = seg + (list.length ? `
      <div class="scroll"><table class="jobs-table">
        <thead><tr><th>Job</th><th>Kind</th><th>Schedule</th><th>Status</th><th>Runs</th><th></th></tr></thead>
        <tbody>${list.map(rowHTML).join('')}</tbody>
      </table></div>`
      : !all ? skeleton() : q ? emptyMatch('jobs')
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

  // rows open on a plain click; ⌘/⇧-clicks and clicks while selecting belong to js/selection.js
  const host = typeof document !== 'undefined' && document.getElementById?.('jobsView');
  const opener = e => {
    const row = e.target.closest?.('tr.job-row');
    if (!row || e.target.closest('button, a, input')) return;
    if (e.type === 'keydown') { if (e.key !== 'Enter' && e.key !== ' ') return; e.preventDefault(); }
    else if (e.metaKey || e.shiftKey || document.body.classList.contains('selecting')) return;
    toggle(row.dataset.key);
  };
  host?.addEventListener?.('click', opener);
  host?.addEventListener?.('keydown', opener);

  // ── selection (js/selection.js) ──
  function pick(key) {
    const j = data().find(x => x.id === key);
    return j && { kind: 'job', name: j.label, raw: j, facts: { kind: j.kind === 'cron' ? 'cron' : SCOPE[group(j)], schedule: schedule(j.schedule, j.scope), program: j.program, plist: j.path } };
  }
  // the same enable / disable / delete a row offers, for your own jobs only, one confirm and one request
  // (crontab ids are line positions: the server rewrites all of them in one go)
  function bulk(items) {
    // app jobs join a bulk action only when nothing but app jobs is picked
    const sel = items.map(i => i.raw).filter(editable), own = sel.filter(j => !j.app);
    const mine = own.length ? own : sel, skipped = sel.length - mine.length;
    const note = skipped ? ` Applies to ${mine.length} of your jobs · ${plural(skipped, 'app job')} skipped.` : '';
    if (!mine.length) return [];
    const run = (op, verb) => async () => {
      if (!await confirmAct(op, mine, note)) return false;
      const r = await sourceAction('jobs', 'bulk', { op, ids: mine.map(j => j.id) });
      if (!r) return false;
      const failed = r.failed || [];
      showToast(`${verb}d ${r.done}${failed.length ? `, ${failed.length} failed: ${failed[0].error}` : ''}`, failed.length ? 'warn' : undefined);
      // the ones that failed stay selected, to retry or look at
      if (failed.length) { window.DevDockSelection?.set(failed.map(f => f.id)); return false; }
    };
    const acts = [
      mine.some(j => j.loaded === false) && { label: 'Enable', run: run('enable', 'Enable') },
      mine.some(j => j.loaded !== false) && { label: 'Disable', run: run('disable', 'Disable') },
      { label: 'Delete', danger: true, run: run('delete', 'Delete') },
    ].filter(Boolean);
    acts.note = `Applies to ${mine.length} of your jobs`;
    return acts;
  }

  const api = { render, pick, rowHTML, menuHTML, actionsOf, scoped, filtersFor, reveal, setSystem(on) { showSystem = !!on; try { localStorage.setItem('devdock:jobs-system', on ? '1' : '0'); } catch {} render(); }, bulk, toggle, schedule, toSchedule, fromSchedule, commandOf, presetsFor, formHTML, act, create: () => form(), edit: id => { const j = data().find(x => x.id === id); if (j) form(j); }, leave() { details.clear(); open = null; }, setFilter(f) { filter = f; try { localStorage.setItem('devdock:jobs-filter', f); } catch {} render(); } };
  if (typeof DevDockViews !== 'undefined') DevDockViews.jobs = api;
  if (typeof module !== 'undefined') module.exports = api;
})();
