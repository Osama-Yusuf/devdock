const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, '../public/js/views/containers.js'), 'utf8');
function load(over = {}) {
  const sent = [], listeners = {}, timers = new Map(), view = { html: '', addEventListener: (t, fn) => { (listeners['view:' + t] ||= []).push(fn); } };
  let nextId = 0;
  const ctx = {
    DevDock: { tab: 'containers', sourceData: { k8s: { kubectl: true, watching: false } } },
    DevDockViews: {}, window: {},
    document: { visibilityState: 'visible', activeElement: null, getElementById: id => id === 'containersView' ? view : {}, addEventListener: (t, fn) => { (listeners[t] ||= []).push(fn); }, querySelectorAll: () => [], createElement: () => ({ set innerHTML(v) { this.html = v; }, querySelector: () => null }) },
    localStorage: { getItem: () => null, setItem() {} },
    searchInput: { value: '' },
    sourceAction: (src, action, body) => { sent.push([action, body]); return Promise.resolve({}); },
    skeleton: () => '<div class="loading-skeleton"><div class="skeleton-bar"></div></div>', esc: s => String(s), timeAgo: () => '', setViewResult() {},
    setInterval: fn => { timers.set(++nextId, fn); return nextId; },
    setTimeout: fn => { timers.set(++nextId, fn); return nextId; },
    clearInterval: id => timers.delete(id),
    ...over,
  };
  vm.runInNewContext(src, ctx);
  const fetches = () => sent.filter(s => s[0] === 'fetch').map(s => s[1]);
  const fire = (t, e) => (listeners[t] || []).forEach(fn => fn(e));
  return { ctx, v: ctx.DevDockViews.containers, sent, fetches, fire, timers, view };
}

const data = (over = {}) => ({ kubectl: true, context: 'a', namespace: 'default', contexts: [{ name: 'a' }, { name: 'b' }], namespaces: ['default', 'web'], kind: 'pods', rows: [{ name: 'web-1', phase: 'Running', ready: '1/1', restarts: 0, node: 'n1', age: '2026-01-01T00:00:00Z' }], at: 1, ...over });

test('kubectl runs once on opening Kubernetes mode, and nothing polls after', () => {
  const { ctx, v, fetches, timers, sent, fire } = load();
  v.setMode('k8s');
  assert.equal(fetches().length, 1);
  assert.equal(fetches()[0].kind, 'pods');
  assert.equal(sent.filter(s => s[0] === 'probe').length, 1);
  ctx.DevDock.sourceData.k8s = data();
  v.render(); v.render();
  fire('visibilitychange');
  assert.equal(fetches().length, 1, 'renders and focus changes run nothing');
  assert.equal(timers.size, 0, 'no timer or poll after the first load');
  assert.ok(!sent.some(s => s[0] === 'watch'), 'no lease renewals');
  v.refreshK8s();
  assert.equal(fetches().at(-1).refresh, true);
  ctx.DevDock.tab = 'jobs'; v.leave(); ctx.DevDock.tab = 'containers'; v.render();
  assert.equal(fetches().length, 3, 'coming back to the tab is opening it again');
});

test('a tab switch fetches only that type, once', () => {
  const { ctx, v, fetches, view } = load();
  ctx.DevDock.sourceData.k8s = data();
  v.setMode('k8s');
  v.setKind('services');
  v.setKind('services');
  assert.deepEqual(fetches().map(f => f.kind), ['pods', 'services']);
  v.setGroup('Cluster');
  assert.deepEqual(fetches().map(f => f.kind), ['pods', 'services', 'nodes'], 'a group opens its first type; inactive types are never fetched');
  assert.match(view.html, /skeleton-bar/, 'rows of another type are not shown as this one');
  v.setGroup('Network');
  assert.equal(fetches().at(-1).kind, 'services', 'a group remembers its last type');
});

test('one column spec renders every type, with counts only for types fetched', () => {
  const { ctx, v, view } = load();
  ctx.DevDock.sourceData.k8s = data();
  v.setMode('k8s');
  assert.match(view.html, /Pods<span class="seg-n">1<\/span>/);
  assert.doesNotMatch(view.html, /Deployments<span class="seg-n">/, 'no count before a type is fetched');
  assert.ok(view.html.includes('data-key="k8s:pods:a/default/web-1"'), 'rows register for drag-select');
  assert.equal(v.pick('k8s:pods:a/default/web-1').facts.node, 'n1');
  assert.equal(v.pick('k8s:pods:b/default/web-1'), null, 'a pick from another context drops out');
  v.setKind('services');
  ctx.DevDock.sourceData.k8s = data({ kind: 'services', rows: [{ name: 'web', type: 'LoadBalancer', clusterIP: '10.0.0.1', externalIP: '1.2.3.4', ports: '443/TCP', age: null }], at: 2 });
  v.render();
  for (const h of ['Type', 'Cluster IP', 'External IP', 'Ports', 'Age']) assert.ok(view.html.includes(`>${h}</th>`), h);
  assert.match(view.html, /10\.0\.0\.1/);
  assert.match(view.html, /Pods<span class="seg-n">1<\/span>|Services<span class="seg-n">1<\/span>/);
  ctx.DevDock.sourceData.k8s = data({ kind: 'services', rows: [], rowsError: 'Can\'t reach the cluster API. Check your VPN or network.', at: 3 });
  v.render();
  assert.equal(view.html.match(/VPN/g).length, 1, 'one banner');
  ctx.searchInput.value = 'zzz';
  ctx.DevDock.sourceData.k8s = data({ kind: 'services', rows: [{ name: 'web' }], at: 4 });
  v.render();
  assert.match(view.html, /No matches/);
});

test('c and n open their picker, but not while typing', () => {
  const { ctx, v, fire, view } = load();
  ctx.DevDock.sourceData.k8s = data();
  v.setMode('k8s');
  const opened = [];
  const btn = { setAttribute() {}, focus() {} };
  view.querySelector = sel => { const m = sel.match(/data-ssel="(\w+)"/); if (!m) return null; opened.push(m[1]);
    return { dataset: { ssel: m[1] }, classList: { add() {}, remove() {} }, appendChild() {}, contains: () => false, querySelector: q => q === '.ssel-btn' ? btn : q === 'ul' ? { children: [] } : null }; };
  const key = (k, target = { closest: () => null }, mods = {}) => fire('keydown', { key: k, target, preventDefault() {}, ...mods });
  key('c');
  assert.deepEqual(opened, ['context']);
  fire('mousedown', { target: {} }); // outside: closes it
  key('n');
  assert.deepEqual(opened, ['context', 'namespace']);
  fire('mousedown', { target: {} });
  key('c', { closest: s => s.includes('input') });
  key('n', undefined, { metaKey: true });
  assert.equal(opened.length, 2, 'ignored in an input or with a modifier');
});

test('pickers filter by what is typed, prefix matches first', () => {
  const { v } = load();
  const list = ['default', 'kube-system', 'web', 'web-staging', 'my-web'];
  assert.deepEqual([...v.comboFilter(list, '')], list);
  assert.deepEqual([...v.comboFilter(list, 'WEB')], ['web', 'web-staging', 'my-web']);
  assert.deepEqual([...v.comboFilter(list, 'zzz')], []);
  assert.deepEqual([...v.comboFilter(['web-a', 'my-web', 'web'], 'web')], ['web', 'web-a', 'my-web'], 'an exact match ranks first');
});

test('Jobs rows register for drag-select', () => {
  const sel = fs.readFileSync(path.join(__dirname, '../public/js/selection.js'), 'utf8');
  assert.match(sel, /jobs: '#jobsView'/);
  const jsrc = fs.readFileSync(path.join(__dirname, '../public/js/views/jobs.js'), 'utf8');
  const c = { DevDock: { sourceData: { jobs: { jobs: [{ id: 'u:a', kind: 'launchd', scope: 'user', label: 'com.me.a', program: '/bin/a', loaded: true }, { id: 'd:b', kind: 'launchd', scope: 'daemon', label: 'com.x.b' }] } } }, DevDockViews: {}, localStorage: { getItem: () => null } };
  vm.runInNewContext(jsrc, c);
  const j = c.DevDockViews.jobs;
  assert.equal(j.pick('u:a').name, 'com.me.a');
  const acts = j.bulk([j.pick('u:a'), j.pick('d:b')]);
  assert.deepEqual([...acts.map(a => a.label)], ['Disable', 'Delete']);
  assert.equal(acts.note, 'Applies to 1 of your jobs');
  assert.equal(j.bulk([j.pick('d:b')]).length, 0, 'system jobs get no bulk actions');
});


test('⌥← ⌥→ switch the group; ⌥1–9 numbers only the type tabs', () => {
  const { ctx, v, fire, fetches } = load();
  ctx.DevDock.sourceData.k8s = data();
  v.setMode('k8s');
  const alt = code => fire('keydown', { code, key: '', altKey: true, target: { closest: () => null }, preventDefault() {} });
  alt('ArrowRight');
  assert.equal(fetches().at(-1).kind, 'services');
  alt('BracketLeft');
  assert.equal(fetches().at(-1).kind, 'pods');
  alt('ArrowLeft');
  assert.equal(fetches().at(-1).kind, 'nodes', 'wraps to Cluster');
  const n = fetches().length;
  fire('keydown', { code: 'ArrowRight', key: '', altKey: true, target: { closest: s => s.includes('input') }, preventDefault() {} });
  assert.equal(fetches().length, n, 'not while typing');
  const keys = fs.readFileSync(path.join(__dirname, '../public/js/keys.js'), 'utf8');
  assert.match(keys, /\.subtabs:not\(\.k8s-groups\) \[role="tab"\]/);
  assert.match(v.render() ?? ctx.document.getElementById('containersView').html, /class="subtabs k8s-groups"/);
});

test('each type keeps its own rows: no skeleton on return or refresh, and another window\'s scan never blanks it', () => {
  const { ctx, v, view, fetches } = load();
  const now = Date.now();
  ctx.DevDock.sourceData.k8s = data({ at: now });
  v.setMode('k8s');
  assert.equal(fetches().length, 0, 'fresh rows on hand: nothing to fetch');
  assert.match(view.html, /web-1/);
  v.refreshK8s();
  v.render();
  assert.doesNotMatch(view.html, /skeleton-bar/, 'a refresh keeps the rows up');
  assert.match(view.html, /web-1/);
  v.setKind('services');
  ctx.DevDock.sourceData.k8s = data({ kind: 'services', rows: [{ name: 'api', type: 'ClusterIP' }], at: now + 1 });
  v.render();
  const n = fetches().length;
  v.setKind('pods');
  assert.equal(fetches().length, n, 'a fresh cache is not refetched');
  assert.match(view.html, /web-1/, 'pods show from the cache although the last scan was services');
  assert.doesNotMatch(view.html, /skeleton-bar/);
  assert.match(view.html, /Services<span class="seg-n">1<\/span>|Pods<span class="seg-n">1<\/span>/);
});

test('search matches the cells as shown; a failed job reads Failed', () => {
  const { ctx, v, view } = load();
  ctx.DevDock.sourceData.k8s = data({ kind: 'jobs', rows: [{ name: 'a', completions: '0/1', failed: true, start: '2026-01-01T00:00:00Z', end: '2026-01-01T00:01:00Z' }, { name: 'b', completions: '1/1', failed: false, start: null, end: '2026-01-01T00:00:00Z' }], at: Date.now() });
  v.setMode('k8s'); v.setKind('jobs');
  assert.match(view.html, /kpill-bad">Failed/);
  assert.match(view.html, />1m</, 'a fixed duration');
  ctx.searchInput.value = 'failed';
  v.render();
  assert.ok(view.html.includes('data-key="k8s:jobs:a/default/a"') && !view.html.includes('data-key="k8s:jobs:a/default/b"'));
  ctx.searchInput.value = 'false';
  v.render();
  assert.match(view.html, /No matches/, 'raw fields are not searched');
});
