const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, '../public/js/views/containers.js'), 'utf8');
function load(over = {}) {
  const sent = [], listeners = {}, timers = new Map(), view = { html: '', addEventListener: (t, fn) => { listeners['view:' + t] = fn; } };
  let nextId = 0;
  const ctx = {
    DevDock: { tab: 'containers', sourceData: { k8s: { kubectl: true, watching: false } } },
    DevDockViews: {},
    document: { visibilityState: 'visible', activeElement: null, getElementById: id => id === 'containersView' ? view : {}, addEventListener: (t, fn) => { listeners[t] = fn; } },
    localStorage: { getItem: () => null, setItem() {} },
    searchInput: { value: '' },
    sourceAction: (src, action, body) => { sent.push([action, body]); return Promise.resolve({}); },
    skeleton: () => '<div class="loading-skeleton"><div class="skeleton-bar"></div></div>', esc: s => String(s), timeAgo: () => '', setViewResult() {},
    setInterval: fn => { timers.set(++nextId, fn); return nextId; },
    clearInterval: id => timers.delete(id),
    ...over,
  };
  vm.runInNewContext(src, ctx);
  const watches = () => sent.filter(s => s[0] === 'watch').map(s => s[1]);
  return { ctx, v: ctx.DevDockViews.containers, sent, watches, listeners, timers, view };
}

test('k8s watch is a per-page lease renewed only while Kubernetes mode is on screen', () => {
  const { ctx, v, watches, listeners, timers, sent } = load();
  const last = () => watches().at(-1).on;
  v.setMode('k8s');
  assert.equal(last(), true);
  assert.ok(watches().at(-1).page);
  assert.equal(sent.filter(s => s[0] === 'probe').length, 1);
  const n = watches().length;
  v.render(); v.render();
  assert.equal(watches().length, n, 'a render alone posts nothing');
  [...timers.values()][0]();
  assert.equal(watches().length, n + 1, 'each tick renews the lease');
  v.setMode('docker');
  assert.equal(last(), false);
  assert.equal(timers.size, 0);
  v.setMode('k8s');
  ctx.DevDock.tab = 'jobs'; v.leave();
  assert.equal(last(), false);
  const m = watches().length; v.leave();
  assert.equal(watches().length, m, 'nothing more is sent once off');
  ctx.DevDock.tab = 'containers'; v.render();
  assert.equal(last(), true);
  ctx.document.visibilityState = 'hidden'; listeners.visibilitychange();
  assert.equal(last(), false);
});

test('a focused picker stays put while the tables update', () => {
  const body = { html: '' };
  const { ctx, v, view, listeners } = load();
  ctx.localStorage = null;
  ctx.DevDock.sourceData.k8s = { kubectl: true, watching: true, context: 'a', namespace: 'default', contexts: [{ name: 'a' }], namespaces: ['default'], pods: [{ name: 'web-1', phase: 'Running', ready: '1/1', restarts: 0 }], deployments: [] };
  v.setMode('k8s');
  assert.match(view.html, /k8s-bar/);
  view.html = 'kept'; view.querySelector = () => body;
  ctx.document.activeElement = { closest: sel => sel === '.k8s-bar' };
  v.render();
  assert.equal(view.html, 'kept');
  assert.match(body.html, /web-1/);
  ctx.searchInput.value = 'nothing-like-this';
  v.render();
  assert.match(body.html, /No matches/);
  ctx.document.activeElement = null;
  ctx.setTimeout = fn => fn();
  view.html = 'stale';
  listeners['view:focusout']({ target: { closest: () => true }, relatedTarget: null });
  assert.match(view.html, /k8s-bar/, 'leaving the bar re-renders it from the latest data');
});

test('pickers filter by what is typed, prefix matches first', () => {
  const { v } = load();
  const list = ['default', 'kube-system', 'web', 'web-staging', 'my-web'];
  assert.deepEqual([...v.comboFilter(list, '')], list);
  assert.deepEqual([...v.comboFilter(list, 'WEB')], ['web', 'web-staging', 'my-web']);
  assert.deepEqual([...v.comboFilter(list, 'zzz')], []);
  assert.deepEqual([...v.comboFilter(['web-a', 'my-web', 'web'], 'web')], ['web', 'web-a', 'my-web'], 'an exact match ranks first');
});

test('only the first load shows a loading state; later refreshes swap rows silently', () => {
  const { ctx, v, view } = load();
  ctx.setTimeout = () => {};
  ctx.DevDock.sourceData.k8s = { kubectl: true, watching: false };
  v.setMode('k8s');
  assert.match(view.html, /skeleton-bar/);
  assert.doesNotMatch(view.html, /Reading|kubeconfig|…/);
  ctx.DevDock.sourceData.k8s = { kubectl: true, watching: true, context: 'a', namespace: 'default', contexts: [{ name: 'a' }], namespaces: ['default'], pods: [{ name: 'web-1', phase: 'Running', ready: '1/1', restarts: 0 }], deployments: [{ name: 'web', ready: 1, desired: 1, updated: 1, available: 1 }] };
  v.render();
  assert.doesNotMatch(view.html, /skeleton-bar|Loading|Reading/);
  assert.ok(view.html.includes(`data-key="kp:a/default/web-1"`), 'pod rows register for drag-select');
  assert.ok(view.html.includes(`data-key="kd:a/default/web"`), 'deployment rows register for drag-select');
  assert.equal(v.pick('kp:a/default/web-1').name, 'web-1');
  assert.equal(v.pick('kp:b/default/web-1'), null, 'a pick from another context drops out');
  ctx.DevDock.sourceData.k8s = { ...ctx.DevDock.sourceData.k8s, pods: [], podsError: 'Can\'t reach the cluster API. Check your VPN or network.', deploymentsError: 'Can\'t reach the cluster API. Check your VPN or network.' };
  v.render();
  assert.equal(view.html.match(/VPN/g).length, 1, 'one banner, not one per table');
  assert.doesNotMatch(view.html, /skeleton-bar/);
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

test('a picker opens on the current value; Enter on it changes nothing and resets the text', () => {
  const { ctx, v, sent, listeners } = load({ window: {} });
  ctx.DevDock.sourceData.k8s = { kubectl: true, watching: true, context: 'a', namespace: 'web', contexts: [{ name: 'a' }], namespaces: ['default', 'web'], pods: [], deployments: [] };
  v.setMode('k8s');
  const list = { hidden: true, innerHTML: '', children: [] };
  const input = { value: 'web', dataset: { cur: 'web' }, nextElementSibling: list, setAttribute() {}, select() {}, blur() {},
    closest: s => s === '.combo input' ? input : s === '.combo' ? { dataset: { combo: 'namespace' } } : null };
  listeners['view:focusin']({ target: input });
  assert.match(list.innerHTML, /data-v="web" aria-selected="true"/, 'highlight starts on the current namespace');
  const n = sent.filter(s => s[1]?.namespace).length;
  listeners['view:keydown']({ target: input, key: 'Enter', preventDefault() {} });
  assert.equal(sent.filter(s => s[1]?.namespace).length, n, 'unchanged: nothing sent');
  input.value = 'def';
  listeners['view:input']({ target: input });
  listeners['view:keydown']({ target: input, key: 'Enter', preventDefault() {} });
  assert.equal(input.value, 'default', 'the input shows the pick, not the filter');
  assert.equal(sent.at(-1)[1].namespace, 'default');
});
