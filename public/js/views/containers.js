// Containers tab: Docker containers, images, volumes and build cache, with cleanup.
// Nothing in use is ever removed: Docker refuses it, and the prunes only take unused items.
// Volumes hold data, so they are never part of "everything unused".
(function () {
  const view = document.getElementById('containersView');
  const svg = (d, s = 14) => `<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
  const ICON = {
    play: svg('<polygon points="6 4 20 12 6 20 6 4"/>'),
    stop: svg('<rect x="5" y="5" width="14" height="14" rx="1"/>'),
    trash: svg('<polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>'),
    broom: svg('<path d="M19 3 9.5 12.5"/><path d="M9.5 12.5 4 18l2 2 5.5-5.5"/><path d="M7.5 14.5 3 21"/><path d="m14 8 2 2"/>', 15),
    copy: svg('<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>'),
    chevron: svg('<polyline points="6 9 12 15 18 9"/>', 12),
    restart: svg('<path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><polyline points="21 3 21 8 16 8"/>'),
    update: svg('<path d="M12 3v12"/><polyline points="7 10 12 15 17 10"/><path d="M5 21h14"/>'),
    file: svg('<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>'),
    list: svg('<line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><circle cx="4" cy="6" r="1"/><circle cx="4" cy="12" r="1"/><circle cx="4" cy="18" r="1"/>'),
    term: svg('<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>'),
    down: svg('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>'),
  };

  // Sub-tabs and their filters; the choice survives refresh (per-window, so localStorage)
  const TABS = {
    containers: { label: 'Containers', icon: '<rect x="2" y="7" width="20" height="13" rx="2"/><path d="M6 7V4h12v3"/><line x1="7" y1="11" x2="7" y2="16"/><line x1="12" y1="11" x2="12" y2="16"/><line x1="17" y1="11" x2="17" y2="16"/>', filters: [['all', 'All'], ['running', 'Running'], ['stopped', 'Stopped'], ['k8s', 'Kubernetes']] },
    stacks: { label: 'Stacks', icon: '<rect x="3" y="3" width="8" height="8" rx="1.5"/><rect x="13" y="3" width="8" height="8" rx="1.5"/><rect x="3" y="13" width="8" height="8" rx="1.5"/><rect x="13" y="13" width="8" height="8" rx="1.5"/>', filters: [['all', 'All'], ['running', 'Running'], ['stopped', 'Stopped']] },
    images: { label: 'Images', icon: '<path d="m12 2 9 5-9 5-9-5 9-5z"/><path d="m3 12 9 5 9-5"/><path d="m3 17 9 5 9-5"/>', filters: [['all', 'All'], ['used', 'In use'], ['unused', 'Unused'], ['dangling', 'Dangling']] },
    volumes: { label: 'Volumes', icon: '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14c0 1.7 4 3 9 3s9-1.3 9-3V5"/><path d="M3 12c0 1.7 4 3 9 3s9-1.3 9-3"/>', filters: [['all', 'All'], ['used', 'In use'], ['unused', 'Unused']] },
    build: { label: 'Build cache', icon: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.8-3.8a6 6 0 0 1-7.9 7.9l-6.9 6.9a2.1 2.1 0 0 1-3-3l6.9-6.9a6 6 0 0 1 7.9-7.9z"/>', filters: [] },
  };
  let state = { tab: 'containers', filter: {}, mode: 'docker' };
  try { state = { ...state, ...JSON.parse(localStorage.getItem('devdock:containers')) }; } catch {}
  const save = () => { try { localStorage.setItem('devdock:containers', JSON.stringify(state)); } catch {} };
  let cleanupOpen = false;

  // The common `docker … prune` commands, in the order people reach for them
  const CLEANUPS = [
    { kinds: ['containers'], label: 'Stopped containers', cli: 'docker container prune' },
    { kinds: ['dangling'], label: 'Dangling images', cli: 'docker image prune' },
    { kinds: ['images'], label: 'Unused images', cli: 'docker image prune -a' },
    { kinds: ['build'], label: 'Build cache', cli: 'docker builder prune -a' },
    { kinds: ['containers', 'images', 'build'], label: 'Everything unused', cli: 'docker system prune -a', strong: true },
    { kinds: ['volumes'], label: 'Unused volumes', cli: 'docker volume prune -a', danger: true },
  ];
  // The one purge that fits the sub-tab you're looking at
  const CONTEXT = { containers: 0, stacks: 0, images: 2, volumes: 5, build: 3 };

  // CPU, memory and network of a running container, each with its last 15 minutes
  const usageCells = c => {
    const u = c.stats;
    if (!u) return '<td><span class="code">—</span></td>'.repeat(3);
    const cell = (text, values, color, tip) => `<td><div class="ustat" title="${esc(tip)}"><span class="code">${text}</span>${sparkline(values, { color, w: 54, h: 18 })}</div></td>`;
    return cell(`${u.cpu < 10 ? u.cpu.toFixed(1) : Math.round(u.cpu)}%`, u.cpuSpark, 'var(--accent)', `${u.cpu.toFixed(1)}% of one core`)
      + cell(formatMem(u.mem), u.memSpark, '#a78bfa', `${formatMem(u.mem)}${u.limit ? ` of ${formatMem(u.limit)} allowed` : ''}`)
      + `<td><div class="unet" title="In ${bytes(u.rx)}/s, out ${bytes(u.tx)}/s"><span class="code${u.rx < 1 ? ' zero' : ''}">↓ ${bytes(u.rx)}/s</span><span class="code${u.tx < 1 ? ' zero' : ''}">↑ ${bytes(u.tx)}/s</span></div></td>`;
  };
  function bytes(n) {
    if (n == null || n < 0) return '—';
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (n >= 1000 && i < u.length - 1) { n /= 1000; i++; } // decimal units, like Docker
    return `${n < 10 && i ? n.toFixed(1) : Math.round(n)} ${u[i]}`;
  }
  const short = id => id.replace(/^sha256:/, '').slice(0, 12);
  const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
  const created = ts => ts ? `<span title="${new Date(ts).toLocaleString()}">${timeAgo(ts)}</span>` : '<span class="code">—</span>';
  const when = (running, ts) => running ? '<span class="chip chip-live">running</span>'
    : ts ? `<span title="${new Date(ts).toLocaleString()}">${timeAgo(ts)}</span>` : '<span class="code" title="Never ran">never</span>';
  const used = n => n ? `<span class="chip chip-agent" title="${plural(n, 'container')} use it">${n} using</span>` : '<span class="chip chip-orphan">unused</span>';
  const hit = (q, ...fields) => !q || q.split(/\s+/).every(w => fields.join(' ').toLowerCase().includes(w));
  const total = (kinds, r) => kinds.reduce((a, k) => ({ count: a.count + r[k].count, size: a.size + r[k].size }), { count: 0, size: 0 });
 const k8sStopped = () => DevDock.sourceData.containers.containers.filter(c => c.k8s && stopped(c)).length;
  const stopped = c => !['running', 'paused', 'restarting'].includes(c.state);

  function menu(id, items) {
    items = items.filter(Boolean).join('');
    return items ? `<button class="actions-trigger" onclick="event.stopPropagation();toggleActionsMenu('${id}',this)">⋯</button><div class="actions-menu" id="menu-${id}">${items}</div>` : '';
  }
  const stackItem = (op, name, icon, text, cls = '') =>
    `<button class="${cls}" onclick="DevDockViews.containers.stack('${op}', this.dataset.v)" data-v="${esc(name)}">${icon}${text}</button>`;
  const item = (action, value, icon, text, cls = '') =>
    `<button class="${cls}" onclick="DevDockViews.containers.act('${action}', this.dataset.v)" data-v="${esc(value)}">${icon}${text}</button>`;
  const table = (regions, cls, head, rows, none) => rows.length
    ? `<div class="scroll"><table class="${cls}"><thead><tr>${head}</tr></thead><tbody ${regions.list(rows)}></tbody></table></div>`
    : `<div class="empty-view">${none}</div>`;

  // ── patterns (DevDockPatterns in js/selection.js) ─────────────────
  // 19 copies of one image, a compose project, a busy k8s namespace, many tags of one repo
  const imageName = img => img.replace(/^.*\//, '').replace(/:latest$/, '');
  const proj = x => x.project && { id: `proj:${x.project}`, label: x.project, title: `Compose project ${x.project}` };
  const PATTERNS = {
    containers: [
      c => c.k8s ? { id: `ns:${c.k8s.namespace}`, label: c.k8s.namespace, title: `Kubernetes namespace ${c.k8s.namespace}`, min: 3 }
        : { id: `img:${c.image}`, label: imageName(c.image), title: `Containers from ${c.image}`, min: 3 },
      proj,
    ],
    images: [
      i => i.tags.length && { id: `repo:${i.tags[0].replace(/:[^:/]*$/, '')}`, label: imageName(i.tags[0].replace(/:[^:/]*$/, '')), title: `Tags of ${i.tags[0].replace(/:[^:/]*$/, '')}`, min: 3 },
      i => !i.containers && i.size > 1e9 && { id: 'big', label: 'unused over 1 GB', title: 'Unused images over 1 GB' },
    ],
    volumes: [
      proj,
      v => v.anonymous && !v.containers && { id: 'anon', label: 'unused anonymous', title: 'Unused anonymous volumes', min: 3 },
    ],
  };
  const KEY = { stacks: s => `s:${s.name}`, containers: c => `c:${c.id}`, images: i => `i:${i.id}`, volumes: v => `v:${v.name}` };

  // ── rows per sub-tab ───────────────────────────────────────────────
  const LISTS = {
    // a pod's pause container only holds its network; it's noise next to the real ones
    containers: (d, f, q) => d.containers
      .filter(c => !c.k8s?.sandbox)
      .filter(c => f === 'all' || (f === 'k8s' ? c.k8s : f === 'running' ? !stopped(c) : stopped(c)))
      .filter(c => hit(q, c.name, c.image, c.project, c.state, c.ports.join(' '), c.k8s ? `k8s kubernetes ${c.k8s.pod} ${c.k8s.namespace}` : ''))
      .sort((a, b) => stopped(a) - stopped(b) || (b.lastUsed || 0) - (a.lastUsed || 0)),
    stacks: (d, f, q) => (d.stacks || [])
      .filter(s => f === 'all' || (f === 'running' ? s.running : !s.running))
      .filter(s => hit(q, s.name, s.dir, s.services.map(x => `${x.name} ${x.image}`).join(' '), s.ports.join(' '))),
    images: (d, f, q) => d.images
      .filter(i => f === 'all' || (f === 'used' ? i.containers : f === 'unused' ? !i.containers : !i.containers && !i.tags.length))
      .filter(i => hit(q, i.tags.join(' '), short(i.id)))
      .sort((a, b) => b.size - a.size),
    volumes: (d, f, q) => d.volumes
      .filter(v => f === 'all' || (f === 'used' ? v.containers : !v.containers))
      .filter(v => hit(q, v.name, v.project))
      .sort((a, b) => b.size - a.size),
  };

  const BODIES = {
    containers: (regions, list, k8sCtx) => table(regions, 'ctr-table', '<th>Name</th><th>Image</th><th>Ports</th><th title="Last 15 minutes">CPU</th><th title="Last 15 minutes">Memory</th><th title="Network in and out, per second">Network</th><th class="col-user">Last ran</th><th class="col-user">Created</th><th class="col-user">Disk</th><th></th>',
      list.map((c, i) => [KEY.containers(c), `<tr data-key="c:${esc(c.id)}">
        <td class="col-name"><span class="path-cell">${c.k8s
          ? `<span class="trunc" title="Pod ${esc(c.k8s.pod)}\nContainer ${esc(c.k8s.container)}\n${esc(c.status)}">${esc(c.k8s.pod)}</span><span class="chip chip-k8s" title="Kubernetes namespace ${esc(c.k8s.namespace)}">k8s \u00B7 ${esc(c.k8s.namespace)}</span>`
          : `<span class="trunc" title="${esc(c.name)}\n${esc(c.status)}">${esc(c.project && c.name.startsWith(c.project + '-') ? c.name.slice(c.project.length + 1) : c.name)}</span>`}${c.project ? `<span class="chip" title="Compose project">${esc(c.project)}</span>` : ''}</span></td>
        <td><span class="code trunc" title="${esc(c.image)}">${esc(c.image.startsWith('sha256:') ? short(c.image) : c.image)}</span></td>
        <td>${c.ports.map(p => `<a href="http://localhost:${p}" target="_blank" class="code port-link">${p}</a>`).join(' ') || '<span class="code">—</span>'}</td>
        ${usageCells(c)}
        <td class="col-user">${stopped(c) ? `<span title="${esc(c.status)}">${when(false, c.lastUsed)}</span>` : when(true)}</td>
        <td class="col-user">${created(c.createdAt)}</td>
        <td class="col-user code">${bytes(c.size)}</td>
        <td class="actions-cell" style="text-align:right;">${menu(`ctr-${i}`, [
          // Kubernetes owns its containers: hand over the kubectl command instead
          c.k8s ? k8sCtx && `<button onclick="copyText(this.dataset.cmd, 'kubectl command')" data-cmd="${esc(`kubectl --context ${k8sCtx} -n ${c.k8s.namespace} logs ${c.k8s.pod} -c ${c.k8s.container}`)}">${ICON.copy}Copy kubectl logs command</button>`
            : stopped(c) ? item('start', c.id, ICON.play, 'Start') : item('stop', c.id, ICON.stop, 'Stop'),
          c.k8s && DevDock.sourceData.containers?.k8sStop && `<button class="danger" onclick="DevDockViews.containers.stopK8s()">${ICON.stop}Stop Kubernetes</button>`,
          !stopped(c) && (!c.k8s || k8sCtx) && `<button onclick="DevDockViews.containers.shell(this.dataset.v)" data-v="${esc(c.id)}">${ICON.term}Open a shell</button>`,
          !c.k8s && stopped(c) && `<div class="actions-divider"></div>${item('removeContainer', c.id, ICON.trash, 'Remove', 'danger')}`,
        ])}</td></tr>`, stopped(c)]), 'No containers here.'),
    // A compose project: its services at a glance, and the stack-wide actions
    stacks: (regions, list) => table(regions, 'ctr-table stk-table', '<th>Stack</th><th>Services</th><th>Ports</th><th>CPU</th><th>Memory</th><th class="col-user">Last ran</th><th class="col-user">Created</th><th></th>',
      list.map((s, i) => [KEY.stacks(s), `<tr data-key="s:${esc(s.name)}">
        <td class="col-name"><div class="stk-name"><b class="trunc">${esc(s.name)}</b>${s.dir ? `<span class="code trunc dim" title="${esc(s.dir)}">${esc(tildify(s.dir))}</span>` : ''}</div></td>
        <td><div class="stk-svcs">${s.services.map(x => `<span class="stk-svc ${x.state === 'running' ? 'on' : x.state === 'restarting' ? 'bad' : ''}" title="${esc(x.name)} · ${esc(x.image)}\n${esc(x.status)}"><i></i>${esc(x.name)}</span>`).join('')}</div>
          <span class="stk-count">${s.running}/${s.total} running</span></td>
        <td>${s.ports.map(p => `<a href="http://localhost:${p}" target="_blank" class="code port-link">${p}</a>`).join(' ') || '<span class="code">—</span>'}</td>
        <td class="code">${s.running ? `${s.cpu < 10 ? s.cpu.toFixed(1) : Math.round(s.cpu)}%` : '—'}</td>
        <td class="code">${s.running ? formatMem(s.mem) : '—'}</td>
        <td class="col-user">${when(s.running > 0, s.lastUsed)}</td>
        <td class="col-user">${created(s.createdAt)}</td>
        <td class="actions-cell" style="text-align:right;">${menu(`stk-${i}`, [
          s.running < s.total && stackItem('start', s.name, ICON.play, s.running ? 'Start the rest' : 'Start'),
          s.running && stackItem('restart', s.name, ICON.restart, 'Restart'),
          s.running && stackItem('stop', s.name, ICON.stop, 'Stop'),
          `<div class="actions-divider"></div>`,
          s.filesFound.length ? stackItem('update', s.name, ICON.update, 'Update: pull and recreate') : `<button onclick="DevDockViews.containers.locate(this.dataset.v)" data-v="${esc(s.name)}" title="It was started from ${esc(s.files[0] || 'a file that is gone')}">${ICON.file}Locate compose file…</button>`,
          s.filesFound.length && `<button onclick="DevDockViews.containers.openCompose(this.dataset.v)" data-v="${esc(s.name)}">${ICON.file}Open compose file in ${esc(editorName())}</button>`,
          stackItem('show', s.name, ICON.list, 'Show its containers'),
          `<div class="actions-divider"></div>${stackItem('down', s.name, ICON.down, 'Take down', 'danger')}`,
        ])}</td></tr>`]), 'No Docker Compose stacks here. Containers started with <span class="code">docker compose up</span> show up as one stack.'),
    images: (regions, list) => table(regions, 'img-table', '<th>Tag</th><th>Used by</th><th class="col-user">Last used</th><th class="col-user">Created</th><th class="col-user">Size</th><th></th>',
      list.map((im, i) => [KEY.images(im), `<tr data-key="i:${esc(im.id)}">
        <td class="col-name"><span class="path-cell"><span class="trunc" title="${esc(im.id)}">${esc(im.tags[0] || `<none> ${short(im.id)}`)}</span>${im.tags.length > 1 ? `<span class="chip" title="${esc(im.tags.join('\n'))}">+${im.tags.length - 1}</span>` : ''}${!im.tags.length ? '<span class="chip" title="Untagged, usually left over from an old build">dangling</span>' : ''}</span></td>
        <td>${used(im.containers)}</td>
        <td class="col-user">${when(im.running, im.lastUsed)}</td>
        <td class="col-user">${created(im.createdAt)}</td>
        <td class="col-user code" title="${bytes(im.unique)} not shared with other images">${bytes(im.size)}</td>
        <td class="actions-cell" style="text-align:right;">${menu(`img-${i}`, [!im.containers && item('removeImage', im.id, ICON.trash, 'Remove', 'danger')])}</td></tr>`]), 'No images here.'),
    volumes: (regions, list) => table(regions, 'img-table', '<th>Name</th><th>Used by</th><th class="col-user">Last used</th><th class="col-user">Created</th><th class="col-user">Size</th><th></th>',
      list.map((v, i) => [KEY.volumes(v), `<tr data-key="v:${esc(v.name)}">
        <td class="col-name"><span class="path-cell"><span class="trunc code" title="${esc(v.name)}">${esc(v.anonymous ? short(v.name) : v.name)}</span>${v.anonymous ? '<span class="chip" title="Created by a container, no name given">anonymous</span>' : ''}${v.project ? `<span class="chip" title="Compose project">${esc(v.project)}</span>` : ''}</span></td>
        <td>${used(v.containers)}</td>
        <td class="col-user">${when(v.running, v.lastUsed)}</td>
        <td class="col-user">${created(v.createdAt)}</td>
        <td class="col-user code">${bytes(v.size)}</td>
        <td class="actions-cell" style="text-align:right;">${menu(`vol-${i}`, [!v.containers && item('removeVolume', v.name, ICON.trash, 'Remove', 'danger')])}</td></tr>`]), 'No volumes here.'),
    build: d => `<div class="cache-card">
        <div><span class="stat-value">${bytes(d.buildCache.size)}</span> <span class="stat-label">in ${plural(d.buildCache.count, 'entry', 'entries')}</span></div>
        <div class="stat-label">${bytes(d.buildCache.reclaimable)} not in use${d.buildCache.lastUsed ? ` · last used ${timeAgo(d.buildCache.lastUsed)}` : ''}</div>
        <div class="stat-label">Layers <span class="code">docker build</span> keeps to make the next build faster. Safe to clear; the next build is just slower.</div>
      </div>`,
  };

  function cleanupMenuHTML(r) {
    return `<div class="cleanup-wrapper">
      <button class="cleanup-btn ${cleanupOpen ? 'open' : ''}" onclick="event.stopPropagation();DevDockViews.containers.toggleCleanup()" aria-haspopup="menu" aria-expanded="${cleanupOpen}">${ICON.broom}Clean up${ICON.chevron}</button>
      <div class="export-menu cleanup-menu ${cleanupOpen ? 'open' : ''}" role="menu">
        ${CLEANUPS.map((c, i) => {
          const t = total(c.kinds, r);
          return `${c.strong || c.danger ? '<div class="actions-divider"></div>' : ''}<button role="menuitem" class="${c.danger ? 'danger' : ''} ${c.strong ? 'strong' : ''}" ${t.count ? '' : 'disabled'} onclick="DevDockViews.containers.prune(${i})">
            <span class="cleanup-text"><span>${c.label}</span><span class="cleanup-cli">${c.cli}</span></span>
            <span class="cleanup-size">${t.count ? bytes(t.size) : 'none'}</span>
          </button>`;
        }).join('')}
        <div class="cleanup-note">Anything in use stays. Volumes are never part of "everything unused".</div>
      </div>
    </div>`;
  }

  // ── Kubernetes mode: kubectl runs only while this is on screen (POST k8s/watch) ──
  const kubectl = () => DevDock.sourceData.k8s?.kubectl === true;
  // A lease: renewed every 5s while on screen; the server stops kubectl 15s after the last one
  // Posts only from the interval (renewal) or when on/off changes or a pick is made; never just from a render
  let PAGE = Math.random().toString(36).slice(2); // kept across a reload, so the old lease is the same one
  try { PAGE = sessionStorage.getItem('devdock:k8s-page') || PAGE; sessionStorage.setItem('devdock:k8s-page', PAGE); } catch {}
  let timer = null, probed = false;
  const post = (on, extra) => sourceAction('k8s', 'watch', { page: PAGE, on, ...extra }, () => {});
  function watch(extra) {
    const on = DevDock.tab === 'containers' && state.mode === 'k8s' && document.visibilityState === 'visible' && kubectl();
    if (on === !!timer && !extra) return Promise.resolve();
    if (on && !timer) timer = setInterval(() => post(true), 5000);
    if (!on) { clearInterval(timer); timer = null; }
    return post(on, extra);
  }
  document.addEventListener('visibilitychange', () => watch());
  // a picker that had focus kept its old options: show the latest once focus leaves the bar
  // a picker closes when focus goes anywhere but its own input or list
  view.addEventListener('focusout', e => { if (cb && !cb.input.closest('.combo').contains(e.relatedTarget)) comboClose(); });
  view.addEventListener('focusout', e => { if (e.target.closest?.('.k8s-bar') && !e.relatedTarget?.closest?.('.k8s-bar')) setTimeout(render); });
  const modeSwitch = () => kubectl() ? `<div class="seg" role="tablist" aria-label="Runtime">${[['docker', 'Docker'], ['k8s', 'Kubernetes']].map(([k, l]) =>
    `<button role="tab" aria-selected="${state.mode === k}" class="${state.mode === k ? 'active' : ''}" onclick="DevDockViews.containers.setMode('${k}')">${l}</button>`).join('')}</div>` : '';
  const ago = ts => created(ts && Date.parse(ts));
  const kTable = (head, rows, none) => rows.length ? `<div class="scroll"><table class="img-table k8s-table"><thead><tr>${head}</tr></thead><tbody>${rows.join('')}</tbody></table></div>` : `<div class="empty-view">${none}</div>`;
  const refreshIcon = svg('<path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><polyline points="21 3 21 8 16 8"/>');
  let spinning = false; // a manual refresh in flight: the server answers once its rescan is published

  // ── searchable pickers (context, namespace): type to filter, ↑↓ Enter to pick, Esc to close ──
  // prefix matches first, then anywhere in the name
  const comboFilter = (list, q) => {
    q = (q || '').trim().toLowerCase();
    if (!q) return list;
    const rank = x => (x = x.toLowerCase()) === q ? 0 : x.startsWith(q) ? 1 : 2;
    return list.filter(x => x.toLowerCase().includes(q)).sort((a, b) => rank(a) - rank(b));
  };
  const comboOptions = name => { const k = DevDock.sourceData.k8s || {};
    return name === 'context' ? (k.contexts || []).map(c => c.name) : k.namespaces ? [...new Set([k.namespace, ...k.namespaces])] : []; };
  const combo = (name, label, cur, title = '', hint = '') => `<div class="combo" data-combo="${name}"><input class="filter-select" role="combobox" aria-expanded="false" aria-autocomplete="list" aria-label="${label}" spellcheck="false" autocomplete="off" value="${esc(cur || '')}" data-cur="${esc(cur || '')}"${title ? ` title="${esc(title)}"` : ''}><ul class="combo-list" role="listbox" hidden></ul>${hint ? `<span class="combo-hint" title="${esc(hint)}">${esc(hint)}</span>` : ''}</div>`;
  let cb = null; // the open picker: { input, list, items, i }
  function comboShow(input, q) {
    if (cb && cb.input !== input) comboClose(); // one picker open at a time
    const list = input.nextElementSibling, items = comboFilter(comboOptions(input.closest('.combo').dataset.combo), q);
    const at = items.indexOf(input.dataset.cur); // start on the current value when it's listed
    cb = { input, list, items, i: at >= 0 ? at : items.length ? 0 : -1 };
    comboPaint();
  }
  function comboPaint() {
    const { input, list, items, i } = cb;
    list.hidden = !items.length;
    input.setAttribute('aria-expanded', String(!!items.length));
    list.innerHTML = items.map((x, n) => `<li role="option" data-v="${esc(x)}" aria-selected="${n === i}" class="${n === i ? 'active' : ''}">${esc(x)}</li>`).join('');
    list.children[i]?.scrollIntoView?.({ block: 'nearest' });
  }
  function comboClose() { if (!cb) return; cb.list.hidden = true; cb.input.setAttribute('aria-expanded', 'false'); cb = null; }
  function comboPick(input, v) {
    const name = input.closest('.combo').dataset.combo;
    comboClose();
    input.value = v || input.dataset.cur; // the pick (or what was there), never the typed filter
    input.blur();
    if (v && v !== input.dataset.cur) { window.DevDockSelection?.clear(); watch({ [name]: v }); }
  }
  view.addEventListener('focusin', e => {
    const input = e.target.closest?.('.combo input');
    if (!input) return;
    input.select();
    comboShow(input, '');
    if (input.closest('.combo').dataset.combo === 'namespace') watch({ nsRefresh: true }); // the server throttles it
  });
  view.addEventListener('input', e => { if (e.target.closest?.('.combo input')) comboShow(e.target, e.target.value); });
  view.addEventListener('mousedown', e => {
    const li = e.target.closest?.('.combo-list li');
    if (li) { e.preventDefault(); comboPick(li.closest('.combo').querySelector('input'), li.dataset.v); }
  });
  view.addEventListener('keydown', e => {
    const input = e.target.closest?.('.combo input');
    if (!input) return;
    if (!cb || cb.input !== input) comboShow(input, input.value);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (cb.items.length) { cb.i = (cb.i + (e.key === 'ArrowDown' ? 1 : -1) + cb.items.length) % cb.items.length; comboPaint(); }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      // a namespace that can't be listed is typed in by hand
      const free = input.closest('.combo').dataset.combo === 'namespace' && !DevDock.sourceData.k8s?.namespaces;
      comboPick(input, cb.items[cb.i] ?? (free ? input.value.trim() : ''));
    } else if (e.key === 'Escape') {
      e.preventDefault(); e.stopPropagation();
      input.value = input.dataset.cur; comboClose(); input.blur();
    }
  });

  function renderK8s(stats, tools) {
    const k = DevDock.sourceData.k8s;
    stats.html = tools.html = '';
    const bar = `<div class="subbar k8s-bar">${modeSwitch()}
      ${k.contexts?.length ? combo('context', 'Context', k.context) : ''}
      ${k.context ? combo('namespace', 'Namespace', k.namespace, k.namespaces ? '' : 'Type a namespace and press Enter', k.nsError) : ''}
      ${k.selBy && k.selBy !== PAGE ? `<span class="subbar-count">Showing ${esc(k.context)}/${esc(k.namespace)}, picked in another window</span>` : ''}
      ${k.truncated ? '<span class="subbar-count">Showing the first 500</span>' : ''}
      <button class="icon-btn k8s-refresh ${spinning ? 'spinning' : ''}" title="Refresh" aria-label="Refresh" onclick="DevDockViews.containers.refreshK8s()">${refreshIcon}</button></div>`;
    // a focused picker stays as it is (an open one would close): only the tables below it change
    const keep = document.activeElement?.closest?.('.k8s-bar') && view.querySelector?.('.k8s-body');
    if (keep && cb?.input.isConnected) { const at = cb.items[cb.i]; comboShow(cb.input, cb.input.value === cb.input.dataset.cur ? '' : cb.input.value); cb.i = Math.max(0, cb.items.indexOf(at)); comboPaint(); }
    if (keep) view.querySelector?.('.k8s-refresh')?.classList?.toggle('spinning', !!spinning);
    const show = body => { if (keep) keep.html = body; else view.html = `${bar}<div class="k8s-body">${body}</div>`; };
    const errors = [...new Set([k.error, k.deploymentsError, k.podsError].filter(Boolean))];
    const banner = errors.length ? `<div class="k8s-error" role="alert">${errors.map(esc).join('<br>')}</div>` : '';
    if (!k.watching || !k.context) return show(banner || skeleton());
    const kk = `${k.context}/${k.namespace}/`; // a pick belongs to its cluster and namespace
    const q = searchInput.value.trim().toLowerCase();
    const pods = k.pods.filter(p => hit(q, p.name, p.phase, p.node, p.owner));
    const deps = k.deployments.filter(d => hit(q, d.name));
    setViewResult(pods.length + deps.length, k.pods.length + k.deployments.length);
    const bad = p => !['Running', 'Succeeded', 'Completed'].includes(p.phase);
    const num = n => `<td class="code num">${n}</td>`;
    show(`${banner}
      ${k.deploymentsError ? '' : `<h3 class="stat-label k8s-h">Deployments</h3>${kTable('<th>Name</th><th>Ready</th><th>Up to date</th><th>Available</th><th class="col-user">Age</th>', deps.map(d => `<tr data-key="kd:${esc(kk + d.name)}">
        <td class="col-name"><span class="trunc">${esc(d.name)}</span></td><td><span class="chip ${d.ready < d.desired ? 'chip-orphan' : 'chip-live'}">${d.ready}/${d.desired}</span></td>${num(d.updated)}${num(d.available)}<td class="col-user">${ago(d.age)}</td></tr>`), q ? 'No matches' : 'No deployments in this namespace')}`}
      ${k.podsError ? '' : `<h3 class="stat-label k8s-h">Pods</h3>${kTable('<th>Name</th><th>Status</th><th>Ready</th><th>Restarts</th><th>Node</th><th class="col-user">Age</th>', pods.map(p => `<tr data-key="kp:${esc(kk + p.name)}">
        <td class="col-name"><span class="path-cell"><span class="trunc" title="${esc(p.owner || '')}">${esc(p.name)}</span></span></td>
        <td><span class="chip ${bad(p) ? 'chip-orphan' : 'chip-live'}">${esc(p.phase)}</span></td>${num(esc(p.ready))}${num(p.restarts)}
        <td><span class="code trunc">${esc(p.node || '—')}</span></td><td class="col-user">${ago(p.age)}</td></tr>`), q ? 'No matches' : 'No pods in this namespace')}`}`);
  }
  async function refreshK8s() {
    const btn = () => view.querySelector?.('.k8s-refresh')?.classList;
    spinning = true; btn()?.add('spinning');
    try { await watch({ refresh: true }); } finally { spinning = false; btn()?.remove('spinning'); }
  }

  function render() {
    if (DevDock.tab !== 'containers') return;
    if (!probed) { probed = true; sourceAction('k8s', 'probe', {}, () => {}); }
    watch();
    const d = DevDock.sourceData.containers;
    const stats = document.getElementById('viewStats'), tools = document.getElementById('viewTools');
    if (state.mode === 'k8s' && kubectl()) return renderK8s(stats, tools);
    if (!d?.available) {
      stats.html = tools.html = '';
      view.html = (d && modeSwitch() ? `<div class="subbar">${modeSwitch()}</div>` : '') + (!d ? '<div class="empty-view">Looking for Docker…</div>' : emptyHero({ title: d.reason,
        text: 'Start your container runtime and its containers, images, volumes and Kubernetes pods show up here on their own.',
        hints: [['OrbStack', 'open -a OrbStack'], ['Docker Desktop', 'open -a Docker'], ['Colima', 'colima start']] }));
      return;
    }
    const r = d.reclaimable;
    stats.html = `
      <div class="stat"><span class="stat-value">${d.containers.filter(c => !stopped(c)).length}/${d.containers.length}</span><span class="stat-label">running</span></div>
      <div class="stat"><span class="stat-value">${bytes(total(['containers', 'images', 'build', 'volumes'], r).size)}</span><span class="stat-label">reclaimable</span></div>`;
    tools.html = cleanupMenuHTML(r);

    const tab = TABS[state.tab] ? state.tab : 'containers';
    const filters = TABS[tab].filters;
    const f = filters.some(([k]) => k === state.filter[tab]) ? state.filter[tab] : 'all';
    const q = searchInput.value.trim().toLowerCase();
    const meta = {
      containers: `${d.containers.length} · ${bytes(d.containers.reduce((n, c) => n + c.size, 0))}`,
      stacks: `${(d.stacks || []).length} · ${(d.stacks || []).filter(s => s.running).length} running`,
      images: `${d.images.length} · ${bytes(d.images.reduce((n, i) => n + i.size, 0))}`,
      volumes: `${d.volumes.length} · ${bytes(d.volumes.reduce((n, v) => n + Math.max(0, v.size), 0))}`,
      build: bytes(d.buildCache.size),
    };
    const ctx = CLEANUPS[CONTEXT[tab]], ctxTotal = total(ctx.kinds, r);
    const all = { containers: d.containers.filter(c => !c.k8s?.sandbox), stacks: d.stacks || [], images: d.images, volumes: d.volumes }[tab];
    const scope = `containers:${tab}`;
    const patterns = PATTERNS[tab] ? DevDockPatterns.find(scope, all, KEY[tab], PATTERNS[tab]) : [];
    const list = LISTS[tab] && DevDockPatterns.filter(scope, LISTS[tab](d, f, q), KEY[tab]);
    const pattern = DevDockPatterns.on(scope);
    if (list) setViewResult(list.length, all.length);
    // Searching: act on the matches you could remove anyway, like Servers' "Kill N matching"
    const matching = q && list ? list.filter(REMOVABLE[tab]) : null;

    const regions = Live.regions();
    regions.render(view, `
      <div class="subbar">
        ${modeSwitch()}
        <div class="subtabs" role="tablist">${Object.entries(TABS).map(([k, t], i) => `
        <button role="tab" aria-selected="${k === tab}" onclick="DevDockViews.containers.setTab('${k}')" aria-label="${t.label}" title="${t.label} \u00B7 ${meta[k]}  \u2325${i + 1}">${svg(t.icon, 16)}<span class="tab-label">${t.label}</span></button>`).join('')}
        </div>
        ${filters.length ? `<div class="seg">${filters.map(([k, label]) => `<button class="${k === f ? 'active' : ''}" onclick="DevDockViews.containers.setFilter('${k}')">${label}</button>`).join('')}</div>` : ''}
        ${patterns.length ? `<div class="patterns">${DevDockPatterns.html(scope, patterns)}</div>` : ''}
        ${list && !q && (f !== 'all' || pattern) ? `<span class="subbar-count">${list.length} of ${all.length}</span>` : ''}
        ${matching ? `<button class="kill-all-btn subbar-action" ${matching.length ? '' : 'disabled'} onclick="DevDockViews.containers.removeMatching()" title="Only items nothing uses">
          ${ICON.trash}${matching.length ? `Remove ${matching.length} matching` : 'Nothing matching to remove'}</button>` : `<button class="${ctx.danger ? 'orphan-btn' : 'kill-all-btn'} subbar-action" ${ctxTotal.count ? '' : 'disabled'} onclick="DevDockViews.containers.prune(${CONTEXT[tab]})" title="Same as: ${ctx.cli}">
          ${ICON.trash}${!ctxTotal.count ? `No ${ctx.label.toLowerCase()}`
            : tab === 'build' ? `Clear build cache · ${bytes(ctxTotal.size)}`
            : `Remove ${plural(ctxTotal.count, ctx.label.toLowerCase().replace(/s$/, ''), ctx.label.toLowerCase())} · ${bytes(ctxTotal.size)}`}
        </button>`}
      </div>
      ${empty(tab, d, list, f, q, pattern) || (tab === 'build' ? BODIES.build(d) : BODIES[tab](regions, list, d.k8sContext))}`);
  }

  // Nothing to list: a search or filter says so with the way back; a truly empty tab gets the full screen
  const NOUN = { containers: 'containers', stacks: 'stacks', images: 'images', volumes: 'volumes' };
  const HEROES = {
    containers: { title: 'No containers yet', text: 'Run one and it shows up here with its CPU, memory, ports and a shell.', hints: [['Try one', 'docker run -d -p 8080:80 nginx'], ['Or a project', 'docker compose up -d']] },
    stacks: { title: 'No Compose stacks', text: 'Containers started with docker compose show up here as one stack you can start, stop or tear down together.', hints: [['In a project with a compose file', 'docker compose up -d']] },
    images: { title: 'No images yet', text: 'Images you pull or build land here, with what uses each one and how much space it takes.', hints: [['Pull one', 'docker pull alpine'], ['Or build', 'docker build -t my-app .']] },
    volumes: { title: 'No volumes', text: 'Named volumes keep a container\'s data between runs. They show up here with what uses them.', hints: [['Make one', 'docker volume create my-data']] },
    build: { title: 'Build cache is empty', text: 'docker build keeps layers here so the next build is faster. Nothing to clear.', tone: 'green' },
  };
  function empty(tab, d, list, f, q, pattern) {
    const icon = svg(TABS[tab].icon, 26);
    if (tab === 'build') return d.buildCache.size ? '' : emptyHero({ icon, ...HEROES.build });
    if (!list || list.length) return '';
    if (q) return emptyMatch(NOUN[tab]);
    if (f !== 'all' || pattern) return emptyMatch(NOUN[tab], 'Show all', `DevDockViews.containers.setFilter('all')`);
    return emptyHero({ icon, ...HEROES[tab] });
  }

  // What a single remove would accept: stopped plain containers, anything nothing uses
  const REMOVABLE = {
    stacks: () => false, // a stack goes down from its own menu, with its own warning
    containers: c => stopped(c) && !c.k8s,
    images: i => !i.containers,
    volumes: v => !v.containers,
  };
  const REMOVE = {
    containers: c => ['removeContainer', { id: c.id }, c.name],
    images: i => ['removeImage', { id: i.id }, i.tags[0] || short(i.id)],
    volumes: v => ['removeVolume', { name: v.name }, v.anonymous ? short(v.name) : v.name],
  };

  async function removeMatching() {
    const d = DevDock.sourceData.containers;
    const tab = state.tab, f = state.filter[tab] || 'all';
    const items = LISTS[tab](d, f, searchInput.value.trim().toLowerCase()).filter(REMOVABLE[tab]).map(REMOVE[tab]);
    if (!items.length) return;
    const kind = { containers: 'container', images: 'image', volumes: 'volume' }[tab];
    const ok = await confirmDialog(`Remove ${plural(items.length, kind)} matching "${searchInput.value.trim()}"?`,
      items.map(x => x[2]).join(', ') + (tab === 'volumes' ? '\nVolume data cannot be recovered.' : ''), 'Remove');
    if (!ok) return;
    let done = 0;
    for (const [action, params] of items) if (await sourceAction('containers', action, params)) done++;
    showToast(`Removed ${plural(done, kind)}`);
  }

  // Single-item actions; removals ask first and name exactly what goes
  async function act(action, value) {
    closeAllMenus();
    const d = DevDock.sourceData.containers;
    const params = action === 'removeVolume' ? { name: value } : { id: value };
    const name = action === 'removeVolume' ? value
      : action === 'removeImage' ? (d.images.find(i => i.id === value)?.tags[0] || short(value))
      : d.containers.find(c => c.id === value)?.name || short(value);
    if (action.startsWith('remove')) {
      const kind = { removeContainer: 'container', removeImage: 'image', removeVolume: 'volume' }[action];
      const detail = kind === 'volume' ? 'Its data is deleted for good.' : 'This cannot be undone.';
      if (!await confirmDialog(`Remove ${kind} ${name}?`, detail, 'Remove')) return;
    }
    if (await sourceAction('containers', action, params)) showToast(`${action === 'start' ? 'Started' : action === 'stop' ? 'Stopped' : 'Removed'} ${name}`);
  }

  async function prune(i) {
    const c = CLEANUPS[i];
    const r = DevDock.sourceData.containers?.reclaimable;
    cleanupOpen = false;
    render();
    if (!c || !r) return;
    const t = total(c.kinds, r);
    if (!t.count) return;
    const parts = {
      containers: r.containers.count && plural(r.containers.count, 'stopped container')
        + (k8sStopped() ? ` (${k8sStopped()} are old Kubernetes restarts the cluster no longer needs)` : ''),
      dangling: r.dangling.count && plural(r.dangling.count, 'dangling image'),
      images: r.images.count && plural(r.images.count, 'unused image'),
      build: r.build.count && `build cache (${bytes(r.build.size)})`,
      volumes: r.volumes.count && `${plural(r.volumes.count, 'unused volume')} and their data`,
    };
    const ok = await confirmDialog(`Remove ${c.label.toLowerCase()}?`,
      `${c.kinds.map(k => parts[k]).filter(Boolean).join(', ')}. About ${bytes(t.size)}. Anything in use stays.${c.danger ? ' Volume data cannot be recovered.' : ''}\nSame as: ${c.cli}`, 'Remove');
    if (!ok) return;
    showToast('Cleaning up…', 'info', 'prune');
    const res = await sourceAction('containers', 'prune', { kinds: c.kinds });
    if (res) showToast(`Freed ${bytes(res.reclaimed)}`, 'success', 'prune');
  }

  // Stack-wide actions. Update runs in DevDock's terminal so you see the pull happen.
  async function stack(op, name) {
    closeAllMenus();
    if (op === 'show') { state.tab = 'containers'; save(); searchInput.value = name; searchInput.dispatchEvent(new Event('input')); return; }
    if (op === 'update') return openSession({ kind: 'update', stack: name }, `Update ${name}: docker compose pull && up -d`, 'containers');
    if (op === 'down' && !await confirmDialog(`Take down ${name}?`, 'Its containers and network are removed. Volumes and their data stay, and Update or docker compose up brings it back.\nSame as: docker compose down', 'Take down')) return;
    showToast(`${{ start: 'Starting', stop: 'Stopping', restart: 'Restarting', down: 'Taking down' }[op]} ${name}…`, 'info', 'stack');
    if (await sourceAction('containers', 'stack', { stack: name, op })) showToast(`${{ start: 'Started', stop: 'Stopped', restart: 'Restarted', down: 'Took down' }[op]} ${name}`, 'success', 'stack');
  }
  async function locate(name) {
    closeAllMenus();
    const r = await sourceAction('containers', 'locateCompose', { stack: name });
    if (r?.file) showToast(`${name} updates from ${tildify(r.file)} now`, 'success');
  }
  function openCompose(name) {
    closeAllMenus();
    const s = DevDock.sourceData.containers?.stacks?.find(x => x.name === name);
    if (s?.filesFound[0]) openEditor(s.filesFound[0]);
  }
  // A shell inside a running container, if its image ships one (distroless and scratch don't)
  async function shell(id) {
    closeAllMenus();
    const c = DevDock.sourceData.containers?.containers.find(x => x.id === id);
    const r = await sourceAction('containers', 'canShell', { id });
    if (!r) return;
    if (!r.ok) return showToast(`${c?.name || 'This container'} has no shell: its image ships without one`, 'warn');
    openSession({ kind: 'shell', id }, `${c?.name || short(id)} · shell`, 'containers');
  }

  function toggleCleanup(open = !cleanupOpen) { cleanupOpen = open; render(); }
  document.addEventListener('click', e => { if (cleanupOpen && !e.target.closest('.cleanup-wrapper')) toggleCleanup(false); });
  document.addEventListener('keydown', e => { if (cleanupOpen && e.key === 'Escape') toggleCleanup(false); });


  // ── selection (js/selection.js): what a row is, and what can be done to many ──
  // Keys carry the kind, so a selection can span sub-tabs: c:<id>, i:<id>, v:<name>
  function pick(key) {
    const k = DevDock.sourceData.k8s;
    if (key.startsWith('kp:') || key.startsWith('kd:')) {
      const pod = key[1] === 'p', pre = `${key.slice(0, 3)}${k?.context}/${k?.namespace}/`;
      if (!key.startsWith(pre)) return null; // picked in another context or namespace
      const name = key.slice(pre.length);
      const r = (pod ? k?.pods : k?.deployments)?.find(x => x.name === name);
      return r && { kind: pod ? 'pod' : 'deployment', name, raw: r, facts: { context: k.context, namespace: k.namespace,
        ...(pod ? { status: r.phase, ready: r.ready, restarts: r.restarts, node: r.node, owner: r.owner } : { ready: `${r.ready}/${r.desired}`, 'up to date': r.updated, available: r.available }) } };
    }
    const d = DevDock.sourceData.containers;
    if (!d?.available) return null;
    const id = key.slice(2);
    const ago = ts => ts ? timeAgo(ts) : 'never';
    if (key.startsWith('c:')) {
      const c = d.containers.find(x => x.id === id);
      return c && { kind: 'container', name: c.k8s ? c.k8s.pod : c.name, ref: c.id, raw: c, k8sContext: c.k8s ? d.k8sContext : null, facts: {
        id: short(c.id), image: c.image, state: c.state, status: c.status, ports: c.ports.join(', '), 'compose project': c.project,
        kubernetes: c.k8s && `pod ${c.k8s.pod}, namespace ${c.k8s.namespace}, container ${c.k8s.container}`,
        'last ran': stopped(c) ? ago(c.lastUsed) : 'running now', 'disk (writable layer)': bytes(c.size), volumes: c.volumes.join(', '),
      } };
    }
    if (key.startsWith('i:')) {
      const im = d.images.find(x => x.id === id);
      return im && { kind: 'image', name: im.tags[0] || short(im.id), raw: im, facts: {
        id: short(im.id), tags: im.tags.join(', ') || '(none, dangling)', size: bytes(im.size), 'not shared with other images': bytes(im.unique),
        'used by containers': im.containers, running: im.running ? 'yes' : 'no', 'last used': im.running ? 'now' : ago(im.lastUsed), created: ago(im.createdAt),
      } };
    }
    const v = d.volumes.find(x => x.name === id);
    return v && { kind: 'volume', name: v.anonymous ? short(v.name) : v.name, raw: v, facts: {
      name: v.name, size: bytes(v.size), 'used by containers': v.containers, 'compose project': v.project, anonymous: v.anonymous ? 'yes' : '',
      'last used': v.running ? 'now' : ago(v.lastUsed),
    } };
  }
  // Bulk actions offer only what Docker would accept, and say how many of the rest stay
  function bulk(items) {
    const of = k => items.filter(i => i.kind === k).map(i => i.raw);
    const running = of('container').filter(c => !stopped(c) && !c.k8s);
    const idle = of('container').filter(c => stopped(c) && !c.k8s);
    // Kubernetes owns its pods: DevDock hands over the kubectl commands instead of changing them
    const pods = of('container').filter(c => c.k8s), ctx = DevDock.sourceData.containers?.k8sContext;
    const removable = [
      ...of('container').filter(REMOVABLE.containers).map(REMOVE.containers),
      ...of('image').filter(REMOVABLE.images).map(REMOVE.images),
      ...of('volume').filter(REMOVABLE.volumes).map(REMOVE.volumes),
    ];
    const run = async (verb, list, detail) => {
      if (verb !== 'Start' && !await confirmDialog(`${verb} ${plural(list.length, 'item')}?`, list.map(x => x[2]).join(', ') + (detail ? `\n${detail}` : ''), verb)) return false;
      let done = 0;
      for (const [action, params] of list) if (await sourceAction('containers', action, params)) done++;
      showToast(`${{ Start: 'Started', Stop: 'Stopped', Restart: 'Restarted' }[verb] || 'Removed'} ${plural(done, 'item')}`);
      return true;
    };
    const k = c => `kubectl --context ${ctx} -n ${c.k8s.namespace}`;
    return [
      idle.length && { label: `Start ${idle.length}`, icon: ICON.play, run: () => run('Start', idle.map(c => ['start', { id: c.id }, c.name])) },
      running.length && { label: `Restart ${running.length}`, icon: ICON.restart, run: () => run('Restart', running.map(c => ['restart', { id: c.id }, c.name])) },
      running.length && { label: `Stop ${running.length}`, icon: ICON.stop, run: () => run('Stop', running.map(c => ['stop', { id: c.id }, c.name])) },
      pods.length && ctx && { label: 'Copy kubectl logs', icon: ICON.copy, run: () => copyText([...new Set(pods.map(c => `${k(c)} logs ${c.k8s.pod} -c ${c.k8s.container}`))].join('\n'), 'kubectl commands') },
      pods.length && ctx && { label: 'Copy restart', icon: ICON.copy, title: 'kubectl delete pod: its Deployment starts a fresh one',
        // one line per pod: a pod's sidecars and old restarts are the same pod, deleted once
        run: () => copyText([...new Set(pods.map(c => `${k(c)} delete pod ${c.k8s.pod}`))].join('\n'), 'kubectl commands') },
      pods.length && DevDock.sourceData.containers?.k8sStop && { label: 'Stop Kubernetes', icon: ICON.stop, danger: true, title: 'Stops the whole cluster: Kubernetes restarts any single pod you kill', run: stopK8s },
      removable.length && { label: `Remove ${removable.length}`, icon: ICON.trash, danger: true,
        run: () => run('Remove', removable, of('volume').length ? 'Volume data cannot be recovered.' : 'This cannot be undone.') },
    ].filter(Boolean);
  }

  // A pod you kill comes straight back, so the way to stop them is stopping the cluster
  async function stopK8s() {
    const n = new Set((DevDock.sourceData.containers?.containers || []).filter(c => c.k8s && !stopped(c)).map(c => `${c.k8s.namespace}/${c.k8s.pod}`)).size; // pods, not their containers
    if (!await confirmDialog('Stop Kubernetes?', `Stops the cluster and its ${plural(n, 'pod')}. Start it again from OrbStack or with orbctl start k8s.`, 'Stop')) return false;
    showToast('Stopping Kubernetes\u2026');
    if (await sourceAction('containers', 'stopK8s')) { showToast('Kubernetes stopped'); }
    return true;
  }

  DevDockViews.containers = {
    stopK8s,
    leave() { cleanupOpen = false; probed = false; watch(); },
    setMode(m) { state.mode = m; save(); render(); },
    k8sMode: () => state.mode === 'k8s',
    select(s) { watch(s); },
    refreshK8s, comboFilter,
    render, act, prune, toggleCleanup, removeMatching, pick, bulk, stack, openCompose, shell, locate,
    setTab(t) { state.tab = t; save(); render(); },
    setFilter(f) { state.filter[state.tab] = f; save(); render(); },
  };
})();
